import { expect } from "chai";
import { EventEmitter } from "events";
import * as sinon from "sinon";
import type ConnectionPool from "../../lib/cluster/ConnectionPool";
import type {
  MaintenanceEndpoint,
  SlotsMigratedNotification,
} from "../../lib/maintNotifications";
import { SLOTS_MIGRATED } from "../../lib/maintNotifications/MaintenanceManager";
import SlotMigrationHandler, {
  type SlotTable,
} from "../../lib/maintNotifications/SlotMigrationHandler";

const A = "10.0.0.1:6379";
const B = "10.0.0.2:6379";
const C = "10.0.0.3:6379";

const endpoint = (key: string): MaintenanceEndpoint => {
  const [host, port] = key.split(":");
  return { host, port: Number(port) };
};

/** An SMIGRATED moving the inclusive slot range [start, end]. */
const smigrated = (
  sequenceNumber: number,
  source: string,
  destination: string,
  start: number,
  end: number
): SlotsMigratedNotification => ({
  type: "SMIGRATED",
  sequenceNumber,
  moves: [
    {
      source: endpoint(source),
      destination: endpoint(destination),
      slots: [{ start, end }],
    },
  ],
});

describe("SlotMigrationHandler", () => {
  let table: SlotTable;
  let pool: EventEmitter & {
    findOrCreate: sinon.SinonStub;
    retire: sinon.SinonStub;
  };
  let node1: EventEmitter;
  let node2: EventEmitter;

  beforeEach(() => {
    // Slots 0-99 on A and 100-199 on B, as installed by CLUSTER SLOTS.
    const ownersA = [A];
    const ownersB = [B];
    table = {
      slots: [],
      _groupsIds: Object.assign(Object.create(null), { [A]: 1, [B]: 2 }),
      _groupsBySlot: Array(16384),
    };
    for (let slot = 0; slot < 200; slot++) {
      table.slots[slot] = slot < 100 ? ownersA : ownersB;
      table._groupsBySlot[slot] = slot < 100 ? 1 : 2;
    }

    pool = Object.assign(new EventEmitter(), {
      findOrCreate: sinon.stub(),
      retire: sinon.stub(),
    });
    new SlotMigrationHandler(
      table,
      pool as unknown as ConnectionPool,
      (value) => value
    ).listen();

    node1 = new EventEmitter();
    node2 = new EventEmitter();
    pool.emit("+node", node1, A);
    pool.emit("+node", node2, B);
  });

  it("points the moved slots at the destination", () => {
    node1.emit(SLOTS_MIGRATED, smigrated(1, A, C, 0, 9));

    expect(
      pool.findOrCreate.calledOnceWithExactly(endpoint(C), false)
    ).to.equal(true);
    for (const slot of [0, 9]) {
      expect(table.slots[slot]).to.eql([C]);
      expect(table._groupsBySlot[slot]).to.equal(3);
    }
    expect(table._groupsIds[C]).to.equal(3);

    expect(table.slots[10]).to.eql([A]);
    expect(table._groupsBySlot[10]).to.equal(1);
    expect(table.slots[100]).to.eql([B]);
    expect(table._groupsBySlot[100]).to.equal(2);
  });

  it("applies a migration once when every node announces it", () => {
    node1.emit(SLOTS_MIGRATED, smigrated(1, A, C, 0, 9));
    table.slots[0] = [A];

    node2.emit(SLOTS_MIGRATED, smigrated(1, A, C, 0, 9));

    expect(table.slots[0]).to.eql([A]);
    expect(pool.findOrCreate.calledOnce).to.equal(true);
  });

  it("retires a source only once it holds no slots", () => {
    node1.emit(SLOTS_MIGRATED, smigrated(1, A, C, 0, 98));
    expect(pool.retire.called).to.equal(false);

    node1.emit(SLOTS_MIGRATED, smigrated(2, A, C, 99, 99));
    expect(pool.retire.calledOnceWithExactly(A)).to.equal(true);
  });
});
