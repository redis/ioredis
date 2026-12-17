import { expect } from "chai";
import { once } from "events";
import { dirname, sep } from "path";
import type { Redis, Cluster } from "../../lib";
import MockServer, { pubSubReply, pushFrame } from "../helpers/mock_server";

// Load Redis and its metrics state together, without initializing the suite's copy.
function loadCopy() {
  const root = dirname(require.resolve("../../lib")) + sep;
  const saved = Object.entries(require.cache).filter(([path]) =>
    path.startsWith(root)
  );
  try {
    for (const [path] of saved) delete require.cache[path];
    const {
      Redis,
      Cluster,
      OpenTelemetry,
    }: typeof import("../../lib") = require("../../lib");
    const {
      getClientRegistry,
    }: typeof import("../../lib/opentelemetry") = require("../../lib/opentelemetry");
    OpenTelemetry.init({ metrics: { enabled: true } });
    return { Redis, Cluster, registry: getClientRegistry() };
  } finally {
    for (const path of Object.keys(require.cache)) {
      if (path.startsWith(root)) delete require.cache[path];
    }
    for (const [path, mod] of saved) require.cache[path] = mod;
  }
}

async function disconnect(client: Redis | Cluster) {
  const ended = once(client, "end");
  client.disconnect();
  await ended;
}

