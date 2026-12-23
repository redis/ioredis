import {
  NetStream,
  CommandItem,
  Respondable,
  ProtocolVersion,
  ReplyMappingMode,
} from "./types";
import Deque = require("denque");
import { EventEmitter } from "events";
import Command from "./Command";
import { Debug, toError } from "./utils";
import SubscriptionSet, { ChannelName, DelSet } from "./SubscriptionSet";
import { Decoder, RESP_TYPES } from "./resp/decoder";
import { TypeMapping } from "./resp/types";
import {
  parseMaintenanceNotification,
  type MaintenanceNotification,
} from "./maintNotifications";
import { createDiagnosticChannel } from "./utils/diagnostics";

const debug = Debug("dataHandler");

/**
 * Emitted on the client when a reply empties `commandQueue`. A symbol keeps
 * this internal drain signal from becoming an accidental public event.
 */
export const COMMAND_QUEUE_DRAINED = Symbol("ioredis:commandQueueDrained");
const maintenanceChannel = createDiagnosticChannel<MaintenanceNotification>(
  "ioredis:maintenance"
);

type ReplyData = null | boolean | string | Buffer | number | Array<ReplyData>;

export interface Condition {
  select: number;
  auth?: string | [string, string];
  subscriber: false | SubscriptionSet;
  // The protocol actually in effect for this connection. Seeded from
  // `options.protocol` at connect time, but flipped to 2 in place if the
  // server rejects `HELLO 3` (RESP3 unsupported). Single source of truth
  // shared by the handshake and the parser.
  protocol: ProtocolVersion;
  // The reply shape actually in effect for this connection. This can differ
  // from the requested option when RESP3 negotiation falls back to RESP2.
  replyMapping: ReplyMappingMode;
  // Internal connection gate. While true, only handshake commands are writable;
  // user commands are queued so they cannot race ahead of the ready check.
  handshake: boolean;
  // True while the server holds a WATCH for this connection: a WATCH was
  // written and no UNWATCH, EXEC, DISCARD, or RESET has cleared it yet.
  watching: boolean;
}

export type FlushQueueOptions = {
  offlineQueue?: boolean;
  commandQueue?: boolean;
};

export interface DataHandledable extends EventEmitter {
  stream: NetStream;
  status: string;
  readonly mode: "normal" | "subscriber" | "monitor";
  condition: Condition | null;
  commandQueue: Deque<CommandItem>;

  disconnect(reconnect: boolean): void;
  recoverFromFatalError(
    commandError: Error,
    err: Error,
    options: FlushQueueOptions
  ): void;
  handleReconnection(err: Error, item: CommandItem): void;
  silentEmit(eventName: string, arg?: unknown): boolean;
}

interface ParserOptions {
  stringNumbers: boolean;
  replyMapping: ReplyMappingMode;
  onMaintenanceNotification?: (
    notification: MaintenanceNotification
  ) => void | Promise<void>;
}

export default class DataHandler {
  private onMaintenanceNotification?: (
    notification: MaintenanceNotification
  ) => void | Promise<void>;
  private readonly onData: (data: Buffer) => void;
  // Commands queued by a non-pipelined MULTI, in reply order, so their reply
  // transformers can be applied to the matching EXEC results under RESP3.
  private transactionCommands: Command[] | null = null;

  constructor(private redis: DataHandledable, parserOptions: ParserOptions) {
    // Parser options can't change over the lifetime of a connection, so the
    // mapping is resolved once instead of per reply.
    const typeMapping = getParserTypeMapping(parserOptions);
    const decoder = new Decoder({
      getTypeMapping: () => typeMapping,
      onReply: (reply: any) => {
        this.dispatch(() => this.returnReply(reply));
      },
      onErrorReply: (err: Error) => {
        this.dispatch(() => this.returnError(err));
      },
      onPush: (reply: any) => {
        this.dispatch(() => this.returnPush(reply));
      },
    });

    this.onData = (data) => {
      try {
        decoder.write(data);
      } catch (err) {
        this.returnFatalError(err as Error);
      }
    };
    this.rebind(redis, parserOptions.onMaintenanceNotification);
  }

