import { assert } from "chai";
import * as diagnostics_channel from "node:diagnostics_channel";
import type { Cluster } from "../../../lib";
import type { MaintenanceNotification } from "../../../lib/maintNotifications";
import type MaintenanceManager from "../../../lib/maintNotifications/MaintenanceManager";
import { EffectRunner, SLOT_MIGRATION } from "../utils/effect-runner";
import {
  FaultInjectorClient,
  SLOT_MIGRATE_EFFECTS,
} from "../utils/fault-injector";
import { MAINTENANCE_CHANNEL } from "../utils/maintenance-notifications";
import type { RedisConnectionConfig } from "../utils/test.util";
import {
  CHANNELS as KEYS,
  createClusterTestClient,
  createStandaloneTestClient,
  getFaultInjectorUrl,
  waitClientReady,
  waitForAssertion,
} from "../utils/test.util";

// Node connections are lazy and a command's timeout also covers connecting
// when it is queued before the connection is ready. A new connection to a
// remote test database can take over a second, which fails the cluster
// ready check at node-redis's 1000 ms, so the normal timeout leaves room.
const NORMAL_COMMAND_TIMEOUT = 3_000;
const RELAXED_COMMAND_TIMEOUT = 10_000;

/** An effect can add a node before the migration starts. */
const SMIGRATING_WAIT_TIMEOUT = 240_000;

interface TimeoutMeasurement {
  error: Error | null;
  duration: number;
}

const masterAddresses = (cluster: Cluster) =>
  cluster
    .nodes("master")
    .map(({ options }) => `${options.host}:${options.port}`)
    .sort();

/** Collapses per-slot owners into "<start>-<end> <owner>" ranges. */
const slotRanges = (owners: readonly (string | undefined)[]) => {
  const ranges: string[] = [];
  let start = 0;
  for (let slot = 1; slot <= 16384; slot++) {
    if (slot === 16384 || owners[slot] !== owners[start]) {
      ranges.push(`${start}-${slot - 1} ${owners[start] ?? "unassigned"}`);
      start = slot;
    }
  }
  return ranges;
};

/**
 * Each slot's master as the server reports it on a new connection. Which
 * nodes a trigger changes depends on where the server placed the shards, so
 * the server's map, not a fixed change per effect, is what the client must
 * end up with.
 */
const serverSlotOwners = async (databaseConfig: RedisConnectionConfig) => {
  const client = createStandaloneTestClient(databaseConfig, {
    retryStrategy: () => null,
  });
  client.on("error", () => {});
  try {
    await waitClientReady(client, 10_000);
    const ranges = (await client.call("CLUSTER", "SLOTS")) as [
      number,
      number,
      [string, number]
    ][];
    const owners: string[] = [];
    for (const [start, end, [host, port]] of ranges) {
      for (let slot = start; slot <= end; slot++) {
        owners[slot] = `${host}:${port}`;
      }
    }
    return owners;
  } finally {
    client.disconnect();
  }
};

/**
 * Opens a new connection to a master and resolves whether it receives
 * SMIGRATING too: the server announces an ongoing migration to connections
 * created while it runs. The diagnostics channel carries every client's
 * pushes, so this checks the new client's own maintenance state.
 */
const newConnectionReceivedSmigrating = async (
  cluster: Cluster,
  databaseConfig: RedisConnectionConfig
) => {
  const { host, port } = cluster.nodes("master")[0].options;
  const client = createStandaloneTestClient(
    { ...databaseConfig, host: host!, port: port! },
    {
      protocol: 3,
      maintNotifications: "enabled",
      retryStrategy: () => null,
    }
  );
  client.on("error", () => {});
  try {
    await waitClientReady(client, 10_000);
    const manager = (client as any).maintenanceManager as MaintenanceManager;
    await waitForAssertion(() => {
      assert.isTrue(manager.isMaintenanceActive());
    }, 1_000);
    return true;
  } catch {
    return false;
  } finally {
    client.disconnect();
  }
};

/**
 * Measures the client-side command timeout of a PING that the server never
 * sees: the masters' sockets are corked, so the command waits in the write
 * buffer, like node-redis's setImmediate stub. A command blocked on the
 * server (BLPOP) instead ends with an error when its shard fails over, and
 * some migrations move every slot.
 */
const measureCommandTimeout = async (
  cluster: Cluster
): Promise<TimeoutMeasurement> => {
  // A master that SMIGRATED added has no socket until a command reaches it.
  // PING is never redirected, so neither this warm-up nor the late reply to
  // the timed-out command can trigger a MOVED slot refresh.
  const masters = cluster.nodes("master");
  await Promise.all(masters.map((node) => node.ping()));
  const streams = masters.map((node) => node.stream);
  streams.forEach((stream) => stream.cork());
  const start = Date.now();
  try {
    await cluster.ping();
    return { error: null, duration: Date.now() - start };
  } catch (error) {
    return { error: error as Error, duration: Date.now() - start };
  } finally {
    streams.forEach((stream) => stream.uncork());
  }
};

