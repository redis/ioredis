import { strict as assert } from "node:assert";
import { once } from "node:events";
import { channel } from "node:diagnostics_channel";
import { createNoopMeter } from "@opentelemetry/api";
import { expect } from "chai";
import * as sinon from "sinon";
import type RedisClient from "../../lib";
import type {
  Cluster,
  ClusterOptions,
  MetricConfig,
  RedisOptions,
} from "../../lib";
import AbstractConnector from "../../lib/connectors/AbstractConnector";
import MockServer, {
  MockServerHandler,
  pubSubReply,
  pushFrame,
} from "../helpers/mock_server";
import { loadCopy, trackSubscriptions } from "../helpers/otel";

describe("OpenTelemetry default metrics", () => {
  const host = "127.0.0.1";
  const poolName = "db.client.connection.pool.name";
  const retryAttempts = "redis.client.operation.retry_attempts";
  const internal = "redis.client.errors.internal";
  const statusCode = "db.response.status_code";
  let clients: (RedisClient | Cluster)[];
  let copy: ReturnType<typeof loadCopy>;
  let tracking: ReturnType<typeof trackSubscriptions>;

  beforeEach(() => {
    clients = [];
    tracking = trackSubscriptions();
    copy = loadCopy();
  });

  afterEach(() => {
    for (const client of clients) {
      if (client.status !== "end") client.disconnect();
    }
    tracking.restore();
    sinon.restore();
  });

  function track<T extends RedisClient | Cluster>(client: T): T {
    clients.push(client);
    return client;
  }

  function createRedis(options: RedisOptions) {
    return track(new copy.Redis(options));
  }

  function createCluster(port: number, options: ClusterOptions = {}) {
    return track(
      new copy.Cluster([{ host, port }], {
        enableReadyCheck: false,
        ...options,
      })
    );
  }

  function enableMetrics(options: MetricConfig = {}) {
    const meter = createNoopMeter();
    const gauge = sinon.spy(meter.createObservableGauge("test"), "addCallback");
    const record = sinon.spy(meter.createHistogram("test"), "record");
    const histogram = sinon.spy(meter, "createHistogram");
    const errors = sinon.spy(meter.createCounter("test"), "add");
    copy.OpenTelemetry.init({
      metrics: {
        enabled: true,
        meterProvider: { getMeter: () => meter },
        ...options,
      },
    });

    function collect(observe = sinon.spy()) {
      gauge.firstCall.args[0]({ observe });
      return observe.args;
    }
    return { collect, record, histogram, errors };
  }

  it("counts connections by final attributes regardless of key order", async () => {
    const { collect, histogram, errors } = enableMetrics({
      bucketsConnectionCreateTime: [0.01, 1],
      customAttributes: {
        [poolName]: "shared",
        "db.namespace": "global",
        "error.type": "global",
      },
    });
    const [name, options] = histogram.firstCall.args;
    expect(name).to.equal("db.client.connection.create_time");
    expect(options.unit).to.equal("s");
    expect(options.advice.explicitBucketBoundaries).to.eql([0.01, 1]);
    new MockServer(30131, ([cmd]) => {
      if (cmd === "get") return new Error("WRONGTYPE invalid value");
    });
    const a = createRedis({
      port: 30131,
      metrics: {
        customAttributes: { "error.type": "client", shard: 1, active: true },
      },
    });
    const b = createRedis({
      port: 30131,
      metrics: {
        customAttributes: { active: true, shard: 1, "error.type": "client" },
      },
    });
    await Promise.all([once(a, "ready"), once(b, "ready")]);
    a.defineCommand("slots", { lua: "return 1" });
    const points = collect();
    expect(points.map(([value]) => value)).to.eql([2]);
    expect(points[0][1]).to.include({
      [poolName]: "shared",
      "db.namespace": "global",
      "error.type": "client",
      shard: 1,
      active: true,
    });
    await assert.rejects(a.get("key"), /WRONGTYPE/);
    sinon.assert.calledOnce(errors);
    expect(errors.firstCall.args[1]).to.include(points[0][1]);
    b.disconnect();
    await once(b, "end");
    expect(collect()).to.eql([[1, points[0][1]]]);
    a.disconnect();
    await once(a, "end");
    expect(collect()).to.be.empty;
  });

  it("distinguishes attribute types and numeric values within one pool", async () => {
    const { collect } = enableMetrics({
      customAttributes: { [poolName]: "shared" },
    });
    new MockServer(30131);
    const values = [1, "1", true, "true", Infinity, -Infinity];
    await Promise.all(
      values.map((value) => {
        const client = createRedis({
          port: 30131,
          metrics: { customAttributes: { value } },
        });
        return once(client, "ready");
      })
    );
    expect(
      collect().map(([count, labels]) => [count, labels.value])
    ).to.have.deep.members(values.map((value) => [1, value]));
  });

  it("isolates events on shared diagnostic channels in separate copies of ioredis", async () => {
    const foreign = loadCopy();
    const { collect, record, errors } = enableMetrics();
    new MockServer(30131, ([cmd]) => {
      if (cmd === "get") return new Error("WRONGTYPE invalid value");
      if (cmd === "ping") return "PONG";
    });
    const a = createRedis({ port: 30131, lazyConnect: true });
    const b = track(new foreign.Redis({ port: 30131, lazyConnect: true }));
    await a.connect();
    await b.connect();
    await assert.rejects(b.get("foo"), /WRONGTYPE/);
    b.disconnect();
    await once(b, "end");
    expect(await a.ping()).to.equal("PONG");
    const observe = sinon.spy();
    collect(observe);
    sinon.assert.calledOnceWithExactly(observe, 1, sinon.match.object);
    sinon.assert.calledOnce(record);
    sinon.assert.notCalled(errors);
    sinon.assert.calledWith(
      tracking.independent,
      sinon.match({ statusCode: "WRONGTYPE" })
    );
  });

  it("publishes direct redirects even when the counter excludes them", async () => {
    const add = enableErrors();
    new MockServer(30131, ([cmd]) => {
      if (cmd === "get") return new Error("MOVED 42 127.0.0.1:30132");
    });
    const redis = createRedis({ port: 30131 });
    await assert.rejects(redis.get("key"), /MOVED/);
    sinon.assert.notCalled(add);
    sinon.assert.calledWith(
      tracking.independent,
      sinon.match({ statusCode: "MOVED", internal: false, retryCount: 0 })
    );
  });

  it("keeps command errors on the original DB while the gauge follows SELECT and reconnect", async () => {
    const { collect, record, errors } = enableMetrics({
      customAttributes: { region: "west", service: "default" },
    });
    new MockServer(30123, ([cmd]) => {
      if (cmd === "lpush") return new Error("WRONGTYPE invalid value");
    });
    const a = createRedis({
      host,
      port: 30123,
      lazyConnect: true,
      metrics: { customAttributes: { service: "cart" } },
    });
    const b = track(a.duplicate());
    await a.connect();
    await b.connect();
    const points = collect();
    expect(points.map(([value]) => value)).to.eql([1, 1]);
    const name = points[0][1][poolName];
    expect(name).to.match(/^127\.0\.0\.1:30123\/0-[a-f0-9]{8}$/);
    expect(points[1][1][poolName]).not.to.equal(name);
    expect(points[1][1]["db.namespace"]).to.equal("0");
    expect(record.args.map(([, labels]) => labels[poolName])).to.eql(
      points.map(([, labels]) => labels[poolName])
    );
    const observe = sinon.stub();
    observe.onFirstCall().throws(new Error("observation failed"));
    collect(observe);
    sinon.assert.calledTwice(observe);
    expect(points[0][1]).to.include({
      service: "cart",
      region: "west",
      "server.address": "127.0.0.1",
      "server.port": "30123",
      "db.namespace": "0",
    });
    const result = await a.pipeline().lpush("key", "item").select(2).exec();
    expect(result[0][0].message).to.match(/^WRONGTYPE/);
    expect(result[1]).to.eql([null, "OK"]);
    sinon.assert.calledOnce(errors);
    expect(errors.firstCall.args[1]).to.include({
      [poolName]: name,
      "db.response.status_code": "WRONGTYPE",
      "db.namespace": "0",
    });
    const [changed, duplicate] = collect();
    expect(changed[1]).to.eql({ ...points[0][1], "db.namespace": "2" });
    expect(duplicate[1]).to.eql(points[1][1]);
    a.disconnect();
    await once(a, "end");
    expect(collect().map(([value]) => value)).to.eql([1]);
    await assert.rejects(a.get("key"), /closed/);
    expect(copy.getClientRegistry().getAttributes(copy.clientId(a))).to.be
      .undefined;
    sinon.assert.calledTwice(errors);
    expect(errors.lastCall.args[1]).to.include({
      [poolName]: name,
      "error.type": "ClientClosedError",
    });
    b.disconnect();
    await once(b, "end");
    expect(collect()).to.be.empty;
    await a.connect();
    expect(collect()[0][1][poolName]).to.equal(name);
    sinon.assert.calledThrice(record);
    expect(record.lastCall.args[1][poolName]).to.equal(name);
  });

  it("balances overlapping maintenance windows across a successful handoff", async () => {
    const meter = createNoopMeter();
    const gauge = sinon.spy(meter.createObservableGauge("test"), "addCallback");
    const handoff = sinon.stub();
    const adopted = new Promise<void>((resolve) =>
      handoff.callsFake(() => resolve())
    );
    const notification = sinon.spy();
    const relaxed = sinon.spy(meter.createUpDownCounter("test"), "add");
    sinon.stub(meter, "createCounter").callsFake((name) => ({
      add: name.endsWith(".handoff") ? handoff : notification,
    }));
    copy.OpenTelemetry.init({
      metrics: { enabled: true, meterProvider: { getMeter: () => meter } },
    });
    const server = new MockServer(30124);
    const target = new MockServer(30125);
    const redis = createRedis({ port: 30124, lazyConnect: true });
    await redis.connect();
    server.broadcast(
      MockServer.raw(
        ">3\r\n$9\r\nMIGRATING\r\n:1\r\n:10\r\n" +
          ">4\r\n$6\r\nMOVING\r\n:2\r\n:2\r\n$15\r\nlocalhost:30125\r\n" +
          ">2\r\n$8\r\nMIGRATED\r\n:3\r\n"
      )
    );
    await adopted;
    sinon.assert.calledOnce(handoff);
    expect(
      notification.args.map(
        ([, a]) => a["redis.client.connection.notification"]
      )
    ).to.eql(["MIGRATING", "MOVING", "MIGRATED"]);
    expect(relaxed.args.map(([value]) => value)).to.eql([1, -1]);
    expect(relaxed.secondCall.args[1]).to.eql(relaxed.firstCall.args[1]);
    expect(handoff.firstCall.args[1]["server.port"]).to.equal("30125");
    expect(handoff.firstCall.args[1][poolName]).to.equal(
      relaxed.firstCall.args[1][poolName]
    );
    const observe = sinon.spy();
    gauge.firstCall.args[0]({ observe });
    sinon.assert.calledOnceWithExactly(observe, 1, handoff.firstCall.args[1]);
    target.broadcast(pushFrame("MIGRATING", 4, 10));
    await redis.ping();
    await redis.select(2);
    redis.disconnect();
    await once(redis, "end");
    expect(relaxed.args.map(([value]) => value)).to.eql([1, -1, 1, -1]);
    expect(relaxed.lastCall.args[1]).to.eql(relaxed.thirdCall.args[1]);
    expect(relaxed.lastCall.args[1]["db.namespace"]).to.equal("0");
  });

  function enableErrors(add = sinon.spy()) {
    copy.OpenTelemetry.init({
      metrics: {
        enabled: true,
        enabledMetricGroups: ["resiliency"],
        meterProvider: { getMeter: () => ({ createCounter: () => ({ add }) }) },
      },
    });
    return add;
  }

  it("counts application CLIENT failures during handshake while ignoring best-effort setup", async () => {
    const add = enableErrors();
    const setup: string[] = [];
    new MockServer(30131, ([cmd, subcommand, , value]) => {
      if (cmd !== "client") return;
      if (subcommand === "ID" || value === "myapp")
        return new Error("NOPERM denied");
      setup.push(subcommand);
      return new Error("ERR unsupported");
    });
    const redis = createRedis({
      port: 30131,
      connectionName: "test",
      clientInfoTag: "test",
    });
    const ready = once(redis, "ready");
    await once(redis, "connect");
    await Promise.all([
      assert.rejects(redis.client("ID"), /NOPERM denied/),
      assert.rejects(
        redis.client("SETINFO", "LIB-NAME", "myapp"),
        /NOPERM denied/
      ),
    ]);
    await ready;
    expect(setup).to.include.members([
      "setname",
      "SETINFO",
      "MAINT_NOTIFICATIONS",
    ]);
    sinon.assert.calledTwice(add);
    for (const [, attributes] of add.args) {
      expect(attributes).to.include({
        "db.response.status_code": "NOPERM",
        "redis.client.errors.category": "auth",
        "redis.client.errors.internal": false,
      });
    }
  });

  it("reports WRONGTYPE once with a custom diagnosticRef command", async () => {
    const add = enableErrors();
    new MockServer(32131, ([cmd]) => {
      if (cmd === "lpush") return new Error("WRONGTYPE invalid value");
      if (cmd === "eval") return 1;
    });
    const redis = createRedis({ port: 32131 });
    await redis.set("key", "value");
    redis.defineCommand("diagnosticRef", {
      numberOfKeys: 0,
      lua: "return 1",
    });
    await assert.rejects(redis.lpush("key", "item"), /WRONGTYPE/);
    const scripted = redis as RedisClient & {
      diagnosticRef(): Promise<number>;
    };
    expect(await scripted.diagnosticRef()).to.equal(1);
    sinon.assert.calledOnce(add);
    expect(add.firstCall.args[1][statusCode]).to.equal("WRONGTYPE");
  });

  for (const synchronous of [true, false]) {
    it(`attributes a ${
      synchronous ? "synchronous" : "rejected"
    } connector failure before transport connect`, async () => {
      const add = enableErrors();
      const failure = Object.assign(new Error("refused"), {
        code: "ECONNREFUSED",
      });
      class Connector extends AbstractConnector {
        constructor() {
          super(0);
        }
        connect(): Promise<never> {
          if (synchronous) throw failure;
          return Promise.reject(failure);
        }
      }
      const redis = createRedis({
        Connector,
        lazyConnect: true,
        host: "redis://SYNTH_USER:SYNTH_PASS@cache.invalid:1234",
        db: 4,
        metrics: { customAttributes: { component: "cart" } },
      });
      redis.on("error", () => {});
      const id = copy.clientId(redis);
      const pool = copy.getClientRegistry().getAttributes(id).identity.pool;
      await assert.rejects(redis.connect(), (err) => err === failure);
      sinon.assert.calledOnce(add);
      expect(pool).to.match(/^unknown:6379\/4-[a-f0-9]{8}$/);
      expect(add.firstCall.args[1]).not.to.have.property("server.address");
      expect(add.firstCall.args[1]).to.include({
        "redis.client.errors.category": "network",
        [poolName]: pool,
        "db.namespace": "4",
        component: "cart",
      });
      const event = tracking.independent.firstCall.args[0];
      expect(event).to.eql({
        clientId: id,
        category: "network",
        internal: false,
        retryCount: 0,
        errorType: "Error",
      });
    });
  }

  it("attributes startup DNS failure to the logical Cluster", async () => {
    const add = enableErrors();
    const failure = Object.assign(new Error("DNS failure"), {
      code: "ENOTFOUND",
    });
    const cluster = track(
      new copy.Cluster([{ host: "cache.invalid" }], {
        lazyConnect: true,
        clusterRetryStrategy: null,
        redisOptions: { metrics: { customAttributes: { component: "cart" } } },
        dnsLookup: (_, callback) => callback(failure, ""),
      })
    );
    await assert.rejects(cluster.connect(), (err) => err === failure);
    sinon.assert.calledOnce(add);
    const labels = add.firstCall.args[1];
    expect(labels).to.include({
      "redis.client.errors.category": "network",
      component: "cart",
    });
    for (const field of [
      "server.address",
      "server.port",
      poolName,
      "db.namespace",
    ]) {
      expect(labels).not.to.have.property(field);
    }
    expect(copy.getClientRegistry().getAttributes(copy.clientId(cluster))).to.be
      .undefined;
  });

  function mockSingleNode(handler: MockServerHandler) {
    const port = 30130;
    new MockServer(port, handler, [[0, 16383, [host, port]]]);
    return port;
  }

  it("distinguishes Cluster parents with identical nodes using resiliency alone", async () => {
    const add = enableErrors();
    const port = mockSingleNode(([cmd]) => {
      if (cmd === "get") return new Error("WRONGTYPE invalid value");
    });
    const a = createCluster(port);
    const b = createCluster(port);
    for (const cluster of [a, a, b]) {
      await assert.rejects(cluster.get("key"), /WRONGTYPE/);
    }
    sinon.assert.calledThrice(add);
    for (const label of ["redis.client.parent.id", poolName]) {
      const [first, second, other] = add.args.map(([, attrs]) => attrs[label]);
      expect(first).to.be.a("string").and.equal(second);
      expect(other).to.be.a("string").and.not.equal(first);
    }
  });

  it("reports rejections once with or without tracing, even when the counter throws", async () => {
    const add = enableErrors(sinon.stub().throws(new Error("meter failure")));
    new MockServer(30126, ([command]) => {
      if (command === "get") return new Error("WRONGTYPE secret");
    });
    const redis = createRedis({
      port: 30126,
      lazyConnect: true,
      enableOfflineQueue: false,
    });
    const trace = channel("tracing:ioredis:command:error");
    const onError = sinon.spy();
    try {
      const ready = once(redis, "ready");
      await assert.rejects(redis.get("key"), /writeable/);
      await ready;
      await assert.rejects(redis.get("key"), /WRONGTYPE/);
      trace.subscribe(onError);
      await assert.rejects(redis.get("key"), /WRONGTYPE/);
      const result = await redis.pipeline().get("a").get("b").exec();
      expect(result.map(([e]) => e.message)).to.eql([
        "WRONGTYPE secret",
        "WRONGTYPE secret",
      ]);
      expect(add.callCount).to.equal(5);
      expect(add.firstCall.args[1]["error.type"]).to.equal(
        "ClientOfflineError"
      );
      for (const [, labels] of add.args.slice(1)) {
        expect(labels).to.include({
          "error.type": "SimpleError",
          "redis.client.errors.category": "server",
          "redis.client.errors.internal": false,
          "db.response.status_code": "WRONGTYPE",
        });
        expect(labels).not.to.have.property(retryAttempts);
        expect(JSON.stringify(labels)).not.to.include("secret");
      }
      expect(onError.called).to.equal(true);

      const closed = createRedis({
        lazyConnect: true,
        metrics: { customAttributes: { region: "west" } },
      });
      closed.disconnect();
      await assert.rejects(closed.get("key"), /closed/);
      expect(add.lastCall.args[1]).to.include({
        "error.type": "ClientClosedError",
        region: "west",
      });
    } finally {
      trace.unsubscribe(onError);
    }
  });

  it("keeps a closed client resolvable until nested error publications finish", async () => {
    const errors = channel("ioredis:error");
    let nested: Promise<unknown>;
    const listener = () => {
      errors.unsubscribe(listener);
      nested = assert.rejects(redis.get("second"), /closed/);
    };
    errors.subscribe(listener);
    const add = enableErrors();
    const redis = createRedis({ lazyConnect: true });
    const id = copy.clientId(redis);
    const pool = copy.getClientRegistry().getAttributes(id).identity.pool;
    redis.disconnect();
    await assert.rejects(redis.get("first"), /closed/);
    await nested;
    expect(add.args.map(([, attrs]) => attrs[poolName])).to.eql([pool, pool]);
    expect(copy.getClientRegistry().getAttributes(id)).to.be.undefined;
  });

  it("does not count a connection cancelled by an immediate quit", async () => {
    const add = enableErrors();
    const redis = createRedis({ lazyConnect: true });
    const ended = once(redis, "end");
    expect(await redis.quit()).to.equal("OK");
    await ended;
    sinon.assert.notCalled(add);
  });

  it("ignores a Sentinel switch but reports an unexpected close on the new master", async () => {
    const add = enableErrors();
    let port = 30138;
    const sentinel = new MockServer(30137, ([cmd, arg]) => {
      if (cmd === "sentinel" && arg === "get-master-addr-by-name") {
        return [host, String(port)];
      }
      if (cmd === "subscribe") return pubSubReply(3, "subscribe", arg);
    });
    new MockServer(port);
    const next = new MockServer(30139);
    const redis = createRedis({
      sentinels: [{ host, port: 30137 }],
      name: "master",
      failoverDetector: true,
    });
    await Promise.all([
      once(redis, "ready"),
      once(redis, "failoverSubscribed"),
    ]);
    port = 30139;
    sentinel.broadcast(
      pubSubReply(
        3,
        "message",
        "+switch-master",
        "master 127.0.0.1 30138 127.0.0.1 30139"
      )
    );
    await once(redis, "ready");
    sinon.assert.notCalled(add);
    next.getAllClients().forEach((socket) => socket.end());
    await once(redis, "close");
    sinon.assert.calledOnce(add);
    expect(add.firstCall.args[1]["error.type"]).to.equal(
      "SocketClosedUnexpectedlyError"
    );
  });

  it("counts a rejected standalone EXEC but ignores errors inside transaction results", async () => {
    const add = enableErrors();
    let multi = false;
    new MockServer(30132, ([cmd]) => {
      if (cmd === "multi") multi = true;
      if (cmd === "get") return "QUEUED";
      if (cmd === "exec") {
        return multi
          ? [new Error("WRONGTYPE invalid value")]
          : new Error("NOPERM denied");
      }
    });
    const redis = createRedis({ port: 30132 });
    await assert.rejects(redis.exec(), /NOPERM/);
    const result = await redis.multi().get("foo").exec();
    expect(result[0][0].message).to.match(/^WRONGTYPE/);
    sinon.assert.calledOnce(add);
    expect(add.firstCall.args[1]).to.include({
      "db.response.status_code": "NOPERM",
      "redis.client.errors.category": "auth",
      "redis.client.errors.internal": false,
    });
  });

  for (const topology of ["standalone", "Cluster"]) {
    it(`counts EXECABORT once for multiple queueing errors (${topology})`, async () => {
      const add = enableErrors();
      const handler: MockServerHandler = ([cmd]) => {
        if (cmd === "set") return new Error("ERR wrong number of arguments");
        if (cmd === "exec")
          return new Error(
            "EXECABORT Transaction discarded because of previous errors."
          );
      };
      const cluster = topology === "Cluster";
      if (!cluster) new MockServer(30132, handler);
      const client = cluster
        ? createCluster(mockSingleNode(handler))
        : createRedis({ port: 30132, db: 3 });
      const transaction = client.multi([
        ["set", "{key}a"],
        ["set", "{key}b"],
      ]);
      await assert.rejects(transaction.exec(), /EXECABORT/);
      sinon.assert.calledOnce(add);
      const labels = add.firstCall.args[1];
      expect(labels).to.include({
        "db.namespace": cluster ? "0" : "3",
        "db.response.status_code": "EXECABORT",
        "redis.client.errors.category": "server",
        "redis.client.errors.internal": false,
      });
      expect(labels).not.to.have.property(retryAttempts);
    });
  }

  it("reports the Cluster retry and its exhaustion without a second EXECABORT", async () => {
    const add = enableErrors();
    const port = mockSingleNode(([cmd]) => {
      if (cmd === "get") return new Error("TRYAGAIN unavailable");
      if (cmd === "exec")
        return new Error(
          "EXECABORT Transaction discarded because of previous errors."
        );
    });
    const cluster = createCluster(port, {
      maxRedirections: 1,
      retryDelayOnTryAgain: 1,
    });
    await assert.rejects(cluster.multi().get("key").exec(), /EXECABORT/);
    expect(
      add.args.map(([, a]) => [a[statusCode], a[internal], a[retryAttempts]])
    ).to.eql([
      ["TRYAGAIN", true, 1],
      ["TRYAGAIN", false, 2],
    ]);
  });

  it("counts WatchError once when a handoff invalidates a watched transaction", async () => {
    const add = enableErrors();
    const source = new MockServer(30124);
    const target = new MockServer(30125, ([cmd]) => {
      if (cmd === "get") return "target";
    });
    const redis = createRedis({ port: 30124 });
    await redis.watch("key");
    source.broadcast(pushFrame("MOVING", 1, 10, "127.0.0.1:30125"));
    await once(target, "connect");
    expect(await redis.get("key")).to.equal("target");
    add.resetHistory();
    await assert.rejects(redis.multi().set("key", "value").exec(), {
      name: "WatchError",
    });
    sinon.assert.calledOnce(add);
    const labels = add.firstCall.args[1];
    expect(labels).to.include({
      "error.type": "WatchError",
      "server.port": "30125",
      "redis.client.errors.category": "other",
      "redis.client.errors.internal": false,
    });
    expect(labels).not.to.have.property(retryAttempts);
  });

  it("reports an unavailable subscriber role without invoking custom commands", async () => {
    const add = enableErrors();
    const script = sinon.spy();
    const port = mockSingleNode(([cmd]) => {
      if (cmd === "eval" || cmd === "evalsha") script();
    });
    const cluster = createCluster(port, {
      subscriberNodeRole: "slave",
      redisOptions: { metrics: { customAttributes: { component: "cart" } } },
    });
    await once(cluster, "ready");
    for (const name of ["diagnosticRef", "rejectLocal"]) {
      cluster.defineCommand(name, { numberOfKeys: 0, lua: "return 1" });
    }
    await assert.rejects(cluster.subscribe("channel"), /No node matching/);
    sinon.assert.notCalled(script);
    sinon.assert.calledOnce(add);
    const labels = add.firstCall.args[1];
    expect(labels).to.include({ component: "cart" });
    expect(labels).not.to.have.property("server.address");
    expect(labels).not.to.have.property(poolName);
  });

  it("attributes a missing primary to the Cluster without inventing a connection", async () => {
    const add = enableErrors();
    const slots = [[0, 16383, [host, 30136], [host, 30137]]];
    const primary = new MockServer(30136, undefined, slots);
    new MockServer(30137, undefined, slots);
    const cluster = createCluster(30136, {
      retryDelayOnFailover: 0,
      redisOptions: { metrics: { customAttributes: { region: "west" } } },
    });
    await cluster.set("key", "value");
    const removed = once(cluster, "-node");
    primary.getAllClients().forEach((socket) => socket.destroy());
    await removed;
    add.resetHistory();
    // Let the background slot refresh finish before closing the mock replica.
    const refreshed = once(cluster, "refresh");
    await assert.rejects(cluster.set("key", "value"), /Connection is closed/);
    await refreshed;
    sinon.assert.calledOnce(add);
    const labels = add.firstCall.args[1];
    expect(labels).to.include({
      "error.type": "ClientClosedError",
      "redis.client.errors.internal": false,
      region: "west",
    });
    expect(labels).not.to.have.property(retryAttempts);
    expect(labels).not.to.have.property(poolName);
    expect(labels).not.to.have.property("server.address");
  });

  const retried = [true, 1];
  for (const [code, outcome, expected] of [
    ["WRONGTYPE", "zero limit", [[false, undefined]]],
    ["CLUSTERDOWN", "zero limit", [[false, undefined]]],
    ["TRYAGAIN", "retry", [retried]],
    ["CLUSTERDOWN", "retry", [retried]],
    ["CLUSTERDOWN", "surface", [[false, undefined]]],
    ["TRYAGAIN", "exhaust", [retried, [false, 2]]],
    ["TRYAGAIN", "pipeline", [retried, retried]],
    ["CLUSTERDOWN", "pipeline", [retried, retried]],
  ] as const) {
    it(`reports Cluster ${code} at the routing decision (${outcome})`, async () => {
      const add = enableErrors();
      const batchSize = outcome === "pipeline" ? 2 : 1;
      const noRetry = outcome === "surface" || outcome === "zero limit";
      let gets = 0;
      const port = mockSingleNode(([cmd]) => {
        if (cmd !== "get") return;
        if (++gets <= batchSize || outcome === "exhaust") {
          return new Error(code + " unavailable");
        }
        return "value";
      });
      const cluster = createCluster(port, {
        maxRedirections: outcome === "zero limit" ? 0 : 1,
        retryDelayOnTryAgain: 1,
        retryDelayOnClusterDown: noRetry ? 0 : 1,
      });
      if (outcome === "pipeline") {
        const result = await cluster.pipeline().get("foo").get("foo").exec();
        expect(result).to.eql([
          [null, "value"],
          [null, "value"],
        ]);
      } else if (outcome === "retry") {
        expect(await cluster.get("foo")).to.equal("value");
      } else if (outcome === "surface") {
        await assert.rejects(cluster.get("foo"), {
          message: "CLUSTERDOWN unavailable",
        });
      } else {
        await assert.rejects(
          cluster.get("foo"),
          new RegExp(`Too many Cluster redirections.*${code}`)
        );
      }
      expect(gets).to.equal(noRetry ? 1 : batchSize * 2);
      expect(add.args.map(([, a]) => [a[internal], a[retryAttempts]])).to.eql(
        expected
      );
      for (const [, labels] of add.args) {
        expect(labels).to.include({
          "db.response.status_code": code,
          "redis.client.errors.category": "server",
          "error.type": "SimpleError",
        });
      }
    });
  }

  for (const retry of [true, false]) {
    it(`counts pipeline failures with failover retry=${retry}`, async () => {
      const add = enableErrors();
      const slots = [
        [0, 12181, [host, 30134]],
        [12182, 16383, [host, 30135]],
      ];
      new MockServer(30134, undefined, slots);
      let firstBatch = true;
      new MockServer(
        30135,
        ([cmd], socket, flags) => {
          if (cmd !== "get" && cmd !== "set") return;
          if (!firstBatch) return cmd === "get" ? "value" : "OK";
          // Close after receiving both commands, before replying to either.
          flags.hang = true;
          if (cmd === "set") {
            firstBatch = false;
            socket.end();
          }
        },
        slots
      );
      const cluster = createCluster(30134, {
        retryDelayOnFailover: retry ? 1 : 0,
      });
      const result = await cluster
        .pipeline()
        .get("foo")
        .set("foo", "bar")
        .exec();
      if (retry) {
        expect(result).to.eql([
          [null, "value"],
          [null, "OK"],
        ]);
      } else {
        expect(result.map(([err]) => err.message)).to.eql([
          "Connection is closed.",
          "Connection is closed.",
        ]);
      }
      const commandFailure = [
        "ClientClosedError",
        retry,
        retry ? 1 : undefined,
      ];
      expect(
        add.args.map(([, a]) => [
          a["error.type"],
          a[internal],
          a[retryAttempts],
        ])
      ).to.eql([
        ["SocketClosedUnexpectedlyError", false, undefined],
        commandFailure,
        commandFailure,
      ]);
    });
  }

  function mockRedirect(redirect: string, targetReply: string | Error) {
    // Keep both nodes in the pool when MOVED triggers a slot refresh.
    const slots = [
      [0, 12182, [host, 30127]],
      [12183, 16383, [host, 30128]],
    ];
    new MockServer(
      30127,
      ([cmd, key]) => {
        if (cmd === "get") return key === "bar" ? "value" : new Error(redirect);
      },
      slots
    );
    new MockServer(
      30128,
      ([cmd]) => {
        if (cmd === "get") return targetReply;
      },
      slots
    );
  }

  for (const [code, outcome] of [
    ["MOVED", "terminal"],
    ["ASK", "terminal"],
    ["MOVED", "retry"],
    ["MOVED", "invalid slot"],
    ["ASK", "exhausted batch"],
  ] as const) {
    it(`counts a mixed pipeline ${code} once (${outcome})`, async () => {
      const add = enableErrors();
      const retry = outcome === "retry";
      const slot = outcome === "invalid slot" ? 16384 : 12182;
      const redirect = `${code} ${slot} ${host}:30128`;
      mockRedirect(redirect, "value");
      const cluster = createCluster(30127, {
        maxRedirections: retry || outcome === "invalid slot" ? 1 : 0,
      });
      if (outcome === "exhausted batch") {
        // A successful read allows the router to handle the whole batch.
        await cluster.pipeline().get("bar").get("foo").exec();
      } else {
        const result = await cluster
          .pipeline()
          .get("foo")
          .set("foo", "bar")
          .exec();
        if (retry) expect(result[0]).to.eql([null, "value"]);
        else expect(result[0][0].message).to.equal(redirect);
        expect(result[1]).to.eql([null, "OK"]);
      }
      sinon.assert.calledOnce(add);
      const labels = add.firstCall.args[1];
      expect(labels).to.include({
        "server.port": "30127",
        "db.namespace": "0",
        "db.response.status_code": code,
        "redis.client.errors.category": "server",
        "redis.client.errors.internal": retry,
        "error.type": "SimpleError",
      });
      expect(labels[retryAttempts]).to.equal(
        retry || outcome === "exhausted batch" ? 1 : undefined
      );
    });
  }

  for (const terminal of ["ASK", "WRONGTYPE"]) {
    it(`counts MOVED and the terminal ${terminal} at the redirection limit`, async () => {
      const add = enableErrors();
      const failure =
        terminal === "ASK"
          ? "ASK 12182 127.0.0.1:30127"
          : "WRONGTYPE invalid value";
      mockRedirect("MOVED 12182 127.0.0.1:30128", new Error(failure));
      const cluster = createCluster(30127, { maxRedirections: 1 });
      await assert.rejects(cluster.get("foo"), /Too many Cluster redirections/);
      expect(
        add.args.map(([, a]) => [a[statusCode], a[internal], a[retryAttempts]])
      ).to.eql([
        ["MOVED", true, 1],
        [terminal, false, 2],
      ]);
      expect(add.args.map(([, a]) => a["server.port"])).to.eql([
        "30127",
        "30128",
      ]);
      expect(add.secondCall.args[1]).to.include({
        "redis.client.errors.category": "server",
        "error.type": "SimpleError",
      });
      const parent = "redis.client.parent.id";
      expect(add.firstCall.args[1][parent]).to.match(
        /^127\.0\.0\.1:30127-[a-f0-9]{8}$/
      );
      expect(add.secondCall.args[1][parent]).to.equal(
        add.firstCall.args[1][parent]
      );
    });
  }

  for (const mode of ["pipeline", "auto", "standalone"]) {
    for (const [key, expected] of [
      ["string", ["NOSCRIPT"]],
      ["list", ["NOSCRIPT", "WRONGTYPE"]],
    ] as const) {
      it(`counts each failure once during script fallback on a ${key} (${mode})`, async () => {
        const add = enableErrors();
        new MockServer(30133, ([name, , , target]) => {
          if (name === "evalsha") return new Error("NOSCRIPT missing");
          if (name === "eval") {
            return target === "list"
              ? new Error("WRONGTYPE invalid value")
              : "value";
          }
        });
        const redis = createRedis({
          port: 30133,
          enableAutoPipelining: mode === "auto",
        });
        redis.defineCommand("readValue", {
          numberOfKeys: 1,
          lua: 'return redis.call("get", KEYS[1])',
        });
        if (mode === "pipeline") {
          await redis.pipeline([["readValue", "string"]]).exec();
          const result = await redis.pipeline([["readValue", key]]).exec();
          if (key === "list") {
            expect(result[0][0].message).to.match(/^WRONGTYPE/);
          } else {
            expect(result).to.eql([[null, "value"]]);
          }
        } else {
          const scripted = redis as RedisClient & {
            readValue(key: string): Promise<string>;
          };
          expect(await scripted.readValue("string")).to.equal("value");
          if (key === "list")
            await assert.rejects(scripted.readValue(key), /WRONGTYPE/);
          else expect(await scripted.readValue(key)).to.equal("value");
        }
        expect(add.args.map(([, a]) => a[statusCode])).to.eql(expected);
      });
    }
  }

  it("keeps script fallback and reconnect retries separate from cluster redirects", async () => {
    const add = enableErrors();
    let gets = 0;
    new MockServer(30129, ([name]) => {
      if (name === "eval") return "done";
      if (name === "evalsha") return new Error("NOSCRIPT missing");
      if (name === "get")
        return ++gets === 1 ? new Error("READONLY replica") : "value";
    });
    const redis = createRedis({
      port: 30129,
      reconnectOnError: (err) =>
        err.message.startsWith("READONLY") ? 2 : false,
    });
    redis.defineCommand("readValue", { numberOfKeys: 0, lua: "return 1" });
    const scripted = redis as RedisClient & { readValue(): Promise<string> };
    expect(await scripted.readValue()).to.equal("done");
    expect(await scripted.readValue()).to.equal("done");
    expect(await redis.get("key")).to.equal("value");
    expect(add.args.map(([, a]) => [a[statusCode], a[internal]])).to.eql([
      ["NOSCRIPT", false],
      ["READONLY", true],
    ]);
    for (const [, a] of add.args) expect(a).not.to.have.property(retryAttempts);
  });
});