  /**
   * Attaches to a new owner after the previous stream listeners were removed.
   * Keep the decoder and its callbacks intact: an unfinished frame may have
   * captured a callback that must dispatch through this handler's new owner.
   */
  rebind(
    redis: DataHandledable,
    onMaintenanceNotification: ParserOptions["onMaintenanceNotification"]
  ): void {
    this.redis = redis;
    this.onMaintenanceNotification = onMaintenanceNotification;
    this.transactionCommands = null;
    // prependListener ensures the parser receives and processes data before socket timeout checks are performed
    redis.stream.prependListener("data", this.onData);
    // prependListener() doesn't enable flowing mode automatically - we need to resume the stream manually
    redis.stream.resume();
  }

  // Rethrows user listener/transformer exceptions asynchronously so they
  // surface as uncaught exceptions (as with redis-parser in v5) instead of
  // unwinding the decoder mid-parse and tearing down the connection as a
  // fatal protocol error.
  private dispatch(fn: () => void) {
    try {
      fn();
    } catch (err) {
      process.nextTick(() => {
        throw err;
      });
    }
  }

  private returnFatalError(err: Error) {
    err.message += ". Please report this.";
    this.redis.recoverFromFatalError(err, err, { offlineQueue: false });
  }

  private returnError(err: Error) {
    const item = this.shiftCommand(err);
    if (!item) {
      return;
    }

    (err as any).command = {
      name: item.command.name,
      args: Command.redactSensitiveArgs(item.command.name, item.command.args),
    };

    // A MOVED reply to SSUBSCRIBE means the shard channel's slot migrated.
    // Signal the subscriber layer to refresh its topology, but still settle
    // the command through normal error handling so the caller's promise
    // rejects instead of staying pending forever.
    const isMovedSsubscribe =
      item.command.name === "ssubscribe" && err.message.startsWith("MOVED ");

    if (isMovedSsubscribe) {
      this.redis.emit("moved");
    }

    const commandName = item.command.name.toLowerCase();
    if (
      !item.stream &&
      (commandName === "exec" ||
        commandName === "discard" ||
        commandName === "reset")
    ) {
      this.transactionCommands = null;
    }

    this.redis.handleReconnection(err, item);
  }

  private returnReply(reply: ReplyData) {
    if (this.handleMonitorReply(reply)) {
      return;
    }
    // Under RESP3, pub/sub traffic arrives exclusively as push frames
    // (returnPush), so a normal reply on a subscribed connection is always a
    // command response. Routing it by content would misinterpret replies that
    // merely look like pub/sub messages (e.g. an LRANGE result starting with
    // "message") and desync the command queue.
    if (
      this.redis.condition.protocol !== 3 &&
      this.handleSubscriberReply(reply)
    ) {
      return;
    }

    const item = this.shiftCommand(reply);
    if (!item) {
      return;
    }
    if (Command.checkFlag("ENTER_SUBSCRIBER_MODE", item.command.name)) {
      this.redis.condition.subscriber = new SubscriptionSet();
      this.redis.condition.subscriber.add(
        item.command.name,
        reply[1] as ChannelName
      );

      if (!fillSubCommand(item.command, reply[2])) {
        this.redis.commandQueue.unshift(item);
      }
    } else if (Command.checkFlag("EXIT_SUBSCRIBER_MODE", item.command.name)) {
      if (!fillUnsubCommand(item.command, reply[2])) {
        this.redis.commandQueue.unshift(item);
      }
    } else {
      if (item.command.name === "monitor" && this.redis.mode === "monitor") {
        // Redis may send the first MONITOR lines in the same chunk as the
        // "+OK", and the decoder hands them over synchronously. Switch to
        // monitoring now so they are not taken as replies to queued commands.
        this.redis.status = "monitoring";
      }
      this.handleTransactionReply(item, reply);
      item.command.resolve(reply);
    }
  }

