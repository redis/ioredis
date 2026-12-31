import { list } from "@ioredis/commands";
import type { DiagnosticClient } from "../ClientRegistry";
import type Command from "../Command";
import type Redis from "../Redis";
import { getClientRegistry } from "../opentelemetry";
import { classify } from "./commandErrors";
import {
  clientId,
  operationChannel,
  OperationStart,
  redirectedMember,
} from "./diagnostics";

export const operation = Symbol("operation");
export const scriptFallback = Symbol("scriptFallback");
let commands: Set<string>;

// These generated methods construct their Command synchronously. Identify
// that specific send without excluding an application's ASKING or UNWATCH.
let helper: { client: Redis; name: string } | undefined;
export function sendHelper(client: Redis, name: "asking" | "unwatch") {
  if (!operationChannel.hasSubscribers) return client[name]();
  const previous = helper;
  helper = { client, name };
  try {
    return client[name]();
  } finally {
    helper = previous;
  }
}

export function startOperation(
  client: DiagnosticClient,
  name: string,
  batchSize?: number
): OperationStart {
  if (batchSize === undefined) {
    if (helper?.client === client && helper.name === name) return;
    // Commander adds SENTINEL to the generated command list.
    commands ??= new Set([...list, "sentinel"]);
    const lower = typeof name === "string" ? name.toLowerCase() : "";
    name = commands.has(lower) ? lower.toUpperCase() : "_OTHER";
  }
  const start: OperationStart = {
    type: "start",
    clientId: clientId(client),
    name,
  };
  if (batchSize !== undefined) start.batchSize = batchSize;

  // A new call on an ended client is rejected locally after unregister.
  const registry = client.status === "end" && getClientRegistry();
  const registered = registry && registry.register(client);
  try {
    operationChannel.publish(start);
  } finally {
    if (registered && client.status === "end") registry.unregister(client);
  }
  return start;
}

export function startCommand(client: DiagnosticClient, command: Command) {
  if (
    command.pipelineIndex !== undefined ||
    command.ignore ||
    command.isSettled ||
    command[operation] !== undefined ||
    command[redirectedMember]
  )
    return;
  command[operation] = startOperation(client, command.name) ?? null;
}

export function endOperation(start: OperationStart, error?: Error) {
  if (!start) return;
  operationChannel.publish(
    error
      ? { type: "end", start, error: classify(error) }
      : { type: "end", start }
  );
}

export function finishOperation(owner: object, error?: Error) {
  const start = owner[operation];
  if (!start) return;
  owner[operation] = undefined;
  endOperation(start, error);
}
