import { ReplyError } from "redis-errors";
import { Debug } from "../utils";
import { getNodeKey } from "./util";
import * as calculateSlot from "../utils/calculateSlot";
import * as EventEmitter from "events";
import ShardedSubscriber from "./ShardedSubscriber";
import { ClusterOptions } from "./ClusterOptions";
const debug = Debug("cluster:subscriberGroup");

// Error replies that go away once the cluster settles. Any other error reply
// (for example NOPERM) would fail the same way on every retry.
const TRANSIENT_REPLY_ERROR = /^(MOVED|ASK|TRYAGAIN|CLUSTERDOWN|LOADING) /;

/**
 * Redis distinguishes between "normal" and sharded PubSub. When using the normal PubSub feature,
 * exactly one subscriber exists per cluster instance because the Redis cluster bus forwards
 * messages between shards. Sharded PubSub removes this limitation by making each shard
 * responsible for its own messages.
 *
 * This class coordinates one ShardedSubscriber per master node in the cluster, providing
 * sharded PubSub support while keeping the public API backward compatible.
 */
export default class ClusterSubscriberGroup {
  private shardedSubscribers: Map<string, ShardedSubscriber> = new Map();
  private clusterSlots: string[][] = [];
  // Simple [min, max] slot ranges aren't enough because you can migrate single slots
  private subscriberToSlotsIndex: Map<string, number[]> = new Map();
  private channels: Map<number, Array<string | Buffer>> = new Map();
  private failedAttemptsByNode: Map<string, number> = new Map();

  // Slots whose channels a resubscribe failed to restore. While any remain,
  // a slots refresh is retried with backoff. Only that retry makes reset()
  // resubscribe when the topology looks unchanged, so a refresh triggered by
  // the MOVED reply itself cannot start an unthrottled loop.
  private unsubscribedSlots: Set<number> = new Set();
  private resubscribeAttempts = 0;
  private resubscribeRetryTimer: NodeJS.Timeout | null = null;
  private isResubscribeRetryDue = false;

  // Subscribers with a pending "ready" listener that will resubscribe them.
  private subscribersAwaitingReady: WeakSet<ShardedSubscriber> = new WeakSet();

  // Only latest pending reset kept; throttled by refreshSlotsCache's isRefreshing + backoff delay
  private isResetting = false;
  private pendingReset: { slots: string[][]; nodes: any[] } | null = null;

  // Retry strategy
  private static readonly MAX_RETRY_ATTEMPTS = 10;
  private static readonly MAX_BACKOFF_MS = 2000;
  private static readonly BASE_BACKOFF_MS = 100;

  /**
   * Register callbacks
   *
   * @param cluster
   */
  constructor(
    private readonly subscriberGroupEmitter: EventEmitter,
    private readonly options: ClusterOptions,
  ) {}

  /**
   * Get the responsible subscriber.
   *
   * @param slot
   */
  getResponsibleSubscriber(slot: number): ShardedSubscriber | undefined {
    // An unassigned slot has no entry, and so no subscriber.
    const nodeKey = this.clusterSlots[slot]?.[0];
    const sub = this.shardedSubscribers.get(nodeKey);

    if (sub && sub.subscriberStatus === "idle") {
      sub
        .start()
        .then(() => {
          this.handleSubscriberConnectSucceeded(sub);
        })
        .catch((err) => {
          this.handleSubscriberConnectFailed(err, sub.getNodeKey());
        });
    }

    return sub;
  }

  /**
   * Adds a channel for which this subscriber group is responsible
   *
   * @param channels
   */
  addChannels(channels: (string | Buffer)[]): number {
    const slot = calculateSlot(channels[0]);

    // Check if the all channels belong to the same slot and otherwise reject the operation
    for (const c of channels) {
      if (calculateSlot(c) !== slot) {
        return -1;
      }
    }

    const currChannels = this.channels.get(slot);

    if (!currChannels) {
      this.channels.set(slot, channels);
    } else {
      this.channels.set(slot, currChannels.concat(channels));
    }

    return Array.from(this.channels.values()).reduce(
      (sum, array) => sum + array.length,
      0,
    );
  }

