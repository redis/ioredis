import * as calculateSlot from "./utils/calculateSlot";
import { exists, hasFlag } from "@ioredis/commands";
import asCallback from "standard-as-callback";
import { deprecate } from "util";
import Redis from "./Redis";
import Cluster from "./cluster";
import Command from "./Command";
import { Callback, PipelineWriteableStream } from "./types";
import { constants } from "buffer";
import { noop } from "./utils";
import { getNodeKey } from "./cluster/util";
import { errorChannel } from "./utils/diagnostics";
import { reportCommandError } from "./utils/commandErrors";
import Commander from "./utils/Commander";
import { interceptHimportPipeline } from "./himport/HimportCoordinator";

/*
  This function derives from the cluster-key-slot implementation.
  Instead of checking that all keys have the same slot, it checks that all slots are served by the same set of nodes.
  If this is satisfied, it returns the first key's slot.
*/
function generateMultiWithNodes(redis, keys) {
  const slot = calculateSlot(keys[0]);
  const target = redis._groupsBySlot[slot];

  for (let i = 1; i < keys.length; i++) {
    if (redis._groupsBySlot[calculateSlot(keys[i])] !== target) {
      return -1;
    }
  }

  return slot;
}

// Redis returns these before it executes the command, so the command is known
// not to have run and can be sent again on its own.
function isRedirectionError(err: Error): boolean {
  const code = typeof err?.message === "string" && err.message.split(" ")[0];
  return code === "MOVED" || code === "ASK" || code === "TRYAGAIN";
}

// Only redis.multi() unwraps EXEC and rejects the whole transaction.
export const kTransaction = Symbol("transaction");

// The pipeline decrements its transaction depth before enqueueing EXEC.
function isTransactionCommand(command: Command): boolean {
  return command.inTransaction || command.name === "exec";
}

// A successful command outside a transaction keeps the pipeline from being
// retried as a whole unless it is read-only, since a retry would run it again.
function isReadOnly(command: Command): boolean {
  return (
    exists(command.name, { caseInsensitive: true }) &&
    hasFlag(command.name, "readonly", { nameCaseInsensitive: true })
  );
}

/**
 * Lets a pipelined command whose own reply is a redirection leave the batch
 * and be resent through the cluster as a single command, which follows the
 * redirection it received and any later ones itself. Successful commands are
 * not resent, and the command's promise settles once, with its final reply.
 */
function resendOnRedirection(
  cluster: Cluster,
  command: Command,
  node: { redis?: Redis }
) {
  const reject = command.reject;
  command.reject = function (err) {
    command.reject = reject;
    if (!isRedirectionError(err)) {
      reject.call(command, err);
      return;
    }
    // It is no longer part of this batch's replies, so a closed connection
    // must not abort it as a fragment of a partially answered pipeline.
    command.pipelineIndex = undefined;
    // sendCommand has assigned node.redis by the time a reply arrives.
    command.redirection = { error: err, from: node.redis };
    cluster.sendCommand(command);
  };
}

class Pipeline extends Commander<{ type: "pipeline" }> {
  isCluster: boolean;
  isPipeline = true;
  leftRedirections: { value?: number };

  promise: Promise<unknown>;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;

  private replyPending = 0;
  private _queue = [];
  private _result = [];
  private _transactions = 0;
  private _shaToScript = {};
  private preferKey: string;

