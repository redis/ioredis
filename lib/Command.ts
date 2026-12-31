import { exists, getKeyIndexes } from "@ioredis/commands";
import type Redis from "./Redis";
import { finishOperation, scriptFallback } from "./utils/operation";
import { errorChannel, operationChannel } from "./utils/diagnostics";
import { reportCommandError } from "./utils/commandErrors";
import * as calculateSlot from "./utils/calculateSlot";
import asCallback from "standard-as-callback";
import {
  convertBufferToString,
  optimizeErrorStack,
  toArg,
  convertMapToArray,
  convertObjectToArray,
} from "./utils";
import {
  Callback,
  Respondable,
  CommandParameter,
  ProtocolVersion,
  ReplyMappingMode,
} from "./types";
import {
  parseBlockOption,
  parseSecondsArgument,
} from "./utils/argumentParsers";
import {
  ReplyContext,
  ReplyTransformer,
  sortedSetWithScorePairCommands,
  transformPairReply,
  transformStreamReadReply,
  transformVsimReply,
} from "./replyTransformers";

export type ArgumentType =
  | string
  | Buffer
  | number
  | (string | Buffer | number | any[])[];

interface CommandOptions {
  /**
   * Set the encoding of the reply, by default buffer will be returned.
   */
  replyEncoding?: BufferEncoding | null;
  errorStack?: Error;
  keyPrefix?: string;
  /**
   * Force the command to be readOnly so it will also execute on slaves
   */
  readOnly?: boolean;
}

type ArgumentTransformer = (args: any[]) => any[];
interface FlagMap {
  [flag: string]: { [command: string]: true };
}

// The RESP3 reply transformers also apply to uppercase names, e.g. call("XREAD").
const caseInsensitiveReplyTransformers = new Set<ReplyTransformer>([
  transformPairReply,
  transformStreamReadReply,
  transformVsimReply,
]);

export interface CommandNameFlags {
  // Commands that can be processed when client is in the subscriber mode
  VALID_IN_SUBSCRIBER_MODE: [
    "subscribe",
    "psubscribe",
    "unsubscribe",
    "punsubscribe",
    "ssubscribe",
    "sunsubscribe",
    "ping",
    "quit"
  ];
  // Commands that are valid in monitor mode
  VALID_IN_MONITOR_MODE: ["monitor", "auth"];
  // Commands that will turn current connection into subscriber mode
  ENTER_SUBSCRIBER_MODE: ["subscribe", "psubscribe", "ssubscribe"];
  // Commands that may make current connection quit subscriber mode
  EXIT_SUBSCRIBER_MODE: ["unsubscribe", "punsubscribe", "sunsubscribe"];
  // Commands that will make client disconnect from server TODO shutdown?
  WILL_DISCONNECT: ["quit"];
  // Commands that are sent when the client is connecting
  HANDSHAKE_COMMANDS: ["auth", "hello", "select", "client", "readonly", "info"];
  // Commands that should not trigger a reconnection when errors occur
  IGNORE_RECONNECT_ON_ERROR: ["client"];
  // Commands that block
  BLOCKING_COMMANDS: [
    "blpop",
    "brpop",
    "brpoplpush",
    "blmove",
    "blmovem",
    "bzmove",
    "bzpopmin",
    "bzpopmax",
    "bzmpop",
    "blmpop",
    "xread",
    "xreadgroup"
  ];
  // Commands that have timeout as the last argument
  LAST_ARG_TIMEOUT_COMMANDS: [
    "blpop",
    "brpop",
    "brpoplpush",
    "blmove",
    "bzpopmin",
    "bzpopmax"
  ];
  // Commands that have timeout as the first argument
  FIRST_ARG_TIMEOUT_COMMANDS: ["bzmpop", "blmpop"];
  // Commands that have BLOCK option
  BLOCK_OPTION_COMMANDS: ["xread", "xreadgroup"];
  // Commands that can carry credentials in their arguments
  SENSITIVE_ARGS_COMMANDS: [
    "auth",
    "hello",
    "migrate",
    "acl",
    "config",
    "sentinel"
  ];
}