  /**
   * Removes channels for which the subscriber group is responsible by optionally unsubscribing
   * @param channels
   */
  removeChannels(channels: (string | Buffer)[]): number {
    const slot = calculateSlot(channels[0]);

    // Check if the all channels belong to the same slot and otherwise reject the operation
    for (const c of channels) {
      if (calculateSlot(c) !== slot) {
        return -1;
      }
    }

    const slotChannels = this.channels.get(slot);

    if (slotChannels) {
      const updatedChannels = slotChannels.filter(
        (c) =>
          !channels.some((channel) =>
            typeof c === "string" && typeof channel === "string"
              ? c === channel
              : Buffer.from(c).equals(Buffer.from(channel)),
          ),
      );
      this.channels.set(slot, updatedChannels);

      if (updatedChannels.length === 0) {
        this.markSlotResubscribed(slot);
      }
    }

    return Array.from(this.channels.values()).reduce(
      (sum, array) => sum + array.length,
      0,
    );
  }

  /**
   * Unsubscribe every sharded subscriber from all of its shard channels.
   *
   * A zero-argument `SUNSUBSCRIBE` carries no channel to compute a target slot
   * from, so it can't be routed to a single subscriber. Redis unsubscribes the
   * connection from all of its shard channels in that case; we mirror that by
   * fanning the command out to every subscriber that currently holds channels.
   *
   * @returns the number of remaining shard subscriptions (always 0)
   */
  async sunsubscribeAll(): Promise<number> {
    const pending: { nodeKey: string; result: Promise<unknown> }[] = [];

    for (const [nodeKey, subscriber] of this.shardedSubscribers) {
      if (!this.hasSubscribedChannels(nodeKey)) {
        continue;
      }

      const redis = subscriber.getInstance();
      if (!redis) {
        continue;
      }

      // Fire SUNSUBSCRIBE on every subscriber with channels (non-ready ones queue it
      // and clear on reconnect); only await ready ones so a dead shard can't hang us.
      const result = redis.sunsubscribe();
      if (redis.status === "ready") {
        pending.push({ nodeKey, result });
      } else {
        result.catch(() => {});
      }
    }

    const settled = await Promise.allSettled(pending.map((p) => p.result));
    const failed = pending.filter((_, i) => settled[i].status === "rejected");

    if (failed.length > 0) {
      // Keep the tracked channels so a retry (SUNSUBSCRIBE is idempotent) still targets these shards.
      throw new Error(
        `SUNSUBSCRIBE failed on ${failed.map((p) => p.nodeKey).join(", ")}`,
      );
    }

    this.channels.clear();
    this.clearResubscribeRetry();

    return 0;
  }

  /**
   * Disconnect all subscribers and clear some of the internal state.
   */
  stop() {
    for (const s of this.shardedSubscribers.values()) {
      s.stop();
    }

    // Clear subscriber instances and pending operations.
    // Channels are preserved for resubscription on reconnect.
    this.pendingReset = null;
    this.clearResubscribeRetry();
    this.shardedSubscribers.clear();
    this.subscriberToSlotsIndex.clear();
  }

  /**
   * Start all not yet started subscribers
   */
  start() {
    const startPromises = [];
    for (const s of this.shardedSubscribers.values()) {
      if (this.shouldStartSubscriber(s)) {
        startPromises.push(
          s
            .start()
            .then(() => {
              this.handleSubscriberConnectSucceeded(s);
            })
            .catch((err) => {
              this.handleSubscriberConnectFailed(err, s.getNodeKey());
            }),
        );

        this.subscriberGroupEmitter.emit("+subscriber");
      }
    }
    return Promise.all(startPromises);
  }

