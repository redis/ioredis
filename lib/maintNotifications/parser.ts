import { isIP } from "net";
import { Debug } from "../utils";
import {
  MaintenanceNotificationType,
  type MaintenanceEndpoint,
  type MaintenanceNotification,
  type SlotMove,
  type SlotRange,
} from "./types";

const debug = Debug("maintenance");

const maintenanceNotificationTypes = new Set<MaintenanceNotificationType>(
  Object.values(MaintenanceNotificationType)
);

export function parseMaintenanceNotification(
  push: unknown,
  parsedType?: string
): MaintenanceNotification | null {
  if (!Array.isArray(push) || push.length === 0) {
    return null;
  }

  const type = parsedType ?? parseString(push[0]);
  if (!type || !isMaintenanceNotificationType(type)) {
    return null;
  }

  const notification = parseKnownNotification(type, push);
  if (!notification) {
    debug('ignore malformed maintenance push "%s"', type);
  }
  return notification;
}

function parseKnownNotification(
  type: MaintenanceNotificationType,
  push: unknown[]
): MaintenanceNotification | null {
  const sequenceNumber = parseInteger(push[1]);
  if (sequenceNumber === null) {
    return null;
  }

  switch (type) {
    case MaintenanceNotificationType.MOVING: {
      if (push.length !== 3 && push.length !== 4) {
        return null;
      }
      const timeSeconds = parseInteger(push[2]);
      const endpoint =
        push.length === 3 ? null : parseMaintenanceEndpoint(push[3]);
      if (timeSeconds === null || endpoint === undefined) {
        return null;
      }
      return { type, sequenceNumber, timeSeconds, endpoint };
    }
    case MaintenanceNotificationType.MIGRATING:
    case MaintenanceNotificationType.FAILING_OVER: {
      if (push.length !== 3 && push.length !== 4) {
        return null;
      }
      const timeSeconds = parseInteger(push[2]);
      if (timeSeconds === null) {
        return null;
      }
      const shardIds = push.length === 4 ? parseShardIds(push[3]) : undefined;
      return shardIds
        ? { type, sequenceNumber, timeSeconds, shardIds }
        : { type, sequenceNumber, timeSeconds };
    }
    case MaintenanceNotificationType.MIGRATED:
    case MaintenanceNotificationType.FAILED_OVER: {
      if (push.length !== 2 && push.length !== 3) {
        return null;
      }
      const shardIds = push.length === 3 ? parseShardIds(push[2]) : undefined;
      return shardIds
        ? { type, sequenceNumber, shardIds }
        : { type, sequenceNumber };
    }
    case MaintenanceNotificationType.SMIGRATING: {
      if (push.length !== 3) {
        return null;
      }
      const slots = parseSlotRanges(push[2]);
      return slots ? { type, sequenceNumber, slots } : null;
    }
    case MaintenanceNotificationType.SMIGRATED: {
      if (push.length !== 3 || !Array.isArray(push[2])) {
        return null;
      }
      const moves: SlotMove[] = [];
      for (const value of push[2]) {
        const move = parseSlotMove(value);
        if (!move) {
          return null;
        }
        moves.push(move);
      }
      return { type, sequenceNumber, moves };
    }
  }
}

const MAX_SLOT = 16383;

/** Parses "123,456,789-1000": comma-separated slots and inclusive ranges. */
function parseSlotRanges(value: unknown): SlotRange[] | null {
  const raw = parseString(value);
  if (!raw) {
    return null;
  }

  const ranges: SlotRange[] = [];
  for (const part of raw.split(",")) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) {
      return null;
    }
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (end > MAX_SLOT || start > end) {
      return null;
    }
    ranges.push({ start, end });
  }
  return ranges;
}

/** Parses one [source, destination, slots] triplet of an SMIGRATED push. */
function parseSlotMove(value: unknown): SlotMove | null {
  if (!Array.isArray(value) || value.length !== 3) {
    return null;
  }
  const source = parseMaintenanceEndpoint(value[0]);
  const destination = parseMaintenanceEndpoint(value[1]);
  const slots = parseSlotRanges(value[2]);
  if (!source || !destination || !slots) {
    return null;
  }
  return { source, destination, slots };
}

// The server appends shard ids as a stringified JSON array (e.g. '["1","2"]').
// They are informational for standalone clients, so a value that fails to
// parse degrades to an absent list instead of discarding the notification.
function parseShardIds(value: unknown): string[] | undefined {
  const raw = parseString(value);
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.every((id) => typeof id === "string" || typeof id === "number")
    ) {
      return parsed.map(String);
    }
  } catch {
    // Not JSON; treat the notification as valid without shard ids.
  }
  return undefined;
}

function isMaintenanceNotificationType(
  value: string
): value is MaintenanceNotificationType {
  return maintenanceNotificationTypes.has(value as MaintenanceNotificationType);
}

function parseString(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Buffer.isBuffer(value)) {
    return value.toString();
  }
  return null;
}

function parseInteger(value: unknown): number | null {
  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else {
    const stringValue = parseString(value);
    if (!stringValue || !/^-?\d+$/.test(stringValue)) {
      return null;
    }
    parsed = Number(stringValue);
  }

  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return null;
  }
  return parsed;
}

function parseMaintenanceEndpoint(
  value: unknown
): MaintenanceEndpoint | null | undefined {
  if (value === null) {
    return null;
  }

  const endpoint = parseString(value);
  if (!endpoint) {
    return undefined;
  }

  if (endpoint.startsWith("[")) {
    const match = /^\[([^\]]+)\]:(\d+)$/.exec(endpoint);
    if (!match || isIP(match[1]) !== 6) {
      return undefined;
    }
    const port = parsePort(match[2]);
    return port === null ? undefined : { host: match[1], port };
  }

  const separator = endpoint.lastIndexOf(":");
  if (separator <= 0 || separator === endpoint.length - 1) {
    return undefined;
  }

  const host = endpoint.slice(0, separator);
  const port = parsePort(endpoint.slice(separator + 1));
  if (port === null || !isValidHost(host)) {
    return undefined;
  }
  return { host, port };
}

function parsePort(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function isValidHost(host: string): boolean {
  if (isIP(host) !== 0) {
    return true;
  }
  if (/^[\d.]+$/.test(host)) {
    return false;
  }
  if (host.length > 253 || host.endsWith(".")) {
    return false;
  }
  return host
    .split(".")
    .every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label)
    );
}