  private returnPush(reply: ReplyData) {
    if (!Array.isArray(reply) || reply.length === 0) {
      return;
    }

    const replyTypeValue = reply[0];

    const replyType =
      typeof replyTypeValue === "string" || Buffer.isBuffer(replyTypeValue)
        ? replyTypeValue.toString()
        : null;

    if (!replyType) {
      return;
    }

    const maintenanceNotification = parseMaintenanceNotification(
      reply,
      replyType
    );

    if (maintenanceNotification) {
      this.handleMaintenanceNotification(maintenanceNotification);
      return;
    }

    debug('receive push "%s"', replyType);

    switch (replyType) {
      case "message":
      case "pmessage":
      case "smessage":
        this.handleSubscriberReply(reply);
        break;
      case "ssubscribe":
      case "subscribe":
      case "psubscribe": {
        if (!this.redis.condition.subscriber) {
          this.redis.condition.subscriber = new SubscriptionSet();
        }

        const channel = reply[1] as ChannelName;
        this.redis.condition.subscriber.add(replyType, channel);
        const item = this.shiftCommand(reply);
        if (!item) {
          return;
        }
        if (
          !fillSubCommand(item.command, reply[2] as string | Buffer | number)
        ) {
          this.redis.commandQueue.unshift(item);
        }
        break;
      }
      case "sunsubscribe":
      case "unsubscribe":
      case "punsubscribe": {
        const count = reply[2] as string | Buffer | number;

        if (this.redis.condition.subscriber) {
          // Empty channel names are valid; only a null or undefined reply
          // element means no channel.
          const channel = reply[1] == null ? null : (reply[1] as ChannelName);
          if (channel !== null) {
            this.redis.condition.subscriber.del(replyType, channel);
          }

          leaveSubscriberModeIfDone(this.redis.condition, count);
        }

        if (this.handleUnsolicitedUnsubscribe(replyType)) {
          return;
        }

        const item = this.shiftCommand(reply);
        if (!item) {
          return;
        }
        if (!fillUnsubCommand(item.command, count, this.redis.condition)) {
          this.redis.commandQueue.unshift(item);
        }
        break;
      }
    }
  }

  private handleMaintenanceNotification(
    notification: MaintenanceNotification
  ): void {
    maintenanceChannel.publish(notification);

    const handler = this.onMaintenanceNotification;
    if (!handler) {
      return;
    }

    try {
      void Promise.resolve(handler(notification)).catch((err) => {
        this.reportMaintenanceError(err);
      });
    } catch (err) {
      this.reportMaintenanceError(err);
    }
  }

  private reportMaintenanceError(err: unknown): void {
    this.dispatch(() => this.redis.silentEmit("error", toError(err)));
  }

  // Cluster sends unsolicited `sunsubscribe` pushes on slot migration; those
  // answer no queued command, so shifting the queue head would resolve an
  // unrelated in-flight command. Detected via a non-matching queue head, and
  // `sunsubscribe` reuses the ssubscribe-MOVED recovery path.
  private handleUnsolicitedUnsubscribe(replyType: string): boolean {
    const head = this.redis.commandQueue.peekFront();
    // Command names keep the user's casing (e.g. `call("UNSUBSCRIBE")`), while
    // reply types from the server are lowercase — compare case-insensitively
    // or an uppercase unsubscribe would be treated as unsolicited and its
    // reply dropped, desyncing the queue.
    if (head && head.command.name.toLowerCase() === replyType) {
      return false;
    }
    if (replyType === "sunsubscribe") {
      this.redis.emit("moved");
    }
    return true;
  }

  private handleSubscriberReply(reply: ReplyData): boolean {
    if (!this.redis.condition.subscriber) {
      return false;
    }
    const replyType = Array.isArray(reply) ? reply[0].toString() : null;
    debug('receive reply "%s" in subscriber mode', replyType);

    switch (replyType) {
      case "message":
        if (this.redis.listeners("message").length > 0) {
          // Check if there're listeners to avoid unnecessary `toString()`.
          this.redis.emit(
            "message",
            reply[1].toString(),
            reply[2] ? reply[2].toString() : ""
          );
        }
        this.redis.emit("messageBuffer", reply[1], reply[2]);
        break;
      case "pmessage": {
        const pattern = reply[1].toString();
        if (this.redis.listeners("pmessage").length > 0) {
          this.redis.emit(
            "pmessage",
            pattern,
            reply[2].toString(),
            reply[3].toString()
          );
        }
        this.redis.emit("pmessageBuffer", pattern, reply[2], reply[3]);
        break;
      }
      case "smessage": {
        if (this.redis.listeners("smessage").length > 0) {
          this.redis.emit(
            "smessage",
            reply[1].toString(),
            reply[2] ? reply[2].toString() : ""
          );
        }
        this.redis.emit("smessageBuffer", reply[1], reply[2]);
        break;
      }
      case "ssubscribe":
      case "subscribe":
      case "psubscribe": {
        const channel = reply[1] as ChannelName;
        this.redis.condition.subscriber.add(replyType, channel);
        const item = this.shiftCommand(reply);
        if (!item) {
          return;
        }
        if (!fillSubCommand(item.command, reply[2])) {
          this.redis.commandQueue.unshift(item);
        }
        break;
      }
      case "sunsubscribe":
      case "unsubscribe":
      case "punsubscribe": {
        // Empty channel names are valid; only a null or undefined reply
        // element means no channel.
        const channel = reply[1] == null ? null : (reply[1] as ChannelName);
        if (channel !== null) {
          this.redis.condition.subscriber.del(replyType, channel);
        }
        const count = reply[2];
        leaveSubscriberModeIfDone(this.redis.condition, count);
        if (this.handleUnsolicitedUnsubscribe(replyType)) {
          break;
        }
        const item = this.shiftCommand(reply);
        if (!item) {
          return;
        }
        if (!fillUnsubCommand(item.command, count, this.redis.condition)) {
          this.redis.commandQueue.unshift(item);
        }
        break;
      }
      default: {
        const item = this.shiftCommand(reply);
        if (!item) {
          return;
        }
        item.command.resolve(reply);
      }
    }
    return true;
  }