  /**
   * Resets the subscriber group by disconnecting all subscribers that are no longer needed and connecting new ones.
   */
  async reset(clusterSlots: string[][], clusterNodes: any[]): Promise<void> {
    if (this.isResetting) {
      this.pendingReset = { slots: clusterSlots, nodes: clusterNodes };
      return;
    }

    this.isResetting = true;

    try {
      const hasTopologyChanged = this._refreshSlots(clusterSlots);
      const hasFailedSubscribers = this.hasUnhealthySubscribers();
      const isResubscribeRetryDue = this.isResubscribeRetryDue;
      this.isResubscribeRetryDue = false;

      if (
        !hasTopologyChanged &&
        !hasFailedSubscribers &&
        !isResubscribeRetryDue
      ) {
        debug(
          "No topology change detected or failed subscribers. Skipping reset.",
        );
        return;
      }

      // For each of the sharded subscribers
      for (const [nodeKey, shardedSubscriber] of this.shardedSubscribers) {
        if (
          // If the subscriber is still responsible for a slot range and is healthy then keep it
          this.subscriberToSlotsIndex.has(nodeKey) &&
          shardedSubscriber.isHealthy()
        ) {
          debug("Skipping deleting subscriber for %s", nodeKey);
          continue;
        }

        debug("Removing subscriber for %s", nodeKey);
        // Otherwise stop the subscriber and remove it
        shardedSubscriber.stop();
        this.shardedSubscribers.delete(nodeKey);

        this.subscriberGroupEmitter.emit("-subscriber");
      }

      const startPromises = [];
      // For each node in slots cache
      for (const [nodeKey, _] of this.subscriberToSlotsIndex) {
        const existingSubscriber = this.shardedSubscribers.get(nodeKey);

        // If we already have a subscriber for this node, only ensure it is healthy
        // when it now owns slots with active channel subscriptions.
        if (existingSubscriber && existingSubscriber.isHealthy()) {
          debug("Skipping creating new subscriber for %s", nodeKey);

          if (
            !existingSubscriber.isStarted() &&
            this.shouldStartSubscriber(existingSubscriber)
          ) {
            startPromises.push(
              existingSubscriber
                .start()
                .then(() => {
                  this.handleSubscriberConnectSucceeded(existingSubscriber);
                })
                .catch((error) => {
                  this.handleSubscriberConnectFailed(error, nodeKey);
                }),
            );
          }

          continue;
        }

        // If we have an existing subscriber but it is not healthy, stop it
        if (existingSubscriber && !existingSubscriber.isHealthy()) {
          debug("Replacing subscriber for %s", nodeKey);
          existingSubscriber.stop();
          this.shardedSubscribers.delete(nodeKey);
          this.subscriberGroupEmitter.emit("-subscriber");
        }

        debug("Creating new subscriber for %s", nodeKey);
        // Otherwise create a new subscriber
        const redis = clusterNodes.find((node) => {
          return getNodeKey(node.options) === nodeKey;
        });

        if (!redis) {
          debug("Failed to find node for key %s", nodeKey);
          continue;
        }

        const sub = new ShardedSubscriber(
          this.subscriberGroupEmitter,
          redis.options,
          this.options.redisOptions,
          this.options.shardedSubscriberHealthCheckInterval,
        );

        this.shardedSubscribers.set(nodeKey, sub);

        if (this.shouldStartSubscriber(sub)) {
          startPromises.push(
            sub
              .start()
              .then(() => {
                this.handleSubscriberConnectSucceeded(sub);
              })
              .catch((error) => {
                this.handleSubscriberConnectFailed(error, nodeKey);
              }),
          );
        }

        this.subscriberGroupEmitter.emit("+subscriber");
      }

      // It's vital to await the start promises before resubscribing
      // Otherwise we might try to resubscribe to a subscriber that is not yet connected
      // This can cause a race condition
      await Promise.all(startPromises);

      this._resubscribe();
      this.subscriberGroupEmitter.emit("subscribersReady");
    } finally {
      this.isResetting = false;
      if (this.pendingReset) {
        const { slots, nodes } = this.pendingReset;
        this.pendingReset = null;
        await this.reset(slots, nodes);
      }
    }
  }

  /**
   * Refreshes the subscriber-related slot ranges
   *
   * Returns false if no refresh was needed
   *
   * @param targetSlots
   */
  private _refreshSlots(targetSlots: string[][]): boolean {
    //If there was an actual change, then reassign the slot ranges
    // Also rebuild if subscriberToSlotsIndex is empty (e.g., after stop() was called)
    if (this._slotsAreEqual(targetSlots) && this.subscriberToSlotsIndex.size > 0) {
      debug(
        "Nothing to refresh because the new cluster map is equal to the previous one.",
      );

      return false;
    }

    debug("Refreshing the slots of the subscriber group.");

    //Rebuild the slots index
    this.subscriberToSlotsIndex = new Map();

    for (let slot = 0; slot < targetSlots.length; slot++) {
      // CLUSTER SLOTS leaves out unassigned slots, which leaves holes here.
      const node: string | undefined = targetSlots[slot]?.[0];
      if (!node) {
        continue;
      }

      if (!this.subscriberToSlotsIndex.has(node)) {
        this.subscriberToSlotsIndex.set(node, []);
      }
      this.subscriberToSlotsIndex.get(node).push(Number(slot));
    }

    //Update the cached slots map
    this.clusterSlots = JSON.parse(JSON.stringify(targetSlots));

    return true;
  }

