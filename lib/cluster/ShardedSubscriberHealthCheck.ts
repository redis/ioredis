import { EventEmitter } from "events";
import { ReplyError } from "redis-errors";
import Command from "../Command";
import { Debug } from "../utils";
import { transportFailure } from "../utils/commandErrors";
import { operationChannel } from "../utils/diagnostics";
import { operation } from "../utils/operation";
const debug = Debug("cluster:subscriberGroup:shardedSubscriber:healthCheck");

// Random delay range added before the first PING.
const FIRST_PING_JITTER_MIN_MS = 50;
const FIRST_PING_JITTER_MAX_MS = 200;

export interface HealthCheckedConnection extends EventEmitter {
  sendCommand(command: Command): unknown;
  disconnect(): void;
}

/**
 * Disconnects a connection that stops answering commands.
 *
 * Before ready, the handshake must complete within one interval. After ready,
 * PING is sent once per interval and must be answered before the next one.
 * The first PING waits a random 50-200ms longer, so subscribers that become
 * ready together do not ping in lockstep.
 * A `commandTimeout` shorter than the interval is extended for the PING, so
 * the interval alone decides. Replies arrive in order, so a PING queued behind
 * a stuck command hangs too. Sharded messages are ignored because a node can
 * keep pushing them while it answers no commands. A server error reply (for
 * example NOPERM) still proves the node answers, while a local rejection does
 * not, so only the former counts as an answer.
 */
export default class ShardedSubscriberHealthCheck {
  private timer: NodeJS.Timeout | undefined;
  private ready = false;
  private pendingPing: Command | undefined;

  constructor(
    private readonly instance: HealthCheckedConnection,
    private readonly intervalMs: number,
    private readonly nodeKey: string,
  ) {
    instance.on("connect", this.arm);
    instance.on("ready", this.onReady);
    instance.on("close", this.stop);
  }

  stop = () => {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.ready = false;
    this.pendingPing = undefined;
  };

  private arm = () => {
    this.stop();
    this.timer = setTimeout(this.onFire, this.intervalMs);
  };

  private onReady = () => {
    this.ready = true;
    if (!this.timer) {
      return;
    }
    clearTimeout(this.timer);
    const jitterMs =
      FIRST_PING_JITTER_MIN_MS +
      Math.floor(
        Math.random() * (FIRST_PING_JITTER_MAX_MS - FIRST_PING_JITTER_MIN_MS),
      );
    this.timer = setTimeout(this.onFire, this.intervalMs + jitterMs);
  };

  private onFire = () => {
    if (!this.ready || this.pendingPing) {
      const what = this.ready ? "PING" : "handshake";
      this.stop();
      debug(
        "%s left %s unanswered for %dms, disconnecting",
        this.nodeKey,
        what,
        this.intervalMs,
      );
      transportFailure(this.instance, "healthcheck");
      this.instance.disconnect();
      return;
    }

    const ping = new Command("PING");
    if (operationChannel.hasSubscribers) ping[operation] = null;
    this.pendingPing = ping;
    const answered = () => {
      if (this.pendingPing === ping) {
        this.pendingPing = undefined;
      }
    };
    ping.promise.then(answered, (err) => {
      if (err instanceof ReplyError) {
        answered();
      }
    });
    this.instance.sendCommand(ping);
    ping.extendTimeout(this.intervalMs);
    // A new timer, as refresh() would repeat the first PING's jittered delay.
    this.timer = setTimeout(this.onFire, this.intervalMs);
  };
}
