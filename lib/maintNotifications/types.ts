export const MaintenanceNotificationType = {
  MOVING: "MOVING",
  MIGRATING: "MIGRATING",
  MIGRATED: "MIGRATED",
  FAILING_OVER: "FAILING_OVER",
  FAILED_OVER: "FAILED_OVER",
  SMIGRATING: "SMIGRATING",
  SMIGRATED: "SMIGRATED",
} as const;

export type MaintenanceNotificationType =
  typeof MaintenanceNotificationType[keyof typeof MaintenanceNotificationType];

export interface MaintenanceEndpoint {
  host: string;
  port: number;
}

interface MaintenanceNotificationBase {
  type: MaintenanceNotificationType;
  sequenceNumber: number;
}

export interface MovingNotification extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.MOVING;
  timeSeconds: number;
  endpoint: MaintenanceEndpoint | null;
}

export interface MigratingNotification extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.MIGRATING;
  timeSeconds: number;
  shardIds?: string[];
}

export interface MigratedNotification extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.MIGRATED;
  shardIds?: string[];
}

export interface FailingOverNotification extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.FAILING_OVER;
  timeSeconds: number;
  shardIds?: string[];
}

export interface FailedOverNotification extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.FAILED_OVER;
  shardIds?: string[];
}

/** Inclusive. The parser guarantees 0 <= start <= end <= 16383. */
export interface SlotRange {
  readonly start: number;
  readonly end: number;
}

export interface SlotsMigratingNotification
  extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.SMIGRATING;
  slots: readonly SlotRange[];
}

/** Endpoints are the server-advertised addresses, before natMap. */
export interface SlotMove {
  readonly source: MaintenanceEndpoint;
  readonly destination: MaintenanceEndpoint;
  readonly slots: readonly SlotRange[];
}

export interface SlotsMigratedNotification extends MaintenanceNotificationBase {
  type: typeof MaintenanceNotificationType.SMIGRATED;
  moves: readonly SlotMove[];
}

export type MaintenanceNotification =
  | MovingNotification
  | MigratingNotification
  | MigratedNotification
  | FailingOverNotification
  | FailedOverNotification
  | SlotsMigratingNotification
  | SlotsMigratedNotification;
