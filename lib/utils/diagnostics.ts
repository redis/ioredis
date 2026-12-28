import type {
  MaintenanceNotification,
  MaintenanceNotificationType,
} from "../maintNotifications/types";

// Client IDs correlate events within this process and must stay out of metric labels.
export interface DiagnosticEvents {
  "ioredis:connection:ready": { clientId: number; createTimeMs?: number };
  "ioredis:connection:closed": { clientId: number };
  "ioredis:connection:relaxed-timeout": {
    clientId: number;
    notification: MaintenanceNotificationType | null;
  };
  "ioredis:connection:handoff": { clientId: number };
  "ioredis:error": {
    clientId: number;
    internal: boolean;
    retryCount: number;
    db?: number;
    source?: "cluster" | "setup";
    category: "network" | "tls" | "auth" | "server" | "other";
    errorType: string;
    statusCode?: string;
  };
  "ioredis:maintenance": MaintenanceNotification & { clientId?: number };
}

export interface DiagnosticChannel<T> {
  readonly hasSubscribers: boolean;
  publish(message: T): void;
  subscribe(listener: (message: T) => void): void;
  unsubscribe(listener: (message: T) => void): void;
}

interface DiagnosticsChannelModule {
  channel<T>(name: string): DiagnosticChannel<T>;
}

const diagnosticsChannel: DiagnosticsChannelModule | undefined = (() => {
  try {
    return "getBuiltinModule" in process
      ? (process as any).getBuiltinModule("node:diagnostics_channel")
      : require("node:diagnostics_channel");
  } catch {
    return undefined;
  }
})();

const noopChannel = {
  hasSubscribers: false,
  publish() {},
  subscribe() {},
  unsubscribe() {},
};

export function createDiagnosticChannel<Name extends keyof DiagnosticEvents>(
  name: Name
): DiagnosticChannel<DiagnosticEvents[Name]> {
  return diagnosticsChannel?.channel(name) ?? noopChannel;
}

export const readyChannel = createDiagnosticChannel("ioredis:connection:ready");
export const closedChannel = createDiagnosticChannel(
  "ioredis:connection:closed"
);
export const relaxedChannel = createDiagnosticChannel(
  "ioredis:connection:relaxed-timeout"
);
export const handoffChannel = createDiagnosticChannel(
  "ioredis:connection:handoff"
);
export const errorChannel = createDiagnosticChannel("ioredis:error");
export const maintenanceChannel = createDiagnosticChannel(
  "ioredis:maintenance"
);

// Named channels are process-wide. Share only the sequence across copies of
// ioredis so a foreign event cannot resolve to a local client with the same ID.
const sequence = Symbol.for("ioredis.diagnostics.clientId");
const shared = process as NodeJS.Process & { [sequence]?: number };
const clientIds = new WeakMap<object, number>();

export function clientId(client: object): number {
  let id = clientIds.get(client);
  if (id === undefined) {
    id = shared[sequence] = (shared[sequence] ?? 0) + 1;
    clientIds.set(client, id);
  }
  return id;
}