  constructor(public redis: Redis | Cluster) {
    super();
    this.isCluster =
      this.redis.constructor.name === "Cluster" || this.redis.isCluster;
    this.options = redis.options;

    Object.keys(redis.scriptsSet).forEach((name) => {
      const script = redis.scriptsSet[name];
      this._shaToScript[script.sha] = script;
      this[name] = redis[name];
      this[name + "Buffer"] = redis[name + "Buffer"];
    });

    redis.addedBuiltinSet.forEach((name) => {
      this[name] = redis[name];
      this[name + "Buffer"] = redis[name + "Buffer"];
    });

    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });

    const _this = this;
    Object.defineProperty(this, "length", {
      get: function () {
        return _this._queue.length;
      },
    });
  }

  fillResult(value: unknown[], position: number) {
    if (this._queue[position].name === "exec" && Array.isArray(value[1])) {
      const execLength = value[1].length;
      for (let i = 0; i < execLength; i++) {
        if (value[1][i] instanceof Error) {
          continue;
        }
        const cmd = this._queue[position - (execLength - i)];
        try {
          value[1][i] = cmd.transformReply(value[1][i]);
        } catch (err) {
          value[1][i] = err;
        }
      }
    }
    this._result[position] = value;

    if (--this.replyPending) {
      return;
    }

    let retriable = true;
    let exhausted = false;
    if (this.isCluster) {
      let commonError: Error;
      let failedCommand: Command;
      for (let i = 0; i < this._result.length; ++i) {
        const error = this._result[i][0];
        const command = this._queue[i];
        if (error) {
          if (
            command.name === "exec" &&
            error.message ===
              "EXECABORT Transaction discarded because of previous errors."
          ) {
            continue;
          }
          if (!commonError) {
            commonError = error;
            failedCommand = command;
          } else if (
            commonError.name !== error.name ||
            commonError.message !== error.message
          ) {
            retriable = false;
            break;
          }
        } else if (!command.inTransaction && !isReadOnly(command)) {
          retriable = false;
          break;
        }
      }
      if (commonError && retriable) {
        const _this = this;
        const errv = commonError.message.split(" ");
        const queue = this._queue;
        let inTransaction = false;
        this._queue = [];
        for (let i = 0; i < queue.length; ++i) {
          if (
            errv[0] === "ASK" &&
            !inTransaction &&
            queue[i].name !== "asking" &&
            (!queue[i - 1] || queue[i - 1].name !== "asking")
          ) {
            const asking = new Command("asking");
            asking.ignore = true;
            this.sendCommand(asking);
          }
          queue[i].initPromise();
          this.sendCommand(queue[i]);
          inTransaction = queue[i].inTransaction;
        }

        let matched = true;
        if (typeof this.leftRedirections === "undefined") {
          this.leftRedirections = {};
        }
        const exec = function () {
          _this.exec();
        };
        const cluster = this.redis as Cluster;
        cluster.handleError(commonError, this.leftRedirections, {
          reportError: errorChannel.hasSubscribers
            ? (internal: boolean, attempt: number) => {
                for (let i = 0; i < queue.length; ++i) {
                  const error = this._result[i][0];
                  const command = queue[i];
                  // Count a retried transaction once and independent failures separately.
                  if (
                    error &&
                    (command === failedCommand ||
                      !isTransactionCommand(command))
                  ) {
                    reportCommandError(command, error, internal, attempt);
                  }
                }
              }
            : undefined,
          moved: function (slot: number, key: string) {
            const mapped = cluster["natMapper"](key);
            const mappedKey = getNodeKey(mapped);
            cluster["connectionPool"].findOrCreate(mapped);
            _this.preferKey = mappedKey;
            if (cluster.slots[slot]) {
              if (cluster.slots[slot][0] !== mappedKey) {
                cluster.slots[slot] = [mappedKey];
              }
            } else {
              cluster.slots[slot] = [mappedKey];
            }
            cluster._groupsBySlot[slot] =
              cluster._groupsIds[cluster.slots[slot].join(";")];
            cluster.refreshSlotsCache();
            _this.exec();
          },
          ask: function (_slot: string, key: string) {
            const mapped = cluster["natMapper"](key);
            cluster["connectionPool"].findOrCreate(mapped);
            _this.preferKey = getNodeKey(mapped);
            _this.exec();
          },
          tryagain: exec,
          clusterDown: exec,
          connectionClosed: exec,
          maxRedirections: () => {
            exhausted = true;
            matched = false;
          },
          defaults: () => {
            matched = false;
          },
        });
        if (matched) {
          return;
        }
      }
    }

    let ignoredCount = 0;
    for (let i = 0; i < this._queue.length - ignoredCount; ++i) {
      if (this._queue[i + ignoredCount].ignore) {
        ignoredCount += 1;
      }
      this._result[i] = this._result[i + ignoredCount];
      const error = this._result[i]?.[0];
      if (error && errorChannel.hasSubscribers) {
        const command = this._queue[i + ignoredCount];
        if (this[kTransaction] && command.name === "exec") {
          // On exhaustion the router already reported the original failure.
          if (!exhausted) reportCommandError(command, error);
        } else if (!isTransactionCommand(command)) {
          // Only batches ineligible for replay bypass the Cluster router.
          const clusterAttempt = this.isCluster && !retriable ? 0 : undefined;
          reportCommandError(command, error, false, clusterAttempt);
        }
      }
    }
    this.resolve(this._result.slice(0, this._result.length - ignoredCount));
  }

  sendCommand(command: Command): unknown {
    if (this._transactions > 0) {
      command.inTransaction = true;
    }

    const position = this._queue.length;
    command.pipelineIndex = position;

    command.promise
      .then((result) => {
        this.fillResult([null, result], position);
      })
      .catch((error) => {
        this.fillResult([error], position);
      });

    this._queue.push(command);

    return this;
  }

  addBatch(commands) {
    let command, commandName, args;
    for (let i = 0; i < commands.length; ++i) {
      command = commands[i];
      commandName = command[0];
      args = command.slice(1);
      this[commandName].apply(this, args);
    }

    return this;
  }
}

export default Pipeline;

// @ts-expect-error
const multi = Pipeline.prototype.multi;
// @ts-expect-error
Pipeline.prototype.multi = function () {
  this._transactions += 1;
  return multi.apply(this, arguments);
};

// @ts-expect-error
const execBuffer = Pipeline.prototype.execBuffer;
// @ts-expect-error
Pipeline.prototype.execBuffer = deprecate(function () {
  if (this._transactions > 0) {
    this._transactions -= 1;
  }
  return execBuffer.apply(this, arguments);
}, "Pipeline#execBuffer: Use Pipeline#exec instead");