  private handleTransactionReply(item: CommandItem, reply: ReplyData): void {
    // Pipelined transactions apply their own transformers in
    // Pipeline#fillResult, so only record direct commands here.
    if (item.stream) {
      return;
    }

    const command = item.command as Command;
    const name = command.name.toLowerCase();
    if (name === "multi") {
      this.transactionCommands = [];
      return;
    }

    if (name === "discard" || name === "reset") {
      this.transactionCommands = null;
      return;
    }

    if (name === "exec") {
      const queued = this.transactionCommands;
      this.transactionCommands = null;
      if (
        queued &&
        Array.isArray(reply) &&
        this.redis.condition?.protocol === 3 &&
        this.redis.condition?.replyMapping === "legacy"
      ) {
        const count = Math.min(queued.length, reply.length);
        for (let i = 0; i < count; i++) {
          if (reply[i] instanceof Error) {
            continue;
          }
          try {
            reply[i] = queued[i].transformReply(reply[i] as any) as ReplyData;
          } catch (err) {
            reply[i] = err as any;
          }
        }
      }
      return;
    }

    if (this.transactionCommands && isQueuedReply(reply)) {
      this.transactionCommands.push(command);
    }
  }

  private handleMonitorReply(reply: ReplyData): boolean {
    if (this.redis.status !== "monitoring") {
      return false;
    }

    const replyStr = reply.toString();
    if (replyStr === "OK") {
      // Valid commands in the monitoring mode are AUTH and MONITOR,
      // both of which always reply with 'OK'.
      // So if we got an 'OK', we can make certain that
      // the reply is made to AUTH & MONITOR.
      return false;
    }

    // Since commands sent in the monitoring mode will trigger an exception,
    // any replies we received in the monitoring mode should consider to be
    // realtime monitor data instead of result of commands.
    const len = replyStr.indexOf(" ");
    const timestamp = replyStr.slice(0, len);
    const argIndex = replyStr.indexOf('"');
    const args = replyStr
      .slice(argIndex + 1, -1)
      .split('" "')
      .map((elem) => elem.replace(/\\"/g, '"'));
    const dbAndSource = replyStr.slice(len + 2, argIndex - 2).split(" ");
    this.redis.emit("monitor", timestamp, args, dbAndSource[1], dbAndSource[0]);
    return true;
  }

  private shiftCommand(reply: ReplyData | Error): CommandItem | null {
    const item = this.redis.commandQueue.shift();
    if (!item) {
      const message =
        "Command queue state error. If you can reproduce this, please report it.";
      const error = new Error(
        message +
          (reply instanceof Error
            ? ` Last error: ${reply.message}`
            : ` Last reply: ${reply.toString()}`)
      );
      this.redis.emit("error", error);
      return null;
    }
    if (
      this.redis.commandQueue.length === 0 &&
      this.redis.listenerCount(COMMAND_QUEUE_DRAINED) > 0
    ) {
      // Reply handling may put the shifted command back (partially
      // acknowledged multi-channel (un)subscribe) or resend it
      // (reconnectOnError), so only signal the drain once the current
      // processing turn completes with the queue still empty. The listener
      // check keeps the hot reply path free of deferred work unless a
      // drain waiter actually exists.
      process.nextTick(() => {
        if (this.redis.commandQueue.length === 0) {
          this.redis.emit(COMMAND_QUEUE_DRAINED);
        }
      });
    }
    return item;
  }
}

// The count carried by the reply and the subscription set are each a partial
// view of the connection's subscriptions. Regular channels and patterns share
// one count and shard channels have their own, so a count of zero says nothing
// about the other group; the set tracks only what this connection subscribed
// to through ioredis, so it cannot see a subscription the server holds but
// never acknowledged. Subscriber mode is left only when both are empty. A
// reply carrying no count is not authoritative and does not hold the
// connection in subscriber mode on its own.
function leaveSubscriberModeIfDone(
  condition: Condition,
  count: string | Buffer | number
) {
  const remaining = Number(count);
  const subscriber = condition.subscriber as SubscriptionSet;
  if (subscriber.isEmpty() && !(remaining > 0)) {
    condition.subscriber = false;
  }
}

// All string RESP types (simple, blob, verbatim) decode to Buffer rather than
// utf8 strings. This keeps the parser encoding-agnostic: ioredis decides
// utf8-vs-Buffer per command afterwards via `replyEncoding`. Decoding to utf8
// here would be irreversible and corrupt binary-safe values (e.g. DUMP output,
// serialized blobs), whereas bytes -> string stays lossless and deferred. This
// mirrors the old `redis-parser` running with `returnBuffers: true`.

// RESP2-compatible shapes: RESP3-only container and numeric types are
// flattened, so commands with a native ioredis API reply identically across
// both protocols. Strings stay buffers; utf8 conversion is decided per
// command by `replyEncoding`.
const legacyTypeMapping: TypeMapping = {
  [RESP_TYPES.SIMPLE_STRING]: Buffer,
  [RESP_TYPES.BLOB_STRING]: Buffer,
  [RESP_TYPES.VERBATIM_STRING]: Buffer,
  [RESP_TYPES.BIG_NUMBER]: String,
  // RESP2 represented doubles as bulk strings and booleans as `1`/`0`
  // integers. Decode doubles to Buffer (like blob strings, so `replyEncoding`
  // still chooses string-vs-buffer per command) and booleans to numbers, so
  // RESP3 replies match the classic RESP2 shape.
  [RESP_TYPES.DOUBLE]: Buffer,
  [RESP_TYPES.BOOLEAN]: Number,
  [RESP_TYPES.MAP]: Array,
  [RESP_TYPES.SET]: Array,
};

// Leaving MAP and DOUBLE unmapped makes the decoder produce plain objects
// (with string keys) and numbers respectively.
const resp3TypeMapping: TypeMapping = {
  [RESP_TYPES.SIMPLE_STRING]: Buffer,
  [RESP_TYPES.BLOB_STRING]: Buffer,
  [RESP_TYPES.VERBATIM_STRING]: Buffer,
  [RESP_TYPES.BIG_NUMBER]: String,
  [RESP_TYPES.SET]: Array,
};

function getParserTypeMapping(parserOptions: ParserOptions): TypeMapping {
  const base =
    parserOptions.replyMapping === "resp3"
      ? resp3TypeMapping
      : legacyTypeMapping;

  // `stringNumbers` means "all numerics as strings", so it wins over the
  // preset for DOUBLE as well.
  return parserOptions.stringNumbers
    ? { ...base, [RESP_TYPES.NUMBER]: String, [RESP_TYPES.DOUBLE]: String }
    : base;
}

const remainingRepliesMap = new WeakMap<Respondable, number>();

function fillSubCommand(command: Respondable, count: string | Buffer | number) {
  let remainingReplies = remainingRepliesMap.has(command)
    ? remainingRepliesMap.get(command)
    : command.args.length;

  remainingReplies -= 1;

  if (remainingReplies <= 0) {
    command.resolve(count);
    remainingRepliesMap.delete(command);
    return true;
  }
  remainingRepliesMap.set(command, remainingReplies);
  return false;
}

function fillUnsubCommand(
  command: Respondable,
  count: string | Buffer | number,
  condition?: Condition
) {
  let remainingReplies = remainingRepliesMap.has(command)
    ? remainingRepliesMap.get(command)
    : command.args.length;

  if (remainingReplies === 0) {
    // The count also covers the other kind, which may stay subscribed.
    const subscriber = condition?.subscriber;
    if (
      Number(count) === 0 ||
      (subscriber &&
        subscriber.size(command.name.toLowerCase() as DelSet) === 0)
    ) {
      remainingRepliesMap.delete(command);
      command.resolve(count);
      return true;
    }
    return false;
  }

  remainingReplies -= 1;
  if (remainingReplies <= 0) {
    command.resolve(count);
    return true;
  }
  remainingRepliesMap.set(command, remainingReplies);
  return false;
}

function isQueuedReply(reply: ReplyData): boolean {
  if (Buffer.isBuffer(reply)) {
    return reply.toString() === "QUEUED";
  }
  return reply === "QUEUED";
}