/**
 * Command instance
 *
 * It's rare that you need to create a Command instance yourself.
 *
 * ```js
 * var infoCommand = new Command('info', null, function (err, result) {
 *   console.log('result', result);
 * });
 *
 * redis.sendCommand(infoCommand);
 *
 * // When no callback provided, Command instance will have a `promise` property,
 * // which will resolve/reject with the result of the command.
 * var getCommand = new Command('get', ['foo']);
 * getCommand.promise.then(function (result) {
 *   console.log('result', result);
 * });
 * ```
 */
export default class Command implements Respondable {
  static FLAGS: {
    [key in keyof CommandNameFlags]: CommandNameFlags[key];
  } = {
    VALID_IN_SUBSCRIBER_MODE: [
      "subscribe",
      "psubscribe",
      "unsubscribe",
      "punsubscribe",
      "ssubscribe",
      "sunsubscribe",
      "ping",
      "quit",
    ],
    VALID_IN_MONITOR_MODE: ["monitor", "auth"],
    ENTER_SUBSCRIBER_MODE: ["subscribe", "psubscribe", "ssubscribe"],
    EXIT_SUBSCRIBER_MODE: ["unsubscribe", "punsubscribe", "sunsubscribe"],
    WILL_DISCONNECT: ["quit"],
    HANDSHAKE_COMMANDS: [
      "auth",
      "hello",
      "select",
      "client",
      "readonly",
      "info",
    ],
    IGNORE_RECONNECT_ON_ERROR: ["client"],
    BLOCKING_COMMANDS: [
      "blpop",
      "brpop",
      "brpoplpush",
      "blmove",
      "blmovem",
      "bzmove",
      "bzpopmin",
      "bzpopmax",
      "bzmpop",
      "blmpop",
      "xread",
      "xreadgroup",
    ],
    LAST_ARG_TIMEOUT_COMMANDS: [
      "blpop",
      "brpop",
      "brpoplpush",
      "blmove",
      "bzpopmin",
      "bzpopmax",
    ],
    FIRST_ARG_TIMEOUT_COMMANDS: ["bzmpop", "blmpop"],
    BLOCK_OPTION_COMMANDS: ["xread", "xreadgroup"],
    SENSITIVE_ARGS_COMMANDS: [
      "auth",
      "hello",
      "migrate",
      "acl",
      "config",
      "sentinel",
    ],
  };

  private static flagMap?: FlagMap;
  private static _transformer: {
    argument: { [command: string]: ArgumentTransformer };
    reply: { [command: string]: ReplyTransformer };
  } = {
    argument: {},
    reply: {},
  };

  /**
   * Check whether the command has the flag
   */
  static checkFlag<T extends keyof CommandNameFlags>(
    flagName: T,
    commandName: string
  ): commandName is CommandNameFlags[T][number] {
    commandName = commandName.toLowerCase();
    return !!this.getFlagMap()[flagName][commandName];
  }

