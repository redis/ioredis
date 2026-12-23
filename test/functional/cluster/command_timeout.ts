import { expect } from "chai";
import * as sinon from "sinon";
import { Cluster, ClusterOptions } from "../../../lib";
import MockServer from "../../helpers/mock_server";

describe("cluster:command timeout", () => {
  const primary = ["127.0.0.1", 30001];
  const replica = ["127.0.0.1", 30002];

  let cluster: Cluster;
  let slotTable: unknown[];
  let primaryHangs: boolean;
  let received: string[];

  beforeEach(() => {
    slotTable = [[0, 16383, primary, replica]];
    primaryHangs = false;
    received = [];
    for (const port of [30001, 30002]) {
      new MockServer(port, (argv, _socket, flags) => {
        received.push(`${argv[0]} on ${port}`);
        if (port === 30001 && primaryHangs) {
          // Like a frozen process: the connection stays open, without replies.
          flags.hang = true;
          return;
        }
        if (argv[0] === "cluster" && argv[1] === "SLOTS") {
          return slotTable;
        }
        return argv[0] === "exec" ? [`from ${port}`] : `from ${port}`;
      });
    }
  });

  afterEach(() => {
    cluster.disconnect();
  });

  async function connect(options?: ClusterOptions) {
    cluster = new Cluster([{ host: "127.0.0.1", port: 30001 }], {
      redisOptions: { commandTimeout: 100 },
      slotsRefreshTimeout: 100,
      ...options,
    });
    expect(await cluster.get("foo")).to.eql("from 30001");
  }

  async function expectFailover(get: () => Promise<unknown>) {
    primaryHangs = true;
    slotTable = [[0, 16383, replica]];
    const refreshed = new Promise((resolve) =>
      cluster.once("refresh", resolve)
    );

    const error = await get().catch((e) => e);
    expect(error.message).to.include("Command timed out");
    await refreshed;

    expect(await get()).to.eql("from 30002");
    expect(cluster.nodes()).to.have.lengthOf(1);
  }

  async function firstReply(replies: Promise<[Error | null, unknown][]>) {
    const [error, reply] = (await replies)[0];
    if (error) {
      throw error;
    }
    return reply;
  }

  it("should find the new primary after a command times out", async () => {
    await connect();
    await expectFailover(() => cluster.get("foo"));
  });

  it("should find the new primary after a pipeline times out", async () => {
    await connect();
    await expectFailover(() =>
      firstReply(cluster.pipeline().get("foo").exec())
    );
  });

  it("should find the new primary after a transaction times out", async () => {
    await connect();
    await expectFailover(() => firstReply(cluster.multi().get("foo").exec()));
  });

  it("should find the new primary when maxRedirections is 0", async () => {
    await connect({ maxRedirections: 0 });
    await expectFailover(() => cluster.get("foo"));
  });

  it("should not run a timed out command on the new primary", async () => {
    await connect({ retryDelayOnFailover: 1 });
    const removed = new Promise((resolve) => cluster.once("-node", resolve));
    await expectFailover(() => cluster.incr("foo"));

    // Closing the old connection rejects the commands that still wait on it.
    await removed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(received.filter((command) => command.startsWith("incr"))).to.eql([
      "incr on 30001",
      "incr on 30002",
    ]);
  });

  it("should refresh the slots at most once a second while commands time out", async () => {
    await connect();
    const refreshSlotsCache = sinon.spy(cluster, "refreshSlotsCache");
    const refreshed = new Promise((resolve) =>
      cluster.once("refresh", resolve)
    );
    const get = () => cluster.get("foo").catch((e) => e.message);
    primaryHangs = true;

    // The first refresh is too early: the replica has not taken over yet.
    await Promise.all([get(), get(), get()]);
    await refreshed;
    expect(await get()).to.eql("Command timed out");
    expect(refreshSlotsCache.callCount).to.eql(1);

    slotTable = [[0, 16383, replica]];
    let reply: string;
    do {
      reply = await get();
    } while (reply === "Command timed out");
    expect(reply).to.eql("from 30002");
  });
});
