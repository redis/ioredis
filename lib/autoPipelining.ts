import { isArguments, noop } from "./utils/lodash";
import * as calculateSlot from "./utils/calculateSlot";
import asCallback from "standard-as-callback";
import { exists, getKeyIndexes, hasFlag } from "@ioredis/commands";
import { ArgumentType } from "./Command";

export const kExec = Symbol("exec");
export const kCallbacks = Symbol("callbacks");
export const notAllowedAutoPipelineCommands = [
  "auth",
  "info",
  "script",
  "quit",
  "cluster",
  "pipeline",
  "multi",
  "subscribe",
  "psubscribe",
  "unsubscribe",
  "punsubscribe",
  "ssubscribe",
  "sunsubscribe",
  "select",
  "client",
  "hello",
  "readonly",
  "himport",
];

function executeAutoPipeline(client, slotKey: string) {
  /*
    If a pipeline is already executing, keep queueing up commands
    since ioredis won't serve two pipelines at the same time
  */
  if (client._runningAutoPipelines.has(slotKey)) {
    return;
  }
  if (!client._autoPipelines.has(slotKey)) {
    /* 
      Rare edge case. Somehow, something has deleted this running autopipeline in an immediate 
      call to executeAutoPipeline. 
     
      Maybe the callback in the pipeline.exec is sometimes called in the same tick,
      e.g. if redis is disconnected?
    */
    return;
  }

  client._runningAutoPipelines.add(slotKey);

  // Get the pipeline and immediately delete it so that new commands are queued on a new pipeline
  const pipeline = client._autoPipelines.get(slotKey);
  client._autoPipelines.delete(slotKey);

  const callbacks = pipeline[kCallbacks];
  // Stop keeping a reference to callbacks immediately after the callbacks stop being used.
  // This allows the GC to reclaim objects referenced by callbacks, especially with 16384 slots
  // in Redis.Cluster
  pipeline[kCallbacks] = null;

  // Perform the call
  pipeline.exec(function (err, results) {
    client._runningAutoPipelines.delete(slotKey);

    /*
      Invoke all callback in nextTick so the stack is cleared 
      and callbacks can throw errors without affecting other callbacks.
    */
    if (err) {
      for (let i = 0; i < callbacks.length; i++) {
        process.nextTick(callbacks[i], err);
      }
    } else {
      for (let i = 0; i < callbacks.length; i++) {
        process.nextTick(callbacks[i], ...results[i]);
      }
    }

    // If there is another pipeline on the same node, immediately execute it without waiting for nextTick
    if (client._autoPipelines.has(slotKey)) {
      executeAutoPipeline(client, slotKey);
    }
  });
}

export function shouldUseAutoPipelining(
  client,
  functionName: string,
  commandName: string
): boolean {
  return (
    functionName &&
    client.options.enableAutoPipelining &&
    !client.isPipeline &&
    !notAllowedAutoPipelineCommands.includes(commandName) &&
    !client.options.autoPipeliningIgnoredCommands.includes(commandName)
  );
}

export function getFirstValueInFlattenedArray(
  args: ArgumentType[]
): string | Buffer | number | null | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg === "string") {
      return arg;
    } else if (Array.isArray(arg) || isArguments(arg)) {
      if (arg.length === 0) {
        continue;
      }
      return arg[0];
    }
    const flattened = [arg].flat();
    if (flattened.length > 0) {
      return flattened[0];
    }
  }
  return undefined;
}

