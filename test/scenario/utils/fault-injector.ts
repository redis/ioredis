import { wait } from "./test.util";
import type { CreateDatabaseConfig, RedisConnectionConfig } from "./test.util";
import { CreateDatabaseConfigType, getCreateDatabaseConfig } from "./test.util";

export type ActionType =
  | "dmc_restart"
  | "failover"
  | "reshard"
  | "sequence_of_actions"
  | "node_failure"
  | "proxy_failure"
  | "network_failure"
  | "shard_failure"
  | "execute_rlutil_command"
  | "execute_rladmin_command"
  | "migrate"
  | "bind"
  | "update_cluster_config"
  | "delete_database"
  | "create_database"
  | "topology_change_standalone"
  | "slot_migrate"
  | "reset_cluster";

export const TOPOLOGY_CHANGE_STANDALONE_EFFECTS = [
  "data_movement_no_conn_drop",
  "data_movement_conn_drop",
  "conn_drop",
  "dns_resolution_change",
] as const;

export type TopologyChangeStandaloneEffect =
  typeof TOPOLOGY_CHANGE_STANDALONE_EFFECTS[number];

/**
 * OSS cluster API slot migrations. They make the server emit the SMIGRATING
 * and SMIGRATED maintenance push notifications.
 */
export const SLOT_MIGRATE_EFFECTS = [
  "add",
  "remove",
  "remove-add",
  "slot-shuffle",
] as const;

export type SlotMigrateEffect = typeof SLOT_MIGRATE_EFFECTS[number];

type ActionParameters = {
  [key: string]: unknown;
};

type ClusterScopedParameters = ActionParameters & {
  cluster_index?: number;
};

type BdbScopedParameters = ClusterScopedParameters & {
  bdb_id: string;
};

type BaseActionRequest<
  TType extends ActionType,
  TParameters extends ActionParameters | undefined = undefined
> = TParameters extends ActionParameters
  ? {
      type: TType;
      parameters: TParameters;
    }
  : {
      type: TType;
      parameters?: undefined;
    };

export type DmcRestartActionRequest = BaseActionRequest<
  "dmc_restart",
  ClusterScopedParameters
>;

export type FailoverActionRequest = BaseActionRequest<
  "failover",
  BdbScopedParameters
>;

export type ReshardActionRequest = BaseActionRequest<
  "reshard",
  ActionParameters
>;

export type SequenceOfActionsActionRequest = BaseActionRequest<
  "sequence_of_actions",
  ActionParameters
>;

export type NodeFailureActionRequest = BaseActionRequest<
  "node_failure",
  ClusterScopedParameters & {
    node_id: number;
    method: "reboot" | "stop" | "start";
    shutdown_timeout?: number;
    startup_timeout?: number;
  }
>;

export type ProxyFailureActionRequest = BaseActionRequest<
  "proxy_failure",
  ClusterScopedParameters &
    (
      | {
          bdb_id: string;
          node_id?: never;
        }
      | {
          node_id: number;
          bdb_id?: never;
        }
    ) & {
      action?: "stop" | "start" | "restart";
    }
>;

export type NetworkFailureActionRequest = BaseActionRequest<
  "network_failure",
  BdbScopedParameters & {
    delay?: number;
  }
>;

export type ShardFailureActionRequest = BaseActionRequest<
  "shard_failure",
  BdbScopedParameters & {
    shard_id?: number;
    signal?: number;
  }
>;

export type ExecuteRlutilCommandActionRequest = BaseActionRequest<
  "execute_rlutil_command",
  ActionParameters
>;

export type ExecuteRladminCommandActionRequest = BaseActionRequest<
  "execute_rladmin_command",
  ActionParameters
>;

export type MigrateActionRequest = BaseActionRequest<
  "migrate",
  ActionParameters
>;

export type BindActionRequest = BaseActionRequest<"bind", ActionParameters>;

export type UpdateClusterConfigActionRequest = BaseActionRequest<
  "update_cluster_config",
  ActionParameters
>;

export type DeleteDatabaseActionRequest = BaseActionRequest<
  "delete_database",
  ClusterScopedParameters & {
    bdb_id?: string;
    delete_all?: boolean;
  }
>;

export type CreateDatabaseActionRequest = BaseActionRequest<
  "create_database",
  ClusterScopedParameters & {
    database_config: CreateDatabaseConfig;
  }
>;

