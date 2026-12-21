import { randomBytes } from "node:crypto";
import type { RedisOptions } from "../redis/RedisOptions";

/** Stable across sessions. Neither the live endpoint nor SELECT belongs here. */
export class ClientIdentity {
  pool?: string;
  parentId?: string;

  constructor(options?: RedisOptions) {
    if (!options) return;
    if (options.sentinels) {
      // Defer the data pool name until Sentinel resolves the first endpoint.
      const first = options.sentinels[0];
      this.parentId = poolName(first?.host, first?.port);
    } else {
      const tcp = options.path ? undefined : options;
      this.pool = poolName(tcp?.host, tcp?.port, options.db);
    }
  }
}

// A host option may contain a misplaced URL or userinfo. Drop it as a whole.
export function telemetryHost(host?: string): string | undefined {
  return typeof host === "string" && !/[@/?#]/.test(host) ? host : undefined;
}

function endpoint(host?: string, port?: number): string {
  return `${telemetryHost(host) ?? "unknown"}:${port ?? "unknown"}`;
}

export function clusterId(nodes: RedisOptions[]): string {
  return identity(
    nodes.map(({ host, port }) => endpoint(host, port)).join(",")
  );
}

export function poolName(host?: string, port?: number, db?: number): string {
  return identity(`${endpoint(host, port)}/${db ?? "unknown"}`);
}

function identity(prefix: string): string {
  const hash = randomBytes(4).toString("hex");
  const maxPrefix = 128 - hash.length - 1;
  if (prefix.length > maxPrefix)
    prefix = prefix.slice(0, maxPrefix - 3) + "...";
  return prefix + "-" + hash;
}
