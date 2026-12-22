import AbstractConnector from "../../lib/connectors/AbstractConnector";
import type { ClientAttributes } from "../../lib/ClientRegistry";
import { expect } from "chai";
import { once } from "events";
import { loadCopy, trackSubscriptions } from "../helpers/otel";
import type { Redis, Cluster } from "../../lib";
import MockServer, { pubSubReply, pushFrame } from "../helpers/mock_server";

async function disconnect(client: Redis | Cluster) {
  const ended = once(client, "end");
  client.disconnect();
  await ended;
}

describe("OpenTelemetry client registry", () => {
  const { Redis, Cluster, OpenTelemetry, getClientRegistry, clientId } =
    loadCopy();
  let tracking: ReturnType<typeof trackSubscriptions>;
  let registry: ReturnType<typeof getClientRegistry>;
  before(() => {
    tracking = trackSubscriptions();
    OpenTelemetry.init({ metrics: { enabled: true } });
    registry = getClientRegistry();
  });
  after(() => tracking.restore());

  const clients = () => {
    const result: ClientAttributes[] = [];
    registry.forEachConnected((a) => result.push(a));
    return result;
  };

  afterEach(() => {
    expect(clients()).to.be.empty;
  });

  it("resolves lazy clients before the first connection without observing them", async () => {
    const redis = new Redis({
      host: "cache.invalid",
      db: 3,
      lazyConnect: true,
    });
    const attributes = registry.getAttributes(clientId(redis));
    expect(attributes.identity.pool).to.match(
      /^cache\.invalid:6379\/3-[a-f0-9]{8}$/
    );
    expect(attributes.db).to.equal(3);
    expect(attributes.host).to.be.undefined;
    expect(clients()).to.be.empty;
    await disconnect(redis);
    expect(registry.getAttributes(clientId(redis))).to.be.undefined;
  });

  it("excludes URLs and credentials supplied as pool hosts", async () => {
    for (const host of [
      "redis://user:M02_SECRET@cache.invalid:1234",
      "user:M02_SECRET@cache.invalid",
      "rediss://cache.invalid:1234",
    ]) {
      const redis = new Redis({ host, lazyConnect: true });
      const { identity } = registry.getAttributes(clientId(redis));
      await disconnect(redis);
      expect(redis.options.host).to.equal(host);
      expect(identity.pool).to.match(/^unknown:6379\/0-[a-f0-9]{8}$/);
    }
  });

  it("keeps the IPv6 host, port and database from a Redis URL", async () => {
    const redis = new Redis("redis://user:M02_SECRET@[2001:db8::1]:6380/2", {
      lazyConnect: true,
    });
    const { identity } = registry.getAttributes(clientId(redis));
    await disconnect(redis);
    expect(identity.pool).to.match(/^2001:db8::1:6380\/2-[a-f0-9]{8}$/);
  });

  it("replaces only unsafe seeds in an inherited Cluster parent ID", async () => {
    const nodes = [
      { host: "cache.invalid", port: 7000 },
      { host: "user:M02_SECRET@cache.invalid", port: 7001 },
    ];
    const cluster = new Cluster(nodes, { lazyConnect: true });
    const child = new Redis({ ...nodes[0], lazyConnect: true });
    registry.setClusterParent(cluster.options, nodes);
    registry.inheritParent(cluster.options, child.options);
    const { identity } = registry.getAttributes(clientId(child));
    await Promise.all([disconnect(child), disconnect(cluster)]);
    expect(identity.parentId).to.match(
      /^cache\.invalid:7000,unknown:7001-[a-f0-9]{8}$/
    );
  });

  it("defers the Sentinel pool until the data endpoint is available", async () => {
    const redis = new Redis({
      sentinels: [{ host: "seed.invalid", port: 26379 }],
      name: "master",
      lazyConnect: true,
    });
    const id = clientId(redis);
    const pool = () => registry.getAttributes(id).identity.pool;
    try {
      expect(pool()).to.be.undefined;
      redis.stream = {
        remoteAddress: "redis://user:M02_SECRET@cache.invalid",
      } as Redis["stream"];
      expect(pool()).to.be.undefined;

      redis.stream = {
        remoteAddress: "192.0.2.1",
        remotePort: 6380,
      } as Redis["stream"];
      const initial = pool();
      expect(initial).to.match(/^192\.0\.2\.1:6380\/0-[a-f0-9]{8}$/);
      expect(pool()).to.equal(initial);

      redis.stream = {
        remoteAddress: "192.0.2.2",
        remotePort: 6381,
      } as Redis["stream"];
      expect(pool()).to.equal(initial);
    } finally {
      await disconnect(redis);
    }
  });

  it("omits unsafe Sentinel and data connection addresses", async () => {
    const redis = new Redis({
      sentinels: [
        { host: "rediss://user:M02_SECRET@seed.invalid", port: 26379 },
      ],
      name: "master",
      lazyConnect: true,
    });
    redis.stream = {
      remoteAddress: "cache.invalid?password=M02_SECRET",
      remotePort: 6380,
    } as Redis["stream"];
    const { identity, host, port } = registry.getAttributes(clientId(redis));
    await disconnect(redis);
    expect(host).to.be.undefined;
    expect(port).to.equal(6380);
    expect(identity.parentId).to.match(/^unknown:26379\/unknown-[a-f0-9]{8}$/);
    expect(identity.pool).to.match(/^unknown:6380\/0-[a-f0-9]{8}$/);
  });

  for (const code of ["ENOTFOUND", "ECONNREFUSED"]) {
    it(`resolves an automatic connection during ${code} and removes it at end`, async () => {
      const error = Object.assign(new Error(code), { code });
      class FailingConnector extends AbstractConnector {
        constructor() {
          super(0);
        }
        connect(): Promise<never> {
          return Promise.reject(error);
        }
      }
      const redis = new Redis({
        Connector: FailingConnector,
        host: "cache.invalid",
        metrics: { customAttributes: { component: "cart" } },
      });
      const id = clientId(redis);
      const initial = registry.getAttributes(id);
      expect(initial.identity.pool).to.match(/^cache\.invalid:6379\/0-/);
      const ended = new Promise<void>((resolve) => redis.once("end", resolve));
      let atFailure: ClientAttributes;
      redis.once("error", () => {
        atFailure = registry.getAttributes(id);
      });
      const [failure] = await once(redis, "error");
      expect(atFailure).to.eql(initial);
      expect(failure).to.equal(error);
      expect(initial.customAttributes).to.eql({ component: "cart" });
      await ended;
      expect(registry.getAttributes(id)).to.be.undefined;
    });
  }

  it("becomes eligible only at ready", async () => {
    new MockServer(30140);
    const redis = new Redis({ port: 30140, lazyConnect: true });
    expect(redis.status).to.equal("wait");
    expect(clients()).to.be.empty;
    const ping = redis.ping();
    expect(redis.status).to.equal("connecting");
    expect(clients()).to.be.empty;
    await once(redis, "connect");
    expect(redis.status).to.equal("connect");
    const attributes = registry.getAttributes(clientId(redis));
    expect(clients()).to.be.empty;
    await ping;
    expect(redis.status).to.equal("ready");
    expect(clients()).to.eql([attributes]);
    await disconnect(redis);
  });

  it("retains identity during retries and across terminal disconnects", async () => {
    new MockServer(30140);
    const redis = new Redis({ port: 30140, lazyConnect: true });
    await redis.connect();
    const id = clientId(redis);
    const name = registry.getAttributes(id).identity.pool;
    const listeners = () =>
      redis.eventNames().map((name) => [name, redis.listenerCount(name)]);
    const initial = listeners();
    const check = (eligible: boolean) => {
      expect(registry.getAttributes(id).identity.pool).to.equal(name);
      expect(clients().map((a) => a.identity.pool)).to.eql(
        eligible ? [name] : []
      );
    };
    check(true);
    for (const cancel of [false, true]) {
      redis.disconnect(true);
      await once(redis, "reconnecting");
      check(false);
      if (cancel) {
        redis.disconnect();
        expect(redis.status).to.equal("end");
        expect(registry.getAttributes(id)).to.be.undefined;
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
    expect(clients()).to.eql([registry.getAttributes(clientId(redis))]);
    await disconnect(redis);
  });

  it("keeps distinct pools across SELECT and a custom slots command", async () => {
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
    expect(first.identity.pool).to.match(/^127\.0\.0\.1:30140\/0-[a-f0-9]{8}$/);
    expect(second.identity.pool).not.to.equal(first.identity.pool);
    redis.defineCommand("slots", { lua: "return 1" });
    duplicate.defineCommand("isCluster", { lua: "return 1" });
    expect(clients()).to.eql([first, second]);
    await redis.select(2);
    expect(clients()[0]).to.deep.include({
      host: "127.0.0.1",
      port: 30140,
      db: 2,
      customAttributes: { component: "inventory" },
    });
    expect(clients()[0].identity.pool).to.equal(first.identity.pool);
    expect(clients()[1].db).to.equal(0);
    await Promise.all([disconnect(redis), disconnect(duplicate)]);
  });

  for (const fail of [false, true]) {
    it(`retains the owner after a ${
      fail ? "failed" : "successful"
    } handoff`, async () => {
      const source = new MockServer(30140, ([cmd]) => {
        if (cmd === "get") return "source";
      });
      let duringHandshake: ClientAttributes[];
      const target = new MockServer(30141, ([cmd]) => {
        if (cmd === "hello") {
          duringHandshake = clients();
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
      expect(duringHandshake).to.eql([owner]);
      expect(clients()[0]).to.eql(
        fail ? owner : { ...owner, host: "127.0.0.1", port: 30141 }
      );
      expect(clients()[0].identity.pool).to.match(/^localhost:30140\/0-/);
      await disconnect(redis);
    });
  }

  it("recognizes a transport that connects after initialization", async () => {
    new MockServer(30140);
    const copy = loadCopy();
    const redis = new copy.Redis(30140);
    copy.OpenTelemetry.init({ metrics: { enabled: true } });
    await once(redis, "ready");
    const attributes = copy
      .getClientRegistry()
      .getAttributes(copy.clientId(redis));
    await disconnect(redis);
    expect(attributes).to.include({ port: 30140 });
  });

  it("isolates the membership of independently loaded copies", async () => {
    new MockServer(30140);
    const other = loadCopy();
    const local = new Redis(30140);
    const foreign = new other.Redis({ port: 30140, lazyConnect: true });
    other.OpenTelemetry.init({
      metrics: { enabled: true, enabledMetricGroups: ["resiliency"] },
    });
    await Promise.all([once(local, "ready"), foreign.connect()]);
    const foreignId = other.clientId(foreign);
    expect(foreignId).not.to.equal(clientId(local));
    expect(registry.getAttributes(foreignId)).to.be.undefined;
    expect(other.getClientRegistry().getAttributes(clientId(local))).to.be
      .undefined;
    expect(other.getClientRegistry().getAttributes(foreignId).port).to.equal(
      30140
    );
    await disconnect(foreign);
    expect(other.getClientRegistry().getAttributes(foreignId)).to.be.undefined;
    expect(clients()).to.have.length(1);
    await disconnect(local);
  });

  it("shares a parent across Cluster nodes, slot refreshers and subscribers", async () => {
    const host = "127.0.0.1";
    const port = 30140;
    let refresher: ClientAttributes;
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
    expect(
      registry.getAttributes(clientId(cluster))
    ).to.exist.and.not.have.property("host");
    await disconnect(cluster);
    expect(connections).to.have.length(3);
    expect(registry.getAttributes(clientId(cluster))).to.be.undefined;
    const parent = refresher.identity.parentId;
    expect(parent).to.match(/^127\.0\.0\.1:30140-[a-f0-9]{8}$/);
    expect(new Set(connections.map((a) => a.identity.pool)).size).to.equal(3);
    for (const connection of connections) {
      expect(connection.identity.pool).not.to.equal(refresher.identity.pool);
      expect(connection.identity.parentId).to.equal(parent);
    }
  });

  it("removes Sentinel discovery clients and retains the resolved connection", async () => {
    const host = "127.0.0.1";
    let discovery: ClientAttributes;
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
    expect(master.identity.pool).to.match(
      /^127\.0\.0\.1:30141\/0-[a-f0-9]{8}$/
    );
    expect(master.identity.pool).not.to.equal(discovery.identity.pool);
    const parent = discovery.identity.parentId;
    expect(parent).to.match(/^127\.0\.0\.1:30140\/unknown-[a-f0-9]{8}$/);
    expect(master.identity.parentId).to.equal(parent);
  });
});