  /**
   * Resubscribes to the previous channels
   *
   * A subscriber that is still connecting gets a single "ready" listener, no
   * matter how many resets run before it is ready. Its slots and channels are
   * read when it becomes ready, so they reflect the latest state.
   *
   * @private
   */
  private _resubscribe() {
    for (const [nodeKey, s] of this.shardedSubscribers) {
      //Might return null if being disconnected
      const redis = s.getInstance();

      if (
        !redis ||
        redis.status === "end" ||
        !this.hasSubscribedChannels(nodeKey)
      ) {
        continue;
      }

      if (redis.status === "ready") {
        this.resubscribeSubscriber(s, nodeKey);
      } else if (!this.subscribersAwaitingReady.has(s)) {
        this.subscribersAwaitingReady.add(s);
        redis.once("ready", () => {
          this.subscribersAwaitingReady.delete(s);
          this.resubscribeSubscriber(s, nodeKey);
        });
      }
    }
  }

  /**
   * Sends SSUBSCRIBE for every slot of the subscriber that has channels.
   */
  private resubscribeSubscriber(s: ShardedSubscriber, nodeKey: string): void {
    const redis = s.getInstance();

    if (!redis) {
      return;
    }

    for (const ss of this.subscriberToSlotsIndex.get(nodeKey) ?? []) {
      const channels = this.channels.get(ss);

      if (!channels?.length) {
        continue;
      }

      // A reply can land after stop() or reset() dropped this subscriber, or
      // after the slot moved to another one. It no longer says anything about
      // the slot.
      const isCurrent = () =>
        this.shardedSubscribers.get(nodeKey) === s &&
        this.clusterSlots[ss]?.[0] === nodeKey;

      redis.ssubscribe(...channels).then(
        () => {
          if (isCurrent()) {
            this.markSlotResubscribed(ss);
          }
        },
        (err) => {
          if (isCurrent()) {
            this.handleResubscribeFailed(err, ss, nodeKey);
          }
        },
      );
    }
  }

  /**
   * Deep equality of the cluster slots objects
   *
   * @param other
   * @private
   */
  private _slotsAreEqual(other: string[][]) {
    if (this.clusterSlots === undefined) {
      return false;
    } else {
      return JSON.stringify(this.clusterSlots) === JSON.stringify(other);
    }
  }

  /**
   * Checks if any subscribers are in an unhealthy state.
   *
   * A subscriber is considered unhealthy if:
   * - It exists but is not started (failed/disconnected)
   * - It's missing entirely for a node that should have one
   *
   * @returns true if any subscribers need to be recreated
   */
  private hasUnhealthySubscribers(): boolean {
    const hasFailedSubscribers = Array.from(
      this.shardedSubscribers.values(),
    ).some((sub) => !sub.isHealthy());

    const hasMissingSubscribers = Array.from(
      this.subscriberToSlotsIndex.keys(),
    ).some((nodeKey) => !this.shardedSubscribers.has(nodeKey));

    return hasFailedSubscribers || hasMissingSubscribers;
  }

  private backoffDelay(failedAttempts: number): number {
    const attempts = Math.min(
      failedAttempts,
      ClusterSubscriberGroup.MAX_RETRY_ATTEMPTS,
    );
    const backoff = Math.min(
      ClusterSubscriberGroup.BASE_BACKOFF_MS * 2 ** attempts,
      ClusterSubscriberGroup.MAX_BACKOFF_MS,
    );
    const jitter = Math.floor((Math.random() - 0.5) * (backoff * 0.5));
    return Math.max(0, backoff + jitter);
  }

