import type ConnectionPool from "../cluster/ConnectionPool";
import { getNodeKey, NodeKey, RedisOptions } from "../cluster/util";
import type Redis from "../Redis";
import { Debug } from "../utils";
import { SLOTS_MIGRATED } from "./MaintenanceManager";
import type { MaintenanceEndpoint, SlotsMigratedNotification } from "./types";

const debug = Debug("cluster:slotMigration");

/**
 * Every node sends the same SMIGRATED, so handled sequence numbers are
 * remembered to apply each migration once. The oldest are forgotten beyond
 * this count.
 */
const MAX_HANDLED_SEQUENCES = 1000;

/** The slot routing state of a cluster client. */
export interface SlotTable {
  slots: NodeKey[][];
  _groupsIds: { [key: string]: number };
  _groupsBySlot: number[];
}

/**
 * Applies Redis Enterprise SMIGRATED notifications to the cluster slot
 * table, so commands for moved slots go straight to their new node instead
 * of waiting for a MOVED redirect. Not created when the cluster disables
 * maintenance notifications.
 */
export default class SlotMigrationHandler {
  private readonly handledSequences = new Set<number>();

  constructor(
    private readonly table: SlotTable,
    private readonly pool: ConnectionPool,
    private readonly natMapper: (endpoint: MaintenanceEndpoint) => RedisOptions
  ) {}

  /** Handles SMIGRATED from every node the pool connects to from now on. */
  listen(): void {
    this.pool.on("+node", (redis: Redis) => {
      redis.on(SLOTS_MIGRATED, this.handle);
    });
  }

  private handle = (notification: SlotsMigratedNotification): void => {
    if (!this.markHandled(notification.sequenceNumber)) {
      return;
    }

    const sources = new Set<NodeKey>();
    for (const move of notification.moves) {
      const source = getNodeKey(this.natMapper({ ...move.source }));
      sources.add(source);
      const destinationOptions = this.natMapper({ ...move.destination });
      const destination = getNodeKey(destinationOptions);

      this.pool.findOrCreate(destinationOptions, false);
      const owners = [destination];
      const groupId = this.groupIdFor(destination);

      let moved = 0;
      for (const { start, end } of move.slots) {
        for (let slot = start; slot <= end; slot++) {
          // A slot that no longer belongs to the source was already
          // updated by a newer map; MOVED corrects anything else.
          if (this.table.slots[slot]?.[0] !== source) {
            continue;
          }
          this.table.slots[slot] = owners;
          this.table._groupsBySlot[slot] = groupId;
          moved++;
        }
      }
      debug(
        "SMIGRATED %d: moved %d slots from %s to %s",
        notification.sequenceNumber,
        moved,
        source,
        destination
      );
    }

    // A source left without slots is leaving the cluster (e.g. node
    // replacement). It keeps forwarding for a while, so let it answer what
    // it owes before closing it.
    sources.forEach((source) => {
      if (!this.table.slots.some((owners) => owners?.includes(source))) {
        this.pool.retire(source);
      }
    });
  };

  private markHandled(sequenceNumber: number): boolean {
    if (this.handledSequences.has(sequenceNumber)) {
      return false;
    }
    this.handledSequences.add(sequenceNumber);
    if (this.handledSequences.size > MAX_HANDLED_SEQUENCES) {
      const oldest = this.handledSequences.values().next().value;
      this.handledSequences.delete(oldest);
    }
    return true;
  }

  /** Autopipelining batches commands by slot owners through these ids. */
  private groupIdFor(key: NodeKey): number {
    const ids = this.table._groupsIds;
    if (!ids[key]) {
      ids[key] = Math.max(0, ...Object.values(ids)) + 1;
    }
    return ids[key];
  }
}