export type TopologyChangeStandaloneActionRequest = BaseActionRequest<
  "topology_change_standalone",
  ClusterScopedParameters & {
    bdb_id: number;
    effect: TopologyChangeStandaloneEffect;
    trigger: string;
  }
>;

export type SlotMigrateActionRequest = BaseActionRequest<
  "slot_migrate",
  ClusterScopedParameters & {
    bdb_id: string;
    effect: SlotMigrateEffect;
    trigger: string;
  }
>;

export type ResetClusterActionRequest = BaseActionRequest<
  "reset_cluster",
  ClusterScopedParameters & {
    clean_all_dbs?: boolean;
    clean_maintenance_mode?: boolean;
  }
>;

export type ActionRequest =
  | DmcRestartActionRequest
  | FailoverActionRequest
  | ReshardActionRequest
  | SequenceOfActionsActionRequest
  | NodeFailureActionRequest
  | ProxyFailureActionRequest
  | NetworkFailureActionRequest
  | ShardFailureActionRequest
  | ExecuteRlutilCommandActionRequest
  | ExecuteRladminCommandActionRequest
  | MigrateActionRequest
  | BindActionRequest
  | UpdateClusterConfigActionRequest
  | DeleteDatabaseActionRequest
  | CreateDatabaseActionRequest
  | TopologyChangeStandaloneActionRequest
  | SlotMigrateActionRequest
  | ResetClusterActionRequest;

export interface EffectTriggerRequirement {
  dbconfig: CreateDatabaseConfig;
  [key: string]: unknown;
}

export interface EffectTrigger {
  name: string;
  requirements: EffectTriggerRequirement[];
}

export interface EffectTriggersResponse {
  triggers: EffectTrigger[];
}

/** One (effect, trigger, database config) combination to run. */
export interface EffectTriggerCombo<TEffect extends string> {
  effect: TEffect;
  trigger: string;
  databaseConfig: CreateDatabaseConfig;
}

export type TopologyChangeStandaloneTriggerRequirement =
  EffectTriggerRequirement;
export type TopologyChangeStandaloneTrigger = EffectTrigger;
export type TopologyChangeStandaloneTriggersResponse = EffectTriggersResponse;
export type TopologyChangeStandaloneTriggerCombo =
  EffectTriggerCombo<TopologyChangeStandaloneEffect>;

export interface ActionStatus {
  status: string;
  error: unknown;
  output: unknown;
}

interface DatabaseEndpoint {
  dns_name: string;
  port: number;
}

interface CreatedDatabaseResponse {
  bdb_id: number;
  username: string;
  password: string;
  tls: boolean;
  raw_endpoints: DatabaseEndpoint[];
}

/** One combination per (trigger, database config requirement). */
const toTriggerCombos = <TEffect extends string>(
  effect: TEffect,
  triggers: EffectTrigger[]
): EffectTriggerCombo<TEffect>[] =>
  triggers.flatMap((trigger) =>
    (trigger.requirements ?? []).map((requirement) => ({
      effect,
      trigger: trigger.name,
      databaseConfig: requirement.dbconfig,
    }))
  );

export class FaultInjectorClient {
  readonly baseUrl: string;
  readonly fetch: typeof fetch;