  private markSlotResubscribed(slot: number): void {
    this.unsubscribedSlots.delete(slot);

    if (this.unsubscribedSlots.size === 0) {
      this.clearResubscribeRetry();
    }
  }

  private clearResubscribeRetry(): void {
    this.unsubscribedSlots.clear();
    this.resubscribeAttempts = 0;
    this.isResubscribeRetryDue = false;

    if (this.resubscribeRetryTimer) {
      clearTimeout(this.resubscribeRetryTimer);
      this.resubscribeRetryTimer = null;
    }
  }

  /**
   * Handles a failed resubscribe. The slot stays marked until a later
   * resubscribe succeeds, and a slots refresh is requested after a backoff so
   * that reset() runs again. A node can answer MOVED while still listing
   * itself as the slot owner, so the refresh may need several attempts.
   *
   * An error reply that a retry cannot fix (for example NOPERM) means the
   * slot's channels stay unsubscribed, so it is reported to the application
   * instead of being retried.
   *
   * A local error is not retried. A closed connection ends the subscriber,
   * and the reset that follows replaces it and resubscribes its slots. A
   * timed-out SSUBSCRIBE still runs if the node is alive, and if the node is
   * stuck, a resend would only queue behind it. Finding a stuck connection is
   * the job of the health check.
   */
  private handleResubscribeFailed(
    error: Error,
    slot: number,
    nodeKey: string,
  ): void {
    debug("Failed to ssubscribe on node %s: %s", nodeKey, error);

    if (!this.channels.get(slot)?.length) {
      return;
    }

    if (!(error instanceof ReplyError)) {
      return;
    }

    if (!TRANSIENT_REPLY_ERROR.test(error.message)) {
      this.subscriberGroupEmitter.emit("resubscribeError", error);
      return;
    }

    this.unsubscribedSlots.add(slot);

    if (this.resubscribeRetryTimer) {
      return;
    }

    this.resubscribeAttempts += 1;
    const delay = this.backoffDelay(this.resubscribeAttempts);
    debug("Retrying resubscribe by refreshing slots in %dms", delay);

    this.resubscribeRetryTimer = setTimeout(() => {
      this.resubscribeRetryTimer = null;
      this.isResubscribeRetryDue = true;
      this.subscriberGroupEmitter.emit("resubscribeRetry");
    }, delay);
  }

  /**
   * Handles failed subscriber connections by emitting an event to refresh the slots cache
   * after a backoff period.
   *
   * @param error
   * @param nodeKey
   */
  private handleSubscriberConnectFailed = (error: Error, nodeKey: string) => {
    const currentAttempts = this.failedAttemptsByNode.get(nodeKey) || 0;
    const failedAttempts = currentAttempts + 1;
    this.failedAttemptsByNode.set(nodeKey, failedAttempts);

    const delay = this.backoffDelay(failedAttempts);

    debug(
      "Failed to connect subscriber for %s. Refreshing slots in %dms",
      nodeKey,
      delay,
    );

    this.subscriberGroupEmitter.emit("subscriberConnectFailed", {
      delay,
      error,
    });
  };

  /**
   * Handles successful subscriber connections by resetting the failed attempts counter.
   * A start that stop() cut short also settles, but it never connected.
   *
   * @param sub
   */
  private handleSubscriberConnectSucceeded = (sub: ShardedSubscriber) => {
    if (sub.subscriberStatus === "connected") {
      this.failedAttemptsByNode.delete(sub.getNodeKey());
    }
  };

  private shouldStartSubscriber(sub: ShardedSubscriber): boolean {
    if (sub.isStarted()) {
      return false;
    }

    if (!sub.isLazyConnect()) {
      return true;
    }

    return this.hasSubscribedChannels(sub.getNodeKey());
  }

  /**
   * Whether the subscriber owning `nodeKey` currently holds any active channels.
   */
  private hasSubscribedChannels(nodeKey: string): boolean {
    const subscriberSlots = this.subscriberToSlotsIndex.get(nodeKey);

    if (!subscriberSlots) {
      return false;
    }

    return subscriberSlots.some((slot) => {
      const channels = this.channels.get(slot);
      return Boolean(channels && channels.length > 0);
    });
  }
}
