import { EventEmitter } from "events";
import ConnectionPool from "./ConnectionPool";
import { getConnectionName, getNodeKey, NodeRole, RedisOptions } from "./util";
import { sample, noop, Debug } from "../utils";
import Redis from "../Redis";

const debug = Debug("cluster:subscriber");

// How long to wait before trying the nodes again once all of them failed
const RETRY_DELAY_MS = 100;

export default class ClusterSubscriber {
  private started = false;

  //There is only one connection for the entire pool
  private subscriber: any = null;
  private lastActiveSubscriber: any;

  // Nodes whose subscriber connection ended right after it was selected
  private failedNodes: Set<string> = new Set();
  private retryTimer: NodeJS.Timeout | null = null;
  private selectedAt = 0;

  //The slot range for which this subscriber is responsible
  private slotRange: number[] = []

  constructor(
    private connectionPool: ConnectionPool,
    private emitter: EventEmitter,
    private subscriberNodeRole: NodeRole = "all",
    private isSharded : boolean = false
  ) {
    // If the current node we're using as the subscriber disappears
    // from the node pool for some reason, we will select a new one
    // to connect to.
    // Note that this event is only triggered if the connection to
    // the node has been used; cluster subscriptions are setup with
    // lazyConnect = true. It's possible for the subscriber node to
    // disappear without this method being called!
    // See https://github.com/luin/ioredis/pull/1589
    this.connectionPool.on("-node", (_, key: string) => {
      if (!this.started || !this.subscriber) {
        return;
      }
      if (getNodeKey(this.subscriber.options) === key) {
        debug("subscriber has left, selecting a new one...");
        this.selectSubscriber();
      }
    });
    // Restricted roles are selected after a complete topology refresh because
    // "+node" can fire while the connection pool is only partially updated.
    this.connectionPool.on("+node", () => {
      if (
        !this.started ||
        this.subscriber ||
        this.subscriberNodeRole !== "all"
      ) {
        return;
      }
      debug(
        "a new node is discovered and there is no subscriber, selecting a new one..."
      );
      this.selectSubscriber();
    });
  }

  getInstance(): any {
    return this.subscriber;
  }

  /**
   * Associate this subscriber to a specific slot range.
   *
   * Returns the range or an empty array if the slot range couldn't be associated.
   *
   * BTW: This is more for debugging and testing purposes.
   *
   * @param range
   */
  associateSlotRange(range: number[]): number[] {
    if (this.isSharded) {
      this.slotRange = range;
    }
    return this.slotRange;
  }

  start(): void {
    this.started = true;
    this.selectSubscriber();
    debug("started");
  }

  stop(): void {
    this.started = false;
    this.failedNodes.clear();
    this.clearRetryTimer();
    if (this.subscriber) {
      // It can still end much later, when another subscriber is in use.
      this.subscriber.off("end", this.onSubscriberEnd);
      this.subscriber.disconnect();
      this.subscriber = null;
    }
  }

  isStarted(): boolean {
    return this.started;
  }

  selectSubscriberIfNeeded(): void {
    if (!this.started || this.subscriber) {
      return;
    }
    this.selectSubscriber();
  }

