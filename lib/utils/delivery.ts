import type Command from "../Command";
import { getClientRegistry } from "../opentelemetry";
import type { CommandItem } from "../types";
import {
  clientId,
  type DiagnosticEvents,
  pubsubChannel,
  redirectedMember,
  streamChannel,
} from "./diagnostics";

export const sentinelControl = Symbol("sentinelControl");
const pending = Symbol("pendingDeliveries");
type Delivery =
  | DiagnosticEvents["ioredis:pubsub:message"]
  | DiagnosticEvents["ioredis:stream:delivery"];
type Captured = Delivery[] | Map<number, Delivery[]>;
type Stream = { db: number; group?: string };
type Member = { db: number; sharded: boolean; channel?: string } | Stream;

// Track wire positions for both manual and pipelined MULTI, including
// unrelated QUEUED replies. Only interested members need metadata.
export interface QueuedDeliveries {
  position: number;
  members?: Map<number, Member>;
}

function identifier(value: unknown): string | undefined {
  // Invalid UTF-8 is decoded as the replacement character, also in RESP3 map keys.
  if (Buffer.isBuffer(value)) value = value.toString();
  if (typeof value === "string" && !/[\p{Cc}\ufffd]/u.test(value)) return value;
}

export function incoming(client: object, type: string, reply: unknown) {
  if (
    client[sentinelControl] ||
    (type !== "message" && type !== "pmessage" && type !== "smessage")
  )
    return;
  pubsubChannel.publish({
    clientId: clientId(client),
    direction: "in",
    sharded: type === "smessage",
    channel: identifier(reply[type === "pmessage" ? 2 : 1]),
  });
}

function member(
  { command, select: db }: CommandItem,
  name: string
): Member | undefined {
  if (
    pubsubChannel.hasSubscribers &&
    (name === "publish" || name === "spublish")
  )
    return {
      db,
      sharded: name === "spublish",
      channel: identifier(command.args[0]),
    };
  if (
    streamChannel.hasSubscribers &&
    (name === "xread" || name === "xreadgroup")
  )
    return {
      db,
      group:
        name === "xreadgroup" &&
        identifier(command.args[0])?.toUpperCase() === "GROUP"
          ? identifier(command.args[1])
          : undefined,
    };
}

function entries(
  events: Delivery[],
  id: number,
  item: Stream,
  key: unknown,
  rows: unknown
) {
  if (!Array.isArray(rows)) return;
  const timestamps: number[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row[1] == null) continue;
    const entryId = identifier(row[0]);
    const match = entryId && /^(\d+)-\d+$/.exec(entryId);
    if (!match) continue;
    const timestamp = Number(match[1]);
    if (Number.isSafeInteger(timestamp)) timestamps.push(timestamp);
  }
  if (timestamps.length) {
    events.push({
      clientId: id,
      ...item,
      stream: identifier(key),
      timestamps,
    });
  }
}

function capture(
  id: number,
  item: Member,
  reply: unknown
): Delivery[] | undefined {
  if (reply == null || reply instanceof Error) return;
  if ("sharded" in item) {
    if (
      typeof reply === "number"
        ? Number.isSafeInteger(reply) && reply >= 0
        : typeof reply === "string" && /^\d+$/.test(reply)
    )
      return [{ clientId: id, ...item, direction: "out" }];
    return;
  }

  const events: Delivery[] = [];
  if (Array.isArray(reply)) {
    // RESP2 pairs or a flat RESP3 map.
    if (Array.isArray(reply[0])) {
      for (const pair of reply) {
        if (Array.isArray(pair)) entries(events, id, item, pair[0], pair[1]);
      }
    } else {
      for (let i = 0; i < reply.length; i += 2)
        entries(events, id, item, reply[i], reply[i + 1]);
    }
  } else if (typeof reply === "object" && !Buffer.isBuffer(reply)) {
    for (const key of Object.keys(reply))
      entries(events, id, item, key, reply[key]);
  }
  if (events.length) return events;
}

// Extract only protocol facts before a transformer can mutate even the
// original buffers. Never recover a delivery from an application result.
export function captureReply(
  client: object,
  queued: CommandItem,
  reply: unknown,
  name: string,
  transaction?: QueuedDeliveries
): Captured | undefined {
  const command = queued.command as Command;
  if (
    transaction &&
    (Buffer.isBuffer(reply) || typeof reply === "string") &&
    reply.toString() === "QUEUED"
  ) {
    const position = transaction.position++;
    const item = !command.isSettled && member(queued, name);
    if (item) (transaction.members ??= new Map()).set(position, item);
    return;
  }
  if (command.isSettled) return;
  if (name === "exec" && transaction?.members && Array.isArray(reply)) {
    const results = new Map<number, Delivery[]>();
    for (const [position, item] of transaction.members) {
      const events = capture(clientId(client), item, reply[position]);
      if (events) results.set(position, events);
    }
    if (results.size) return results;
  } else {
    const item = member(queued, name);
    if (item) return capture(clientId(client), item, reply);
  }
}

function publish(events: Captured) {
  if (events instanceof Map) return events.forEach(publish);
  for (const event of events) {
    if ("timestamps" in event) streamChannel.publish(event);
    else pubsubChannel.publish(event);
  }
}

export function retainReply(command: Command, captured: Captured) {
  if (command.pipelineIndex === undefined && !command[redirectedMember]) {
    return publish(captured);
  }

  command[pending] = captured;
  const registry = getClientRegistry();
  if (registry) {
    if (captured instanceof Map) {
      for (const events of captured.values()) registry.rememberDelivery(events);
    } else registry.rememberDelivery(captured);
  }
}

export function discardMember(exec: Command, position: number) {
  exec[pending]?.delete(position);
}

export function deliverResult(command: Command, success: boolean) {
  const captured: Captured = command[pending];
  if (!captured) return;
  command[pending] = undefined;
  if (success) publish(captured);
}