  constructor(baseUrl: string, fetchImpl: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, ""); // trim trailing slash
    this.fetch = fetchImpl;
  }

  /**
   * Lists all available actions.
   * @throws {Error} When the HTTP request fails or response cannot be parsed as JSON
   */
  listActions<T = unknown>(): Promise<T> {
    return this.request<T>("GET", "/action");
  }

  /**
   * Triggers a specific action.
   * @param action The action request to trigger
   * @throws {Error} When the HTTP request fails or response cannot be parsed as JSON
   */
  triggerAction<T extends { action_id: string }>(
    action: ActionRequest
  ): Promise<T> {
    return this.request<T>("POST", "/action", action);
  }

  /**
   * Gets the status of a specific action.
   * @param actionId The ID of the action to check
   * @throws {Error} When the HTTP request fails or response cannot be parsed as JSON
   */
  getActionStatus<T = ActionStatus>(actionId: string): Promise<T> {
    return this.request<T>("GET", `/action/${actionId}`);
  }

  /**
   * Waits for an action to complete. A failed status read is retried until
   * the max wait time, since reading the status again is safe.
   * @param actionId The ID of the action to wait for
   * @param options Optional timeout and max wait time
   * @throws {Error} When the action fails or does not complete within the max wait time
   */
  async waitForAction(
    actionId: string,
    {
      timeoutMs,
      maxWaitTimeMs,
    }: {
      timeoutMs?: number;
      maxWaitTimeMs?: number;
    } = {}
  ): Promise<ActionStatus> {
    const timeout = timeoutMs || 1000;
    const maxWaitTime = maxWaitTimeMs || 60000;

    const startTime = Date.now();
    let lastError: unknown;

    while (Date.now() - startTime < maxWaitTime) {
      let action: ActionStatus;
      try {
        action = await this.getActionStatus<ActionStatus>(actionId);
      } catch (error) {
        lastError = error;
        await wait(timeout);
        continue;
      }

      if (action.status === "failed") {
        throw new Error(
          `Action id: ${actionId} failed! Error: ${action.error}`
        );
      } else if (["finished", "success"].includes(action.status)) {
        return action;
      }

      await wait(timeout);
    }

    throw new Error(
      `Timeout waiting for action ${actionId}${
        lastError instanceof Error
          ? `. Last status error: ${lastError.message}`
          : ""
      }`
    );
  }

  async createDatabase(
    databaseConfig: CreateDatabaseConfig,
    clusterIndex = 0
  ): Promise<RedisConnectionConfig> {
    const { action_id } = await this.triggerAction<{ action_id: string }>({
      type: "create_database",
      parameters: {
        cluster_index: clusterIndex,
        database_config: databaseConfig,
      },
    });

    const action = await this.waitForAction(action_id, {
      maxWaitTimeMs: 120_000,
    });
    const actionOutput = action.output;

    const dbConfig =
      typeof actionOutput === "string"
        ? (JSON.parse(actionOutput) as CreatedDatabaseResponse)
        : (actionOutput as CreatedDatabaseResponse);
    const endpoint = dbConfig.raw_endpoints[0];

    if (!endpoint) {
      throw new Error("No endpoints found in database config");
    }

    return {
      host: endpoint.dns_name,
      port: endpoint.port,
      username: dbConfig.username,
      password: dbConfig.password,
      tls: dbConfig.tls,
      bdbId: dbConfig.bdb_id,
    };
  }

  createClusterTestDatabase(
    namePrefix: string
  ): Promise<RedisConnectionConfig> {
    return this.createDatabase(
      getCreateDatabaseConfig(CreateDatabaseConfigType.CLUSTER, namePrefix)
    );
  }

  createStandaloneTestDatabase(
    namePrefix: string
  ): Promise<RedisConnectionConfig> {
    return this.createDatabase(
      getCreateDatabaseConfig(CreateDatabaseConfigType.STANDALONE, namePrefix)
    );
  }

  /**
   * Migrates the database's shards to another node and then rebinds the
   * endpoint, which makes the server emit the MIGRATING, MIGRATED and MOVING
   * maintenance push notifications.
   */
  migrateAndBindAction({
    bdbId,
    clusterIndex = 0,
  }: {
    bdbId: number | string;
    clusterIndex?: number | string;
  }) {
    const bdbIdStr = String(bdbId);
    const clusterIndexStr = String(clusterIndex);

    return this.triggerAction<{ action_id: string }>({
      type: "sequence_of_actions",
      parameters: {
        bdbId: bdbIdStr,
        actions: [
          {
            type: "migrate",
            params: {
              cluster_index: clusterIndexStr,
              bdb_id: bdbIdStr,
            },
          },
          {
            type: "bind",
            params: {
              cluster_index: clusterIndexStr,
              bdb_id: bdbIdStr,
            },
          },
        ],
      },
    });
  }

  /**
   * Lists the valid triggers, and the database configuration each one
   * requires, for a standalone topology change effect.
   */
  getTopologyChangeStandaloneTriggers(
    effect: TopologyChangeStandaloneEffect,
    clusterIndex = 0
  ): Promise<TopologyChangeStandaloneTriggersResponse> {
    return this.request(
      "GET",
      `/topology-change-standalone?effect=${effect}&cluster_index=${clusterIndex}`
    );
  }

  /**
   * Flattens the discovered triggers for an effect into
   * (effect, trigger, database config) combinations, skipping the
   * "maintenance_mode" trigger.
   */
  async listTopologyChangeStandaloneTriggerCombos(
    effect: TopologyChangeStandaloneEffect,
    clusterIndex = 0
  ): Promise<TopologyChangeStandaloneTriggerCombo[]> {
    const { triggers } = await this.getTopologyChangeStandaloneTriggers(
      effect,
      clusterIndex
    );

    return toTriggerCombos(
      effect,
      (triggers ?? []).filter((trigger) => trigger.name !== "maintenance_mode")
    );
  }

  /**
   * Runs a standalone topology change effect against the database using one
   * of the triggers discovered via getTopologyChangeStandaloneTriggers().
   */
  topologyChangeStandaloneAction({
    bdbId,
    effect,
    trigger,
    clusterIndex = 0,
  }: {
    bdbId: number;
    effect: TopologyChangeStandaloneEffect;
    trigger: string;
    clusterIndex?: number;
  }) {
    return this.triggerAction<{ action_id: string }>({
      type: "topology_change_standalone",
      parameters: {
        bdb_id: bdbId,
        cluster_index: clusterIndex,
        effect,
        trigger,
      },
    });
  }

  /**
   * Lists the valid triggers, and the database configuration each one
   * requires, for an OSS cluster API slot migration effect.
   */
  getSlotMigrateTriggers(
    effect: SlotMigrateEffect
  ): Promise<EffectTriggersResponse> {
    return this.request("GET", `/slot-migrate?effect=${effect}`);
  }

  /**
   * Flattens the discovered triggers for a slot migration effect into
   * (effect, trigger, database config) combinations.
   */
  async listSlotMigrateTriggerCombos(
    effect: SlotMigrateEffect
  ): Promise<EffectTriggerCombo<SlotMigrateEffect>[]> {
    const { triggers } = await this.getSlotMigrateTriggers(effect);
    return toTriggerCombos(effect, triggers ?? []);
  }

  /**
   * Runs a slot migration effect against the database using one of the
   * triggers discovered via getSlotMigrateTriggers().
   */
  slotMigrateAction({
    bdbId,
    effect,
    trigger,
    clusterIndex = 0,
  }: {
    bdbId: number;
    effect: SlotMigrateEffect;
    trigger: string;
    clusterIndex?: number;
  }) {
    return this.triggerAction<{ action_id: string }>({
      type: "slot_migrate",
      parameters: {
        bdb_id: String(bdbId),
        cluster_index: clusterIndex,
        effect,
        trigger,
      },
    });
  }

  /**
   * Deletes every database on the cluster and takes every node out of
   * maintenance mode, so a failed action cannot leave the cluster without
   * room for the next one.
   */
  async resetCluster() {
    const { action_id } = await this.triggerAction<{ action_id: string }>({
      type: "reset_cluster",
      parameters: {
        clean_all_dbs: true,
        clean_maintenance_mode: true,
      },
    });

    return this.waitForAction(action_id, {
      maxWaitTimeMs: 240_000,
    });
  }

  async deleteDatabase(bdbId: number | string, clusterIndex = 0) {
    const { action_id } = await this.triggerAction<{ action_id: string }>({
      type: "delete_database",
      parameters: {
        cluster_index: clusterIndex,
        bdb_id: String(bdbId),
      },
    });

    return this.waitForAction(action_id, {
      maxWaitTimeMs: 120_000,
    });
  }

  async deleteDatabaseWithRetry(
    bdbId: number | string,
    {
      retryCount = 10,
      retryDelayMs = 5_000,
      clusterIndex = 0,
    }: {
      retryCount?: number;
      retryDelayMs?: number;
      clusterIndex?: number;
    } = {}
  ) {
    let lastError: unknown;

    for (let attempt = 1; attempt <= retryCount; attempt++) {
      try {
        await this.deleteDatabase(bdbId, clusterIndex);
        return;
      } catch (error) {
        lastError = error;

        if (
          !(error instanceof Error) ||
          !error.message.includes('"error_code":"db_busy"') ||
          attempt === retryCount
        ) {
          throw error;
        }

        await wait(retryDelayMs);
      }
    }

    throw lastError;
  }

  async request<T>(
    method: string,
    path: string,
    body?: object | string
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    let payload: string | undefined;

    if (body) {
      if (typeof body === "string") {
        headers["Content-Type"] = "text/plain";
        payload = body;
      } else {
        headers["Content-Type"] = "application/json";
        payload = JSON.stringify(body);
      }
    }

    const response = await this.fetch(url, { method, headers, body: payload });

    if (!response.ok) {
      try {
        const text = await response.text();
        throw new Error(`HTTP ${response.status} - ${text}`);
      } catch {
        throw new Error(`HTTP ${response.status}`);
      }
    }

    try {
      return (await response.json()) as T;
    } catch {
      throw new Error(
        `HTTP ${response.status} - Unable to parse response as JSON`
      );
    }
  }
}