// NOTE: To avoid an unhandled promise rejection, this will unconditionally always return this.promise,
// which always has the rejection handled by standard-as-callback
// adding the provided rejection callback.
//
// If a different promise instance were returned, that promise would cause its own unhandled promise rejection
// errors, even if that promise unconditionally resolved to **the resolved value of** this.promise.
Pipeline.prototype.exec = function (callback: Callback): Promise<Array<any>> {
  // Wait for the cluster to be connected, since we need nodes information before continuing
  if (this.isCluster && !this.redis.slots.length) {
    if (this.redis.status === "wait") this.redis.connect().catch(noop);

    if (callback && !this.nodeifiedPromise) {
      this.nodeifiedPromise = true;
      asCallback(this.promise, callback);
    }

    this.redis.delayUntilReady((err) => {
      if (err) {
        this.reject(err);
        return;
      }

      this.exec(callback);
    });

    return this.promise;
  }

  if (this._transactions > 0) {
    this._transactions -= 1;
    return execBuffer.apply(this, arguments);
  }
  if (!this.nodeifiedPromise) {
    this.nodeifiedPromise = true;
    asCallback(this.promise, callback);
  }
  if (!this._queue.length) {
    this.resolve([]);
  }
  let pipelineSlot: number;
  if (this.isCluster) {
    // List of the first key for each command
    const sampleKeys: string[] = [];
    for (let i = 0; i < this._queue.length; i++) {
      const keys = this._queue[i].getKeys();
      if (keys.length) {
        sampleKeys.push(keys[0]);
      }

      // For each command, check that the keys belong to the same slot
      if (keys.length && calculateSlot.generateMulti(keys) < 0) {
        this.reject(
          new Error(
            "All the keys in a pipeline command should belong to the same slot"
          )
        );

        return this.promise;
      }
    }

    if (sampleKeys.length) {
      pipelineSlot = generateMultiWithNodes(this.redis, sampleKeys);

      if (pipelineSlot < 0) {
        this.reject(
          new Error(
            "All keys in the pipeline should belong to the same slots allocation group"
          )
        );
        return this.promise;
      }
    } else {
      // Send the pipeline to a random node
      pipelineSlot = (Math.random() * 16384) | 0;
    }
  }

  const _this = this;
  let node;
  const himportIntercepted = interceptHimportPipeline({
    owner: _this.redis,
    commands: _this._queue,
    slot: pipelineSlot,
    preferredNodeKey: _this.preferKey,
    setDestination(connection) {
      node = {
        slot: pipelineSlot,
        redis: connection,
      };
    },
    resume: execPipeline,
    reject(error) {
      _this.reject(error);
    },
  });
  if (!himportIntercepted) {
    execPipeline();
  }

  return this.promise;

  function execPipeline() {
    let writePending: number = (_this.replyPending = _this._queue.length);

    if (_this.isCluster && !node) {
      node = {
        slot: pipelineSlot,
        redis: _this.redis.connectionPool.nodes.all[_this.preferKey],
      };
    }

    let data = "";
    let buffers: Buffer[];
    const stream: PipelineWriteableStream = {
      isPipeline: true,
      containsMulti: _this._queue.some((command) => command.name === "multi"),
      destination: _this.isCluster ? node : { redis: _this.redis },
      write(writable) {
        if (typeof writable !== "string") {
          if (!buffers) {
            buffers = [];
          }

          if (data) {
            buffers.push(Buffer.from(data, "utf8"));
            data = "";
          }

          buffers.push(writable);
        } else {
          if (data.length + writable.length >= constants.MAX_STRING_LENGTH) {
            if (!buffers) {
              buffers = [];
            }
            if (data) {
              buffers.push(Buffer.from(data, "utf8"));
              data = "";
            }
          }
          data += writable;
        }

        if (!--writePending) {
          if (buffers) {
            if (data) {
              buffers.push(Buffer.from(data, "utf8"));
            }
            stream.destination.redis.stream.write(Buffer.concat(buffers));
          } else {
            stream.destination.redis.stream.write(data);
          }

          // Reset writePending for resending
          writePending = _this._queue.length;
          data = "";
          buffers = undefined;
        }
      },
    };

    const resendRedirected =
      _this.isCluster && (_this.redis as Cluster).options.maxRedirections > 0;

    for (let i = 0; i < _this._queue.length; ++i) {
      const command = _this._queue[i];
      // The pipeline retries a transaction as a whole, so MULTI through EXEC
      // stays on the batch's connection. Around a transaction only read-only
      // commands are resent on their own: a write that succeeded on its own
      // would keep the pipeline from retrying the transaction. This also
      // keeps a WATCH or UNWATCH with the transaction it belongs to.
      if (
        resendRedirected &&
        !command.ignore &&
        !isTransactionCommand(command) &&
        (!stream.containsMulti || isReadOnly(command))
      ) {
        resendOnRedirection(_this.redis as Cluster, command, node);
      }
      _this.redis.sendCommand(command, stream, node);
    }
    return _this.promise;
  }
};

interface Pipeline {
  length: number;
}