describe("OpenTelemetry client registry", () => {
  const { Redis, Cluster, registry } = loadCopy();
  const clients = () => Array.from(registry);

  afterEach(() => {
    expect(clients()).to.be.empty;
  });

  it("registers on transport connect and becomes eligible only at ready", async () => {
    new MockServer(30140);
    const redis = new Redis({ port: 30140, lazyConnect: true });
    expect(redis.status).to.equal("wait");
    expect(clients()).to.be.empty;
    const ping = redis.ping();
    expect(redis.status).to.equal("connecting");
    expect(clients()).to.be.empty;
    await once(redis, "connect");
    expect(redis.status).to.equal("connect");
    expect(clients()).to.have.length(1);
    const [handle] = clients();
    expect(handle.isConnected()).to.equal(false);
    await ping;
    expect(redis.status).to.equal("ready");
    expect(clients()[0]).to.equal(handle);
    expect(handle.isConnected()).to.equal(true);
    await disconnect(redis);
  });

  it("retains identity during retries and across terminal disconnects", async () => {
    new MockServer(30140);
    const redis = new Redis({ port: 30140, lazyConnect: true });
    await redis.connect();
    const [handle] = clients();
    const listeners = () =>
      redis.eventNames().map((name) => [name, redis.listenerCount(name)]);
    const initial = listeners();
    const check = (eligible: boolean) => {
      expect(clients()).to.have.length(1);
      expect(clients()[0]).to.equal(handle);
      expect(handle.isConnected()).to.equal(eligible);
    };
    check(true);
    for (const cancel of [false, true]) {
      redis.disconnect(true);
      await once(redis, "reconnecting");
      check(false);
      if (cancel) {
        redis.disconnect();
        expect(redis.status).to.equal("end");
        expect(clients()).to.be.empty;
        await redis.connect();
      } else {
        await once(redis, "ready");
      }
      check(true);
      expect(listeners()).to.eql(initial);
    }
    await disconnect(redis);
  });

  it("keeps a live MONITOR connection eligible", async () => {
    new MockServer(30140);
    const redis = new Redis({ port: 30140, monitor: true });
    await once(redis, "monitoring");
    expect(redis.status).to.equal("monitoring");
    expect(clients()[0].isConnected()).to.equal(true);
    await disconnect(redis);
  });

  it("distinguishes duplicates and follows SELECT without changing identity", async () => {
    new MockServer(30140);
    const redis = new Redis({
      host: "127.0.0.1",
      port: 30140,
      lazyConnect: true,
      metrics: { customAttributes: { component: "inventory" } },
    });
    const duplicate = redis.duplicate();
    await redis.connect();
    await duplicate.connect();
    const [first, second] = clients();
    expect(second).to.exist.and.not.equal(first);
    await redis.select(2);
    expect(first.getAttributes()).to.deep.include({
      host: "127.0.0.1",
      port: 30140,
      db: 2,
      customAttributes: { component: "inventory" },
    });
    expect(first.initial.db).to.equal(0);
    expect(second.getAttributes().db).to.equal(0);
    await Promise.all([disconnect(redis), disconnect(duplicate)]);
  });

  for (const fail of [false, true]) {
    it(`retains the owner after a ${
      fail ? "failed" : "successful"
    } handoff`, async () => {
      const source = new MockServer(30140, ([cmd]) => {
        if (cmd === "get") return "source";
      });
      let duringHandshake: boolean[];
      const target = new MockServer(30141, ([cmd]) => {
        if (cmd === "hello") {
          duringHandshake = clients().map((handle) => handle.isConnected());
          if (fail) return new Error("WRONGPASS invalid password");
        }
        if (cmd === "get") return "target";
      });
      const redis = new Redis(30140);
      await once(redis, "ready");
      const [owner] = clients();
      source.broadcast(pushFrame("MOVING", 1, 10, "127.0.0.1:30141"));
      await once(target, "connect");
      expect(await redis.get("key")).to.equal(fail ? "source" : "target");
      expect(clients()).to.have.length(1);
      expect(duringHandshake).to.eql([true, false]);
      expect(clients()[0]).to.equal(owner);
      expect(owner.isConnected()).to.equal(true);
      expect(owner.initial.port).to.equal(30140);
      expect(owner.getAttributes().port).to.equal(fail ? 30140 : 30141);
      await disconnect(redis);
    });
  }

  it("isolates the membership of independently loaded copies", async () => {
    new MockServer(30140);
    const other = loadCopy();
    const local = new Redis(30140);
    const foreign = new other.Redis(30140);
    await Promise.all([once(local, "ready"), once(foreign, "ready")]);
    expect(clients()).to.have.length(1);
    expect(Array.from(other.registry)).to.have.length(1);
    await disconnect(foreign);
    expect(Array.from(other.registry)).to.be.empty;
    expect(clients()).to.have.length(1);
    await disconnect(local);
  });

  it("shares a parent across Cluster nodes, slot refreshers and subscribers", async () => {
    const host = "127.0.0.1";
    const port = 30140;
    let refresher: ReturnType<typeof clients>[number];
    new MockServer(port, ([cmd, arg]) => {
      if (cmd === "cluster" && arg === "SLOTS") {
        [refresher] = clients();
        return [[0, 16383, [host, port]]];
      }
      if (cmd === "subscribe") return pubSubReply(2, "subscribe", arg);
      if (cmd === "ssubscribe") return pubSubReply(2, "ssubscribe", arg);
    });
    const cluster = new Cluster([{ host, port }], {
      enableReadyCheck: false,
      shardedSubscribers: true,
      redisOptions: { protocol: 2 },
    });
    await once(cluster, "ready");
    expect(cluster.nodes()[0].status).to.equal("wait");
    await cluster.ping();
    await cluster.subscribe("channel");
    await cluster.ssubscribe("channel");
    const connections = clients();
    expect(connections.every((handle) => handle.isConnected())).to.equal(true);
    await disconnect(cluster);
    expect(connections).to.have.length(3);
    expect(connections).not.to.include(refresher);
    const parent = refresher.getAttributes().parent;
    expect(parent).to.eql({ prefix: "127.0.0.1:30140" });
    for (const handle of connections) {
      expect(handle.getAttributes().parent).to.equal(parent);
    }
  });

  it("removes Sentinel discovery clients and retains the resolved connection", async () => {
    const host = "127.0.0.1";
    let discovery: ReturnType<typeof clients>[number];
    new MockServer(30140, ([cmd, arg]) => {
      if (cmd === "sentinel" && arg === "get-master-addr-by-name") {
        [discovery] = clients();
        return [host, "30141"];
      }
    });
    new MockServer(30141);
    const redis = new Redis({
      sentinels: [{ host, port: 30140 }],
      name: "master",
    });
    await once(redis, "ready");
    const connections = clients();
    await disconnect(redis);
    expect(connections).to.have.length(1);
    const [master] = connections;
    expect(master).not.to.equal(discovery);
    expect(master.initial).to.eql({ host, port: 30141, db: 0 });
    const parent = discovery.getAttributes().parent;
    expect(parent).to.eql({ prefix: "127.0.0.1:30140/unknown" });
    expect(master.getAttributes().parent).to.equal(parent);
  });
});