describe("Smart Client Handoffs E2E Test for OSS Redis", function () {
  // Every test provisions a dedicated database for its (trigger, database
  // config) combination.
  this.timeout(1_800_000);

  const effectRunner = new EffectRunner(
    new FaultInjectorClient(getFaultInjectorUrl()),
    SLOT_MIGRATION,
    // Maintenance-mode triggers need free nodes, and a failed one can leave
    // a node refusing shards.
    { resetCluster: true }
  );

  for (const effect of SLOT_MIGRATE_EFFECTS) {
    effectRunner.it(
      "DataCommands",
      effect,
      async ({ databaseConfig, startEffect }) => {
        // Periodic slot refreshes are off by default and the commands sent
        // during the migration cannot be redirected, so the topology the
        // client ends up with comes from the SMIGRATED notifications alone.
        const cluster = createClusterTestClient(databaseConfig, {
          redisOptions: {
            protocol: 3,
            maintNotifications: "enabled",
            commandTimeout: NORMAL_COMMAND_TIMEOUT,
            maintRelaxedCommandTimeout: RELAXED_COMMAND_TIMEOUT,
          },
        });
        // Without a listener the cluster only logs its errors, so collect
        // them and fail on any.
        const clusterErrors: Error[] = [];
        cluster.on("error", (error) => clusterErrors.push(error));

        const diagnosticEvents: MaintenanceNotification[] = [];
        const onNotification = (message: unknown) => {
          const event = message as MaintenanceNotification;
          if (event.type === "SMIGRATING" || event.type === "SMIGRATED") {
            diagnosticEvents.push(event);
          }
        };
        const countOf = (type: MaintenanceNotification["type"]) =>
          diagnosticEvents.filter((event) => event.type === type).length;

        diagnostics_channel.subscribe(MAINTENANCE_CHANNEL, onNotification);
        try {
          await waitClientReady(cluster, 30_000);
          // ioredis connects to nodes lazily. Reach every master so each one
          // can deliver the pushes.
          for (const key of KEYS) {
            await cluster.set(key, `initial-${key}`);
          }

          const initialMasterCount = masterAddresses(cluster).length;
          let slotRefreshes = 0;
          cluster.on("refresh", () => slotRefreshes++);

          assert.strictEqual(
            diagnosticEvents.length,
            0,
            "should not have received any notifications yet"
          );

          const runningEffect = await startEffect();

          // Every master is in the migration window
          await waitForAssertion(() => {
            assert.isAtLeast(countOf("SMIGRATING"), initialMasterCount);
          }, SMIGRATING_WAIT_TIMEOUT);

          assert.isTrue(
            await newConnectionReceivedSmigrating(cluster, databaseConfig),
            "Did not receive SMIGRATING on new connection"
          );

          // Verify timeout is relaxed during the migration
          const relaxed = await measureCommandTimeout(cluster);
          assert.instanceOf(
            relaxed.error,
            Error,
            "Command Timeout error should be instanceof Error"
          );
          assert.strictEqual(
            relaxed.error!.name,
            "CommandTimeoutDuringMaintenanceError",
            "Command Timeout error should be CommandTimeoutDuringMaintenanceError"
          );
          assert.isTrue(
            relaxed.duration >= RELAXED_COMMAND_TIMEOUT * 0.8 &&
              relaxed.duration < RELAXED_COMMAND_TIMEOUT * 1.5,
            `Command should timeout within relaxed timeout range. Duration: ${
              relaxed.duration
            }ms, Expected: [${RELAXED_COMMAND_TIMEOUT * 0.8}, ${
              RELAXED_COMMAND_TIMEOUT * 1.5
            })`
          );

          await runningEffect.waitForCompletion();

          // Verify notifications were received
          await waitForAssertion(() => {
            assert.isAtLeast(
              countOf("SMIGRATING"),
              1,
              "should have received at least one SMIGRATING notification"
            );
            assert.isAtLeast(
              countOf("SMIGRATED"),
              1,
              "should have received at least one SMIGRATED notification"
            );
          }, 30_000);

          // Verify the client's topology matches the server's
          assert.strictEqual(
            slotRefreshes,
            0,
            "the slot map must come from SMIGRATED, not a slot refresh"
          );
          const serverOwners = await serverSlotOwners(databaseConfig);
          assert.deepEqual(
            slotRanges(cluster.slots.map((owners) => owners?.[0])),
            slotRanges(serverOwners),
            "slot owners should match the server's CLUSTER SLOTS"
          );
          assert.deepEqual(
            masterAddresses(cluster),
            Array.from(new Set(serverOwners)).sort(),
            "masters should match the server's CLUSTER SLOTS"
          );

          // Verify data is still accessible after migrate
          for (const key of KEYS) {
            assert.strictEqual(
              await cluster.get(key),
              `initial-${key}`,
              `Existing data should survive the migration for ${key}`
            );
            await cluster.set(key, `updated-${key}`);
            assert.strictEqual(
              await cluster.get(key),
              `updated-${key}`,
              `New writes should succeed for ${key}`
            );
          }

          // Verify timeout is un-relaxed after SMIGRATED
          const { error, duration } = await measureCommandTimeout(cluster);
          assert.instanceOf(
            error,
            Error,
            "Command Timeout error should be instanceof Error"
          );
          // Node arms timers from the cached loop time, which can trail
          // Date.now(), so a timer may fire a few milliseconds early.
          assert.isTrue(
            duration >= NORMAL_COMMAND_TIMEOUT * 0.8 &&
              duration < NORMAL_COMMAND_TIMEOUT * 1.5,
            `Command should timeout within normal timeout range. Duration: ${duration}ms, Expected: [${
              NORMAL_COMMAND_TIMEOUT * 0.8
            }, ${NORMAL_COMMAND_TIMEOUT * 1.5})`
          );
          assert.strictEqual(
            error!.message,
            "Command timed out",
            "Command Timeout error should be a normal timeout (not CommandTimeoutDuringMaintenanceError)"
          );

          assert.deepEqual(
            clusterErrors.map(({ message }) => message),
            [],
            "the cluster should not emit errors"
          );
        } finally {
          diagnostics_channel.unsubscribe(MAINTENANCE_CHANNEL, onNotification);
          cluster.disconnect();
        }
      }
    );
  }
});