  /**
   * Returns the arguments of a command with credentials replaced by `"[REDACTED]"`,
   * so that the command can be attached to errors and logged safely:
   *
   * - `AUTH`: all arguments
   * - `HELLO ... AUTH username password`: the username and the password
   * - `MIGRATE ... AUTH password` / `AUTH2 username password`: the credentials
   * - `ACL SETUSER username ...rules`: the password rules (`>`, `<`, `#` and `!`)
   * - `CONFIG SET parameter value ...`: the values
   * - `SENTINEL SET master option value ...`: the values of `auth-pass` and `auth-user`
   * - `SENTINEL CONFIG SET parameter value ...`: the values
   *
   * Other commands get their arguments back unchanged.
   */
  static redactSensitiveArgs(
    commandName: string,
    args: CommandParameter[]
  ): CommandParameter[] {
    if (!Command.checkFlag("SENSITIVE_ARGS_COMMANDS", commandName)) {
      return args;
    }
    const token = (index: number) =>
      index < args.length ? String(args[index]).toLowerCase() : undefined;
    const redacted = args.slice();
    const redact = (index: number) => {
      if (index < redacted.length) {
        redacted[index] = "[REDACTED]";
      }
    };
    // Redacts the values of a "parameter value [parameter value ...]" list that starts at `start`.
    // With an odd number of arguments the pairs are not reliable, so everything is redacted.
    const redactParameterValues = (start: number) => {
      const malformed = (args.length - start) % 2 !== 0;
      for (let i = start; i < args.length; i++) {
        if (malformed || (i - start) % 2 === 1) {
          redact(i);
        }
      }
    };

    switch (commandName.toLowerCase()) {
      case "auth":
        return args.map(() => "[REDACTED]");
      case "hello":
        // HELLO [protover [AUTH username password] [SETNAME clientname]]
        // Scan from the first argument, so a malformed HELLO without protover is covered too.
        for (let i = 0; i < args.length; i++) {
          if (token(i) === "auth") {
            redact(i + 1);
            redact(i + 2);
            i += 2;
          } else if (token(i) === "setname") {
            i += 1;
          }
        }
        return redacted;
      case "migrate":
        // MIGRATE host port key db timeout [COPY] [REPLACE]
        //   [AUTH password | AUTH2 username password] [KEYS key ...]
        // Scan right after the key (db and timeout are numbers), so a malformed MIGRATE
        // that misses one of them is covered too.
        for (let i = 3; i < args.length; i++) {
          if (token(i) === "auth") {
            redact(i + 1);
            i += 1;
          } else if (token(i) === "auth2") {
            redact(i + 1);
            redact(i + 2);
            i += 2;
          } else if (token(i) === "keys") {
            break;
          }
        }
        return redacted;
      case "acl":
        // ACL SETUSER username [rule ...]
        if (token(0) === "setuser") {
          for (let i = 2; i < args.length; i++) {
            if (/^[><#!]/.test(String(args[i]))) {
              redact(i);
            }
          }
        }
        return redacted;
      case "config":
        // CONFIG SET parameter value [parameter value ...]
        if (token(0) === "set") {
          redactParameterValues(1);
        }
        return redacted;
      case "sentinel":
        // SENTINEL SET master option value [option value ...]
        // Options take one or two values (rename-command), and a malformed command
        // can shift them, so look at every token instead of stepping through pairs.
        if (token(0) === "set") {
          for (let i = 2; i < args.length; i++) {
            if (token(i) === "auth-pass" || token(i) === "auth-user") {
              redact(i + 1);
              i += 1;
            }
          }
          // SENTINEL CONFIG SET parameter value [parameter value ...]
        } else if (token(0) === "config" && token(1) === "set") {
          redactParameterValues(2);
        }
        return redacted;
      default:
        return args;
    }
  }

  static setArgumentTransformer(name: string, func: ArgumentTransformer) {
    this._transformer.argument[name] = func;
  }

  static setReplyTransformer(name: string, func: ReplyTransformer) {
    this._transformer.reply[name] = func;
  }

  private static getFlagMap(): FlagMap {
    if (!this.flagMap) {
      this.flagMap = Object.keys(Command.FLAGS).reduce(
        (map: FlagMap, flagName: string) => {
          map[flagName] = {};
          Command.FLAGS[flagName].forEach((commandName: string) => {
            map[flagName][commandName] = true;
          });
          return map;
        },
        {}
      );
    }
    return this.flagMap;
  }

  ignore?: boolean;
  isReadOnly?: boolean;

  args: CommandParameter[];
  inTransaction = false;
  pipelineIndex?: number;
  /**
   * A redirection (MOVED, ASK or TRYAGAIN) the command received as part of a
   * cluster pipeline, and the connection that returned it. Cluster#sendCommand
   * follows it as if the command had received it when sent on its own.
   * @ignore
   */
  redirection?: { error: Error; from: Redis };
  isTraced = false;

  isResolved = false;
  isSettled = false;
  reject: (err: Error) => void;
  resolve: (result: any) => void;
  promise: Promise<any>;

  private replyEncoding: BufferEncoding | null;
  private protocol: ProtocolVersion;
  private replyMapping: ReplyMappingMode;
  private errorStack: Error;
  private bufferMode: boolean;
  private callback: Callback;
  private transformed = false;
  private _commandTimeoutTimer?: NodeJS.Timeout;
  private _commandDeadline?: number;
  private _blockingTimeoutTimer?: NodeJS.Timeout;
  private _blockingDeadline?: number;

  private slot?: number | null;
  private keys?: Array<string | Buffer>;

  /**
   * Creates an instance of Command.
   * @param name Command name
   * @param args An array of command arguments
   * @param options
   * @param callback The callback that handles the response.
   * If omit, the response will be handled via Promise
   */
  constructor(
    public name: string,
    args: Array<ArgumentType> = [],
    options: CommandOptions = {},
    callback?: Callback
  ) {
    this.replyEncoding = options.replyEncoding;
    this.protocol = 2;
    this.replyMapping = "legacy";
    this.errorStack = options.errorStack;

    this.args = args.flat();
    this.callback = callback;

    this.initPromise();

    if (options.keyPrefix) {
      // @ts-expect-error
      const isBufferKeyPrefix = options.keyPrefix instanceof Buffer;
      // @ts-expect-error
      let keyPrefixBuffer: Buffer | null = isBufferKeyPrefix
        ? options.keyPrefix
        : null;
      this._iterateKeys((key) => {
        if (key instanceof Buffer) {
          if (keyPrefixBuffer === null) {
            keyPrefixBuffer = Buffer.from(options.keyPrefix);
          }
          return Buffer.concat([keyPrefixBuffer, key]);
        } else if (isBufferKeyPrefix) {
          // @ts-expect-error
          return Buffer.concat([options.keyPrefix, Buffer.from(String(key))]);
        }
        return options.keyPrefix + key;
      });
    }

    if (options.readOnly) {
      this.isReadOnly = true;
    }
  }

  getSlot() {
    if (typeof this.slot === "undefined") {
      const key = this.getKeys()[0];
      this.slot = key == null ? null : calculateSlot(key);
    }
    return this.slot;
  }

  getKeys(): Array<string | Buffer> {
    return this._iterateKeys();
  }

  setReplyContext(context: ReplyContext | null | undefined): void {
    this.protocol = context?.protocol ?? 2;
    this.replyMapping = context?.replyMapping ?? "legacy";
  }

  /**
   * Convert command to writable buffer or string
   */
  toWritable(_socket: object): string | Buffer {
    let result;
    const commandStr =
      "*" +
      (this.args.length + 1) +
      "\r\n$" +
      Buffer.byteLength(this.name) +
      "\r\n" +
      this.name +
      "\r\n";

    if (this.bufferMode) {
      const buffers = new MixedBuffers();
      buffers.push(commandStr);
      for (let i = 0; i < this.args.length; ++i) {
        const arg = this.args[i];
        if (arg instanceof Buffer) {
          if (arg.length === 0) {
            buffers.push("$0\r\n\r\n");
          } else {
            buffers.push("$" + arg.length + "\r\n");
            buffers.push(arg);
            buffers.push("\r\n");
          }
        } else {
          buffers.push(
            "$" +
              Buffer.byteLength(arg as string | Buffer) +
              "\r\n" +
              arg +
              "\r\n"
          );
        }
      }
      result = buffers.toBuffer();
    } else {
      result = commandStr;
      for (let i = 0; i < this.args.length; ++i) {
        const arg = this.args[i];
        result +=
          "$" +
          Buffer.byteLength(arg as string | Buffer) +
          "\r\n" +
          arg +
          "\r\n";
      }
    }
    return result;
  }

  stringifyArguments(): void {
    for (let i = 0; i < this.args.length; ++i) {
      const arg = this.args[i];
      if (typeof arg === "string") {
        // buffers and strings don't need any transformation
      } else if (arg instanceof Buffer) {
        this.bufferMode = true;
      } else {
        this.args[i] = toArg(arg);
      }
    }
  }

  /**
   * Convert buffer/buffer[] to string/string[],
   * and apply reply transformer.
   */
  transformReply(
    result: Buffer | Buffer[]
  ): string | string[] | Buffer | Buffer[] {
    if (this.replyEncoding) {
      result = convertBufferToString(result, this.replyEncoding);
    }
    let transformer = Command._transformer.reply[this.name];
    if (!transformer) {
      const lowercaseTransformer =
        Command._transformer.reply[this.name.toLowerCase()];
      if (caseInsensitiveReplyTransformers.has(lowercaseTransformer)) {
        transformer = lowercaseTransformer;
      }
    }
    if (transformer) {
      result = transformer(result, {
        commandName: this.name,
        protocol: this.protocol,
        replyMapping: this.replyMapping,
      });
    }

    return result;
  }

  /**
   * Set the wait time before terminating the attempt to execute a command
   * and generating an error.
   */
  setTimeout(ms: number, createTimeoutError?: () => Error) {
    if (!this._commandTimeoutTimer) {
      this._commandDeadline = Date.now() + ms;
      this._commandTimeoutTimer = setTimeout(() => {
        if (!this.isSettled) {
          this.reject(
            createTimeoutError
              ? createTimeoutError()
              : new Error("Command timed out")
          );
        }
      }, ms);
    }
  }

  /**
   * Extend a running command timeout so that it expires no earlier than
   * `ms` from now. The deadline is only ever extended, never shortened, and
   * a command without a running timeout is left untouched. The timeout error
   * is always replaced, even when the deadline stays unchanged.
   */
  extendTimeout(ms: number, createTimeoutError?: () => Error) {
    if (!this._commandTimeoutTimer || this.isSettled) {
      return;
    }

    const proposed = Date.now() + ms;
    const deadline =
      this._commandDeadline === undefined
        ? proposed
        : Math.max(this._commandDeadline, proposed);

    clearTimeout(this._commandTimeoutTimer);
    this._commandDeadline = deadline;
    this._commandTimeoutTimer = setTimeout(() => {
      if (!this.isSettled) {
        this.reject(
          createTimeoutError
            ? createTimeoutError()
            : new Error("Command timed out")
        );
      }
    }, deadline - Date.now());
  }

  /**
   * Set a timeout for blocking commands.
   * When the timeout expires, the command resolves with null (matching Redis behavior).
   * This handles the case of undetectable network failures (e.g., docker network disconnect)
   * where the TCP connection becomes a zombie and no close event fires.
   */
  setBlockingTimeout(ms: number) {
    if (ms <= 0) {
      return;
    }

    // Clear existing timer if any (can happen when command moves from offline to command queue)
    if (this._blockingTimeoutTimer) {
      clearTimeout(this._blockingTimeoutTimer);
      this._blockingTimeoutTimer = undefined;
    }

    const now = Date.now();

    // First call: establish absolute deadline
    if (this._blockingDeadline === undefined) {
      this._blockingDeadline = now + ms;
    }

    // Check if we've already exceeded the deadline
    const remaining = this._blockingDeadline - now;
    if (remaining <= 0) {
      // Resolve with null to indicate timeout (same as Redis behavior)
      this.resolve(null);
      return;
    }

    this._blockingTimeoutTimer = setTimeout(() => {
      if (this.isSettled) {
        this._blockingTimeoutTimer = undefined;
        return;
      }

      this._blockingTimeoutTimer = undefined;

      // Timeout expired - resolve with null (same as Redis behavior when blocking command times out)
      this.resolve(null);
    }, remaining);
  }

  /**
   * Extract the blocking timeout from the command arguments.
   *
   * @returns The timeout in seconds, null for indefinite blocking (timeout of 0),
   *          or undefined if this is not a blocking command
   */
  extractBlockingTimeout(): number | null | undefined {
    const args = this.args;

    if (!args || args.length === 0) {
      return undefined;
    }

    const name = this.name.toLowerCase();

    // BLMOVEM may have trailing options, but its timeout is always the fifth argument.
    if (name === "blmovem") {
      return parseSecondsArgument(args[4]);
    }

    // BZMOVE may have a trailing COUNT, but its timeout is always the fourth argument.
    if (name === "bzmove") {
      return parseSecondsArgument(args[3]);
    }

    if (Command.checkFlag("LAST_ARG_TIMEOUT_COMMANDS", name)) {
      return parseSecondsArgument(args[args.length - 1]);
    }

    if (Command.checkFlag("FIRST_ARG_TIMEOUT_COMMANDS", name)) {
      return parseSecondsArgument(args[0]);
    }

    if (Command.checkFlag("BLOCK_OPTION_COMMANDS", name)) {
      return parseBlockOption(args);
    }

    return undefined;
  }

  private _clearTimers() {
    const existingTimer = this._commandTimeoutTimer;
    if (existingTimer) {
      clearTimeout(existingTimer);
      delete this._commandTimeoutTimer;
    }

    const blockingTimer = this._blockingTimeoutTimer;
    if (blockingTimer) {
      clearTimeout(blockingTimer);
      delete this._blockingTimeoutTimer;
    }
  }

  private initPromise() {
    this.isResolved = false;
    this.isSettled = false;

    const promise = new Promise((resolve, reject) => {
      if (!this.transformed) {
        this.transformed = true;
        const transformer = Command._transformer.argument[this.name];
        if (transformer) {
          this.args = transformer(this.args);
        }
        this.stringifyArguments();
      }

      this.resolve = this._convertValue(resolve);
      this.reject = (err: Error) => {
        this._clearTimers();
        // A pipeline can retry the whole batch after a command rejects.
        if (
          !this.isSettled &&
          errorChannel.hasSubscribers &&
          this.pipelineIndex === undefined
        ) {
          reportCommandError(this, err);
        }
        this.isSettled = true;
        if (operationChannel.hasSubscribers && !this[scriptFallback])
          finishOperation(this, err);
        if (this.errorStack) {
          reject(optimizeErrorStack(err, this.errorStack.stack, __dirname));
        } else {
          reject(err);
        }
      };
    });

    this.promise = asCallback(promise, this.callback);
  }

  /**
   * Iterate through the command arguments that are considered keys.
   */
  private _iterateKeys(
    transform: (key: CommandParameter) => CommandParameter = (key) => key
  ): (string | Buffer)[] {
    if (typeof this.keys === "undefined") {
      this.keys = [];
      if (exists(this.name, { caseInsensitive: true })) {
        // @ts-expect-error
        const keyIndexes = getKeyIndexes(this.name, this.args, {
          nameCaseInsensitive: true,
        });
        for (const index of keyIndexes) {
          this.args[index] = transform(this.args[index]);
          this.keys.push(this.args[index] as string | Buffer);
        }
      }
    }
    return this.keys;
  }

  /**
   * Convert the value from buffer to the target encoding.
   */
  private _convertValue(resolve: Function): (result: any) => void {
    return (value) => {
      try {
        this._clearTimers();
        resolve(this.transformReply(value));
        this.isResolved = true;
        this.isSettled = true;
        if (operationChannel.hasSubscribers) finishOperation(this);
      } catch (err) {
        this.reject(err);
      }
      return this.promise;
    };
  }
}

const msetArgumentTransformer = function (args) {
  if (args.length === 1) {
    if (args[0] instanceof Map) {
      return convertMapToArray(args[0]);
    }
    if (typeof args[0] === "object" && args[0] !== null) {
      return convertObjectToArray(args[0]);
    }
  }
  return args;
};

const hsetArgumentTransformer = function (args) {
  if (args.length === 2) {
    if (args[1] instanceof Map) {
      return [args[0]].concat(convertMapToArray(args[1]));
    }
    if (typeof args[1] === "object" && args[1] !== null) {
      return [args[0]].concat(convertObjectToArray(args[1]));
    }
  }
  return args;
};

Command.setArgumentTransformer("mset", msetArgumentTransformer);
Command.setArgumentTransformer("msetnx", msetArgumentTransformer);

Command.setArgumentTransformer("hset", hsetArgumentTransformer);
Command.setArgumentTransformer("hmset", hsetArgumentTransformer);

Command.setReplyTransformer("hgetall", function (result) {
  if (Array.isArray(result)) {
    const obj = {};
    for (let i = 0; i < result.length; i += 2) {
      const key = result[i];
      const value = result[i + 1];
      if (key in obj) {
        // can only be truthy if the property is special somehow, like '__proto__' or 'constructor'
        // https://github.com/luin/ioredis/issues/1267
        Object.defineProperty(obj, key, {
          value,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      } else {
        obj[key] = value;
      }
    }
    return obj;
  }
  return result;
});

Command.setReplyTransformer("vsim", transformVsimReply);
Command.setReplyTransformer("hrandfield", transformPairReply);
Command.setReplyTransformer("xread", transformStreamReadReply);
Command.setReplyTransformer("xreadgroup", transformStreamReadReply);

for (const command of sortedSetWithScorePairCommands) {
  Command.setReplyTransformer(command, transformPairReply);
}

class MixedBuffers {
  length = 0;
  items = [];

  push(x: string | Buffer) {
    this.length += Buffer.byteLength(x);
    this.items.push(x);
  }

  toBuffer(): Buffer {
    const result = Buffer.allocUnsafe(this.length);
    let offset = 0;
    for (const item of this.items) {
      const length = Buffer.byteLength(item);
      Buffer.isBuffer(item)
        ? (item as Buffer).copy(result, offset)
        : result.write(item, offset, length);
      offset += length;
    }
    return result;
  }
}