function getFirstKeyForCommand(
  client,
  functionName: string,
  commandName: string,
  args: ArgumentType[]
): string | Buffer | number | null | undefined {
  // A custom command defined without numberOfKeys takes the number of keys
  // as its first argument, so its first key comes right after it. `call()`
  // sends a regular command even if a custom command has the same name.
  if (
    (functionName === commandName || functionName === commandName + "Buffer") &&
    Object.prototype.hasOwnProperty.call(client.scriptsSet, commandName) &&
    typeof client.scriptsSet[commandName].numberOfKeys !== "number"
  ) {
    const flattenedArgs = args.flat() as (string | Buffer | number)[];
    if (Number(flattenedArgs[0]) > 0) {
      return flattenedArgs[1];
    }
  }

  if (exists(commandName, { caseInsensitive: true })) {
    const flattenedArgs = args.flat() as (string | Buffer | number)[];
    const keyIndexes = getKeyIndexes(commandName, flattenedArgs, {
      nameCaseInsensitive: true,
    });

    if (keyIndexes.length) {
      const key: unknown = flattenedArgs[keyIndexes[0]];
      // mset/msetnx accept a single object or Map, which Command expands
      // into key/value pairs, so route by its first key.
      if (key instanceof Map) {
        return key.keys().next().value;
      }
      if (typeof key === "object" && key !== null && !Buffer.isBuffer(key)) {
        return Object.keys(key)[0];
      }
      return key as string | Buffer | number;
    }
  }

  return getFirstValueInFlattenedArray(args);
}

export function executeWithAutoPipelining(
  client,
  functionName: string,
  commandName: string,
  args: ArgumentType[],
  callback
) {
  // On cluster mode let's wait for slots to be available
  if (client.isCluster && !client.slots.length) {
    if (client.status === "wait") client.connect().catch(noop);
    return asCallback(
      new Promise(function (resolve, reject) {
        client.delayUntilReady((err) => {
          if (err) {
            reject(err);
            return;
          }

          executeWithAutoPipelining(
            client,
            functionName,
            commandName,
            args,
            null
          ).then(resolve, reject);
        });
      }),
      callback
    );
  }

  // If we have slot information, we can improve routing by grouping slots served by the same subset of nodes
  let slotKey = "main";
  if (client.isCluster) {
    const prefix = client.options.keyPrefix || "";
    const key = getFirstKeyForCommand(client, functionName, commandName, args);
    // Hash Buffer keys by their bytes, as Command#getSlot does; decoding
    // them as UTF-8 can change the slot.
    const slot = Buffer.isBuffer(key)
      ? calculateSlot(Buffer.concat([Buffer.from(prefix), key]))
      : calculateSlot(`${prefix}${key}`);
    // Unassigned slots have no cache entry. Keep each in its own bucket:
    // Pipeline treats all unmapped slots as one allocation group and would
    // send them to the first key's node.
    const nodeKeys = client.slots[slot];
    slotKey = nodeKeys ? nodeKeys.join(",") : `#slot:${slot}`;
  }

  // When scaleReads is enabled, separate read and write commands into different pipelines
  // so they can be routed to replicas and masters respectively
  if (client.isCluster && client.options.scaleReads !== "master") {
    const isReadOnly = exists(commandName) && hasFlag(commandName, "readonly");
    slotKey += isReadOnly ? ":read" : ":write";
  }

  if (!client._autoPipelines.has(slotKey)) {
    const pipeline = client.pipeline();
    pipeline[kExec] = false;
    pipeline[kCallbacks] = [];
    client._autoPipelines.set(slotKey, pipeline);
  }

  const pipeline = client._autoPipelines.get(slotKey);

  /* 
    Mark the pipeline as scheduled.
    The symbol will make sure that the pipeline is only scheduled once per tick.
    New commands are appended to an already scheduled pipeline.
  */
  if (!pipeline[kExec]) {
    pipeline[kExec] = true;
    /*
      Deferring with setImmediate so we have a chance to capture multiple
      commands that can be scheduled by I/O events already in the event loop queue.
    */
    setImmediate(executeAutoPipeline, client, slotKey);
  }

  // Create the promise which will execute the command in the pipeline.
  const autoPipelinePromise = new Promise(function (resolve, reject) {
    if (functionName === "call") {
      args.unshift(commandName);
    }

    // A command can be defined or redefined after this pipeline was created.
    const isDynamicCommand =
      Object.prototype.hasOwnProperty.call(client.scriptsSet, commandName) ||
      client.addedBuiltinSet.has(commandName);
    const command = isDynamicCommand
      ? client[functionName]
      : pipeline[functionName];
    command.call(pipeline, ...args);

    // An enqueue failure must not leave a callback without a matching result.
    pipeline[kCallbacks].push(function (err: Error | null, value: any) {
      if (err) {
        reject(err);
        return;
      }

      resolve(value);
    });
  });

  return asCallback(autoPipelinePromise, callback);
}
