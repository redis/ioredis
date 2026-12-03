import { expect } from "chai";
import { Socket } from "net";
import { Cluster } from "../../../lib";
import MockServer from "../../helpers/mock_server";

const NODE1 = "127.0.0.1:30001";
const NODE2 = "127.0.0.1:30002";
// "bar" hashes to slot 5061, which node1 owns.
const BAR_SLOT = 5061;

const slotTable = [
  [0, 8191, ["127.0.0.1", 30001]],
  [8192, 16383, ["127.0.0.1", 30002]],
];

const smigrated = (
  seq: number,
  source: string,
  destination: string,
  slots: string
) =>
  MockServer.raw(
    `>3\r\n+SMIGRATED\r\n:${seq}\r\n*1\r\n*3\r\n` +
      `+${source}\r\n+${destination}\r\n+${slots}\r\n`
  );

const waitFor = async (condition: () => boolean) => {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("cluster:slot migration", () => {
  it("lets a source that lost all its slots answer in-flight commands before closing", async () => {
    const node1Commands: string[] = [];
    let holdNextGet = false;
    let onHeld: () => void = () => {};
    // Replies that must wait for the held GET, as Redis replies in order.
    let queued: Array<() => void> | null = null;
    let release: () => void = () => {};

    const node1 = new MockServer(30001, (argv, socket: Socket, flags) => {
      const command = String(argv[0]).toLowerCase();
      node1Commands.push(command);
      if (command === "cluster") {
        return slotTable;
      }
      if (command === "get" && holdNextGet) {
        holdNextGet = false;
        flags.hang = true;
        const waiting: Array<() => void> = [];
        queued = waiting;
        release = () => {
          node1.write(socket, "node1");
          queued = null;
          waiting.forEach((reply) => reply());
        };
        onHeld();
        return;
      }
      if (command === "quit") {
        flags.hang = true;
        const reply = () => {
          node1.write(socket, MockServer.REDIS_OK);
          socket.end();
        };
        queued ? queued.push(reply) : reply();
        return;
      }
      if (command === "get") {
        return "node1";
      }
    });
    new MockServer(30002, (argv) => {
      const command = String(argv[0]).toLowerCase();
      if (command === "cluster") {
        return slotTable;
      }
      if (command === "get") {
        return "node2";
      }
    });

    const cluster = new Cluster([{ host: "127.0.0.1", port: 30001 }], {
      redisOptions: { protocol: 3 },
    });
    const removed: string[] = [];
    cluster.on("-node", (redis) =>
      removed.push(`${redis.options.host}:${redis.options.port}`)
    );

    try {
      expect(await cluster.get("bar")).to.eql("node1");

      holdNextGet = true;
      const held = new Promise<void>((resolve) => (onHeld = resolve));
      const inFlight = cluster.get("bar");
      await held;

      node1.broadcast(smigrated(1, NODE1, NODE2, "0-8191"));
      await waitFor(() => cluster.slots[BAR_SLOT][0] === NODE2);

      // New commands go to the destination while the source still owes a
      // reply. QUIT is queued behind that reply, so the reply still arrives.
      expect(await cluster.get("bar")).to.eql("node2");
      await waitFor(() => node1Commands.includes("quit"));
      expect(node1Commands.slice(-2)).to.eql(["get", "quit"]);
      expect(removed).to.not.include(NODE1);

      release();
      expect(await inFlight).to.eql("node1");
      await waitFor(() => removed.includes(NODE1));
    } finally {
      cluster.disconnect();
    }
  });
});