  private onSubscriberEnd = () => {
    if (!this.started) {
      debug(
        "subscriber has disconnected, but ClusterSubscriber is not started, so not reconnecting."
      );
      return;
    }
    // If the subscriber closes whilst it's still the active connection,
    // we might as well try to connecting to a new node if possible to
    // minimise the number of missed publishes.
    const isNewFailure = Date.now() - this.selectedAt >= RETRY_DELAY_MS;
    if (isNewFailure) {
      this.failedNodes.clear();
    }
    this.failedNodes.add(getNodeKey(this.subscriber.options));
    if (isNewFailure || this.getUntriedNodes().length) {
      debug("subscriber has disconnected, selecting a new one...");
      this.selectSubscriber();
      return;
    }

    // Without a pause this would be a busy loop while no node accepts
    // connections, because each attempt ends right away.
    debug("all nodes failed, selecting a subscriber in %dms", RETRY_DELAY_MS);
    this.failedNodes.clear();
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.selectSubscriber();
    }, RETRY_DELAY_MS);
  };

  private getUntriedNodes(): Redis[] {
    return this.connectionPool
      .getNodes(this.subscriberNodeRole)
      .filter(
        ({ options }) =>
          !this.failedNodes.has(getNodeKey(options as RedisOptions))
      );
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private selectSubscriber() {
    this.clearRetryTimer();
    const lastActiveSubscriber = this.lastActiveSubscriber;

    // Disconnect the previous subscriber even if there
    // will not be a new one.
    if (lastActiveSubscriber) {
      lastActiveSubscriber.off("end", this.onSubscriberEnd);
      lastActiveSubscriber.disconnect();
    }

    if (this.subscriber) {
      this.subscriber.off("end", this.onSubscriberEnd);
      this.subscriber.disconnect();
    }

    const untriedNodes = this.getUntriedNodes();
    const sampleNode = sample(
      untriedNodes.length
        ? untriedNodes
        : this.connectionPool.getNodes(this.subscriberNodeRole)
    );
    if (!sampleNode) {
      debug(
        "selecting subscriber failed since there is no node discovered in the cluster yet"
      );
      this.subscriber = null;
      return;
    }

    this.selectedAt = Date.now();
    const { options } = sampleNode;
    debug("selected a subscriber %s:%s", options.host, options.port);

    /*
     * Create a specialized Redis connection for the subscription.
     * Note that auto reconnection is enabled here.
     *
     * `enableReadyCheck` is also enabled because although subscription is allowed
     * while redis is loading data from the disk, we can check if the password
     * provided for the subscriber is correct, and if not, the current subscriber
     * will be disconnected and a new subscriber will be selected.
     */
    let connectionPrefix = "subscriber";
    if (this.isSharded)
      connectionPrefix = "ssubscriber";

    this.subscriber = new Redis({
      port: options.port,
      host: options.host,
      username: options.username,
      password: options.password,
      connectTimeout: options.connectTimeout,
      socketTimeout: options.socketTimeout,
      keepAlive: options.keepAlive,
      noDelay: options.noDelay,
      family: options.family,
      enableReadyCheck: true,
      connectionName: getConnectionName(connectionPrefix, options.connectionName),
      lazyConnect: true,
      tls: options.tls,
      protocol: options.protocol,
      replyMapping: options.replyMapping,
      // Don't try to reconnect the subscriber connection. If the connection fails
      // we will get an end event (handled below), at which point we'll pick a new
      // node from the pool and try to connect to that as the subscriber connection.
      retryStrategy: null,
      // Maintenance notifications are currently only supported on standalone
      // clients.
      maintNotifications: "disabled" as const,
    });

    // Ignore the errors since they're handled in the connection pool.
    this.subscriber.on("error", noop);

    this.subscriber.on("moved", () => {
      this.emitter.emit("forceRefresh");
    });

    // The node we lost connection to may not come back up in a
    // reasonable amount of time (e.g. a slave that's taken down
    // for maintainence), we could potentially miss many published
    // messages so we should reconnect as quickly as possible, to
    // a different node if needed.
    this.subscriber.once("end", this.onSubscriberEnd);

    // Re-subscribe previous channels
    const previousChannels = { subscribe: [], psubscribe: [], ssubscribe: [] };
    if (lastActiveSubscriber) {
      const condition =
        lastActiveSubscriber.condition || lastActiveSubscriber.prevCondition;
      if (condition && condition.subscriber) {
        previousChannels.subscribe = condition.subscriber.channels("subscribe");
        previousChannels.psubscribe =
          condition.subscriber.channels("psubscribe");
        previousChannels.ssubscribe =
          condition.subscriber.channels("ssubscribe");
      }
    }
    if (
      previousChannels.subscribe.length ||
      previousChannels.psubscribe.length ||
      previousChannels.ssubscribe.length
    ) {
      let pending = 0;
      for (const type of ["subscribe", "psubscribe", "ssubscribe"]) {
        const channels = previousChannels[type];
        if (channels.length == 0) {
          continue;
        }

        debug("%s %d channels", type, channels.length);

        if (type === "ssubscribe") {
          for (const channel of channels) {
            pending += 1;
            this.subscriber[type](channel)
              .then(() => {
                if (!--pending) {
                  this.lastActiveSubscriber = this.subscriber;
                }
              })
              .catch(() => {
                // TODO: should probably disconnect the subscriber and try again.
                debug("failed to ssubscribe to channel: %s", channel);
              });
          }
        } else {
          pending += 1;
          this.subscriber[type](channels)
            .then(() => {
              if (!--pending) {
                this.lastActiveSubscriber = this.subscriber;
              }
            })
            .catch(() => {
              // TODO: should probably disconnect the subscriber and try again.
              debug("failed to %s %d channels", type, channels.length);
            });
        }
      }
    } else {
      this.lastActiveSubscriber = this.subscriber;
    }
    for (const event of [
      "message",
      "messageBuffer",
    ]) {
      this.subscriber.on(event, (arg1, arg2) => {
        this.emitter.emit(event, arg1, arg2);
      });
    }

    for (const event of ["pmessage", "pmessageBuffer"]) {
      this.subscriber.on(event, (arg1, arg2, arg3) => {
        this.emitter.emit(event, arg1, arg2, arg3);
      });
    }

    if (this.isSharded == true) {
      for (const event of [
        "smessage",
        "smessageBuffer",
      ]) {
        this.subscriber.on(event, (arg1, arg2) => {
          this.emitter.emit(event, arg1, arg2);
        });
      }
    }
  }
}
