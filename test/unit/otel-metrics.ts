import { strict as assert } from "node:assert";
import { once } from "node:events";
import { channel } from "node:diagnostics_channel";
import { createNoopMeter } from "@opentelemetry/api";
import { expect } from "chai";
import * as sinon from "sinon";
import type RedisClient from "../../lib";
import AbstractConnector from "../../lib/connectors/AbstractConnector";
import MockServer, { pubSubReply, pushFrame } from "../helpers/mock_server";
import { loadCopy, trackSubscriptions } from "../helpers/otel";

describe("OpenTelemetry default metrics", () => {
  let copy: ReturnType<typeof loadCopy>;
  let tracking: ReturnType<typeof trackSubscriptions>;

  beforeEach(() => {
    tracking = trackSubscriptions();
    copy = loadCopy();
  });

  afterEach(() => {
    tracking.restore();
    sinon.restore();
  });

  it("observes equal labels separately and honors custom attribute precedence", async () => {
    const meter = createNoopMeter();
    const gauge = sinon.spy(meter.createObservableGauge("test"), "addCallback");
    const histogram = sinon.spy(meter, "createHistogram");
    const errors = sinon.spy(meter.createCounter("test"), "add");
    copy.OpenTelemetry.init({
      metrics: {
        enabled: true,
        bucketsConnectionCreateTime: [0.01, 1],
        meterProvider: { getMeter: () => meter },
        customAttributes: {
          "db.client.connection.pool.name": "shared",
          "db.namespace": "global",
          "error.type": "global",
        },
      },
    });
    expect(histogram.firstCall.args[1].advice.explicitBucketBoundaries).to.eql([
      0.01, 1,
    ]);
    new MockServer(30131, ([cmd]) => {
      if (cmd === "get") return new Error("WRONGTYPE invalid value");
    });
    const a = new copy.Redis({
      port: 30131,
      metrics: { customAttributes: { "error.type": "client" } },
    });
    const b = a.duplicate();
    try {
      await Promise.all([once(a, "ready"), once(b, "ready")]);
      a.defineCommand("slots", { lua: "return 1" });
      const observe = sinon.spy();
      gauge.firstCall.args[0]({ observe });
      sinon.assert.calledTwice(observe);
      expect(observe.firstCall.args).to.eql(observe.lastCall.args);
      expect(observe.firstCall.args[1]).to.include({
        "db.client.connection.pool.name": "shared",
        "db.namespace": "global",
        "error.type": "client",
      });
      await assert.rejects(a.get("key"), /WRONGTYPE/);
      sinon.assert.calledOnce(errors);
      expect(errors.firstCall.args[1]).to.include(observe.firstCall.args[1]);
    } finally {
      a.disconnect();
      b.disconnect();
    }
  });

  it("isolates events on shared diagnostic channels in separate copies of ioredis", async () => {
    const foreign = loadCopy();
    const meter = createNoopMeter();
    const gauge = sinon.spy(meter.createObservableGauge("test"), "addCallback");
    const record = sinon.spy(meter.createHistogram("test"), "record");
    const errors = sinon.spy(meter.createCounter("test"), "add");
    copy.OpenTelemetry.init({
      metrics: { enabled: true, meterProvider: { getMeter: () => meter } },
    });
    new MockServer(30131, ([cmd]) => {
      if (cmd === "get") return new Error("WRONGTYPE invalid value");
      if (cmd === "ping") return "PONG";
    });
    const a = new copy.Redis({ port: 30131, lazyConnect: true });
    const b = new foreign.Redis({ port: 30131, lazyConnect: true });
    try {
      await a.connect();
      await b.connect();
      await assert.rejects(b.get("foo"), /WRONGTYPE/);
      b.disconnect();
      await once(b, "end");
      expect(await a.ping()).to.equal("PONG");
      const observe = sinon.spy();
      gauge.firstCall.args[0]({ observe });
      sinon.assert.calledOnceWithExactly(observe, 1, sinon.match.object);
      sinon.assert.calledOnce(record);
      sinon.assert.notCalled(errors);
      sinon.assert.calledWith(
        tracking.independent,
        sinon.match({ statusCode: "WRONGTYPE" })
      );
    } finally {
      a.disconnect();
      b.disconnect();
    }
  });

  it("keeps command errors on the original DB while the gauge follows SELECT and reconnect", async () => {
    const meter = createNoopMeter();
    const add = sinon.spy(meter.createObservableGauge("test"), "addCallback");
    const record = sinon.spy(meter.createHistogram("test"), "record");
    const errors = sinon.spy(meter.createCounter("test"), "add");
    copy.OpenTelemetry.init({
      metrics: {
        enabled: true,
        meterProvider: { getMeter: () => meter },
        customAttributes: { region: "west", service: "default" },
      },
    });
    const collect = () => {
      const observe = sinon.spy();
      add.firstCall.args[0]({ observe });
      return observe.args;
    };
    new MockServer(30123, ([cmd]) => {
      if (cmd === "lpush") return new Error("WRONGTYPE invalid value");
    });
    const a = new copy.Redis({
      host: "127.0.0.1",
      port: 30123,
      lazyConnect: true,
      metrics: { customAttributes: { service: "cart" } },
    });
    const b = a.duplicate();
    const pool = "db.client.connection.pool.name";
    try {
      await a.connect();
      await b.connect();
      const points = collect();
      expect(points.map(([value]) => value)).to.eql([1, 1]);
      const name = points[0][1][pool];
      expect(name).to.match(/^127\.0\.0\.1:30123\/0-[a-f0-9]{8}$/);
      expect(points[1][1][pool]).not.to.equal(name);
      expect(points[1][1]["db.namespace"]).to.equal("0");
      expect(record.args.map(([, labels]) => labels[pool])).to.eql(
        points.map(([, labels]) => labels[pool])
      );
      const observe = sinon.stub();
      observe.onFirstCall().throws(new Error("observation failed"));
      add.firstCall.args[0]({ observe });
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
        [pool]: name,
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
        [pool]: name,
        "error.type": "ClientClosedError",
      });
      b.disconnect();
      await once(b, "end");
      expect(collect()).to.be.empty;
      await a.connect();
      expect(collect()[0][1][pool]).to.equal(name);
      sinon.assert.calledThrice(record);
      expect(record.lastCall.args[1][pool]).to.equal(name);
    } finally {
      a.disconnect();
      b.disconnect();
    }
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
    const redis = new copy.Redis({ port: 30124, lazyConnect: true });
    try {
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
      const pool = "db.client.connection.pool.name";
      expect(handoff.firstCall.args[1][pool]).to.equal(
        relaxed.firstCall.args[1][pool]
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
    } finally {
      redis.disconnect();
    }
  });

  function enableErrors(add: sinon.SinonSpy) {
    copy.OpenTelemetry.init({
      metrics: {
        enabled: true,
        enabledMetricGroups: ["resiliency"],
        meterProvider: { getMeter: () => ({ createCounter: () => ({ add }) }) },
      },
    });
  }

  it("counts application CLIENT failures during handshake while ignoring best-effort setup", async () => {
    const add = sinon.spy();
    enableErrors(add);
    const setup: string[] = [];
    new MockServer(30131, ([cmd, subcommand, , value]) => {
      if (cmd !== "client") return;
      if (subcommand === "ID" || value === "myapp")
        return new Error("NOPERM denied");
      setup.push(subcommand);
      return new Error("ERR unsupported");
    });
    const redis = new copy.Redis({
      port: 30131,
      connectionName: "test",
      clientInfoTag: "test",
    });
    try {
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
    } finally {
      redis.disconnect();
    }
  });

  it("reports WRONGTYPE once with a custom diagnosticRef command", async () => {
    const add = sinon.spy();
    enableErrors(add);
    new MockServer(32131, ([cmd]) => {
      if (cmd === "lpush") return new Error("WRONGTYPE invalid value");
      if (cmd === "eval") return 1;
    });
    const redis = new copy.Redis(32131);
    try {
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
      expect(add.firstCall.args[1]["db.response.status_code"]).to.equal(
        "WRONGTYPE"
      );
    } finally {
      redis.disconnect();
    }
  });

  for (const synchronous of [true, false]) {
    it(`attributes a ${
      synchronous ? "synchronous" : "rejected"
    } connector failure before transport connect`, async () => {
      const add = sinon.spy();
      enableErrors(add);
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
      const redis = new copy.Redis({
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
        "db.client.connection.pool.name": pool,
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
      redis.disconnect();
    });
  }

  it("attributes startup DNS failure to the logical Cluster", async () => {
    const add = sinon.spy();
    enableErrors(add);
    const failure = Object.assign(new Error("DNS failure"), {
      code: "ENOTFOUND",
    });
    const cluster = new copy.Cluster([{ host: "cache.invalid" }], {
      lazyConnect: true,
      clusterRetryStrategy: null,
      redisOptions: { metrics: { customAttributes: { component: "cart" } } },
      dnsLookup: (_, callback) => callback(failure, ""),
    });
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
      "db.client.connection.pool.name",
      "db.namespace",
    ]) {
      expect(labels).not.to.have.property(field);
    }
    expect(copy.getClientRegistry().getAttributes(copy.clientId(cluster))).to.be
      .undefined;
  });

  it("distinguishes Cluster parents with identical nodes using resiliency alone", async () => {
    const add = sinon.spy();
    enableErrors(add);
    expect(copy.getClientRegistry()).to.exist;
    const host = "127.0.0.1";
    const port = 30130;
    new MockServer(
      port,
      ([cmd]) => {
        if (cmd === "get") return new Error("WRONGTYPE invalid value");
      },
      [[0, 16383, [host, port]]]
    );
    const create = () =>
      new copy.Cluster([{ host, port }], { enableReadyCheck: false });
    const a = create();
    const b = create();
    try {
      for (const cluster of [a, a, b]) {
        await assert.rejects(cluster.get("key"), /WRONGTYPE/);
      }
      for (const label of [
        "redis.client.parent.id",
        "db.client.connection.pool.name",
      ]) {
        const [first, second, other] = add.args.map(
          ([, attrs]) => attrs[label]
        );
        expect(first).to.be.a("string").and.equal(second);
        expect(other).to.be.a("string").and.not.equal(first);
      }
    } finally {
      a.disconnect();
      b.disconnect();
    }
  });

  it("reports rejections once with or without tracing, even when the counter throws", async () => {
    const add = sinon.stub().throws(new Error("meter failure"));
    enableErrors(add);
    new MockServer(30126, ([command]) => {
      if (command === "get") return new Error("WRONGTYPE secret");
    });
    const redis = new copy.Redis({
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
        expect(labels).not.to.have.property(
          "redis.client.operation.retry_attempts"
        );
        expect(JSON.stringify(labels)).not.to.include("secret");
      }
      expect(onError.called).to.equal(true);

      const closed = new copy.Redis({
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
      redis.disconnect();
    }
  });

  it("keeps a closed client resolvable until nested error publications finish", async () => {
    const errors = channel("ioredis:error");
    const add = sinon.spy();
    let nested: Promise<unknown>;
    const listener = () => {
      errors.unsubscribe(listener);
      nested = assert.rejects(redis.get("second"), /closed/);
    };
    errors.subscribe(listener);
    enableErrors(add);
    const redis = new copy.Redis({ lazyConnect: true });
    const id = copy.clientId(redis);
    const pool = copy.getClientRegistry().getAttributes(id).identity.pool;
    redis.disconnect();
    await assert.rejects(redis.get("first"), /closed/);
    await nested;
    expect(
      add.args.map(([, attrs]) => attrs["db.client.connection.pool.name"])
    ).to.eql([pool, pool]);
    expect(copy.getClientRegistry().getAttributes(id)).to.be.undefined;
  });

  it("does not count a connection cancelled by an immediate quit", async () => {
    const add = sinon.spy();
    enableErrors(add);
    const redis = new copy.Redis({ lazyConnect: true });
    const ended = once(redis, "end");
    expect(await redis.quit()).to.equal("OK");
    await ended;
    sinon.assert.notCalled(add);
  });

  it("ignores a Sentinel switch but reports an unexpected close on the new master", async () => {
    const add = sinon.spy();
    enableErrors(add);
    const host = "127.0.0.1";
    let port = 30138;
    const sentinel = new MockServer(30137, ([cmd, arg]) => {
      if (cmd === "sentinel" && arg === "get-master-addr-by-name") {
        return [host, String(port)];
      }
      if (cmd === "subscribe") return pubSubReply(3, "subscribe", arg);
    });
    new MockServer(port);
    const next = new MockServer(30139);
    const redis = new copy.Redis({
      sentinels: [{ host, port: 30137 }],
      name: "master",
      failoverDetector: true,
    });
    try {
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
    } finally {
      redis.disconnect();
    }
  });

  it("counts a rejected standalone EXEC but ignores errors inside transaction results", async () => {
    const add = sinon.spy();
    enableErrors(add);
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
    const redis = new copy.Redis(30132);
    try {
      await assert.rejects(redis.exec(), /NOPERM/);
      const result = await redis.multi().get("foo").exec();
      expect(result[0][0].message).to.match(/^WRONGTYPE/);
      sinon.assert.calledOnce(add);
      expect(add.firstCall.args[1]).to.include({
        "db.response.status_code": "NOPERM",
        "redis.client.errors.category": "auth",
        "redis.client.errors.internal": false,
      });
    } finally {
      redis.disconnect();
    }
  });

  it("reports an unavailable subscriber role without invoking custom commands", async () => {
    const add = sinon.spy();
    enableErrors(add);
    const host = "127.0.0.1";
    const port = 30130;
    const script = sinon.spy();
    new MockServer(
      port,
      ([cmd]) => {
        if (cmd === "eval" || cmd === "evalsha") script();
      },
      [[0, 16383, [host, port]]]
    );
    const cluster = new copy.Cluster([{ host, port }], {
      enableReadyCheck: false,
      subscriberNodeRole: "slave",
      redisOptions: { metrics: { customAttributes: { component: "cart" } } },
    });
    try {
      await once(cluster, "ready");
      for (const name of ["diagnosticRef", "rejectLocal"]) {
        cluster.defineCommand(name, { numberOfKeys: 0, lua: "return 1" });
      }
      await assert.rejects(cluster.subscribe("channel"), /No node matching/);
      sinon.assert.notCalled(script);
      sinon.assert.calledOnce(add);
      expect(add.firstCall.args[1]).to.include({ component: "cart" });
      expect(add.firstCall.args[1]).not.to.have.property("server.address");
      expect(add.firstCall.args[1]).not.to.have.property(
        "db.client.connection.pool.name"
      );
    } finally {
      cluster.disconnect();
    }
  });

  it("attributes a missing primary to the Cluster without inventing a connection", async () => {
    const add = sinon.spy();
    enableErrors(add);
    const host = "127.0.0.1";
    const slots = [[0, 16383, [host, 30136], [host, 30137]]];
    const primary = new MockServer(30136, undefined, slots);
    new MockServer(30137, undefined, slots);
    const cluster = new copy.Cluster([{ host, port: 30136 }], {
      enableReadyCheck: false,
      retryDelayOnFailover: 0,
      redisOptions: { metrics: { customAttributes: { region: "west" } } },
    });
    try {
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
      expect(labels).not.to.have.property(
        "redis.client.operation.retry_attempts"
      );
      expect(labels).not.to.have.property("db.client.connection.pool.name");
      expect(labels).not.to.have.property("server.address");
    } finally {
      cluster.disconnect();
    }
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
      const add = sinon.spy();
      enableErrors(add);
      const host = "127.0.0.1";
      const port = 30130;
      const batchSize = outcome === "pipeline" ? 2 : 1;
      let gets = 0;
      new MockServer(
        port,
        ([cmd]) => {
          if (cmd !== "get") return;
          if (++gets <= batchSize || outcome === "exhaust") {
            return new Error(code + " unavailable");
          }
          return "value";
        },
        [[0, 16383, [host, port]]]
      );
      const cluster = new copy.Cluster([{ host, port }], {
        enableReadyCheck: false,
        maxRedirections: outcome === "zero limit" ? 0 : 1,
        retryDelayOnTryAgain: 1,
        retryDelayOnClusterDown:
          outcome === "surface" || outcome === "zero limit" ? 0 : 1,
      });
      try {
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
        const retriedBatch = outcome !== "surface" && outcome !== "zero limit";
        expect(gets).to.equal(retriedBatch ? batchSize * 2 : 1);
        expect(
          add.args.map(([, a]) => [
            a["redis.client.errors.internal"],
            a["redis.client.operation.retry_attempts"],
          ])
        ).to.eql(expected);
        for (const [, labels] of add.args) {
          expect(labels).to.include({
            "db.response.status_code": code,
            "redis.client.errors.category": "server",
            "error.type": "SimpleError",
          });
        }
      } finally {
        cluster.disconnect();
      }
    });
  }

  for (const retry of [true, false]) {
    it(`counts pipeline failures with failover retry=${retry}`, async () => {
      const add = sinon.spy();
      enableErrors(add);
      const host = "127.0.0.1";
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
      const cluster = new copy.Cluster([{ host, port: 30134 }], {
        enableReadyCheck: false,
        retryDelayOnFailover: retry ? 1 : 0,
      });
      try {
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
            a["redis.client.errors.internal"],
            a["redis.client.operation.retry_attempts"],
          ])
        ).to.eql([
          ["SocketClosedUnexpectedlyError", false, undefined],
          commandFailure,
          commandFailure,
        ]);
      } finally {
        cluster.disconnect();
      }
    });
  }

  for (const [code, outcome] of [
    ["MOVED", "terminal"],
    ["ASK", "terminal"],
    ["MOVED", "retry"],
    ["MOVED", "invalid slot"],
    ["ASK", "exhausted batch"],
  ] as const) {
    it(`counts a mixed pipeline ${code} once (${outcome})`, async () => {
      const add = sinon.spy();
      enableErrors(add);
      const host = "127.0.0.1";
      const port = 32133;
      const retry = outcome === "retry";
      const slot = outcome === "invalid slot" ? 16384 : 12182;
      const redirect = `${code} ${slot} ${host}:32134`;
      const slots = [
        [0, 12182, [host, port]],
        [12183, 16383, [host, 32134]],
      ];
      new MockServer(
        port,
        ([cmd, key]) => {
          if (cmd === "get" && key === "bar") return "value";
          if (cmd === "get") return new Error(redirect);
        },
        slots
      );
      new MockServer(
        32134,
        ([cmd]) => {
          if (cmd === "get") return "value";
        },
        slots
      );
      const cluster = new copy.Cluster([{ host, port }], {
        enableReadyCheck: false,
        maxRedirections: retry || outcome === "invalid slot" ? 1 : 0,
      });
      try {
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
          "server.port": String(port),
          "db.namespace": "0",
          "db.response.status_code": code,
          "redis.client.errors.category": "server",
          "redis.client.errors.internal": retry,
          "error.type": "SimpleError",
        });
        expect(labels["redis.client.operation.retry_attempts"]).to.equal(
          retry || outcome === "exhausted batch" ? 1 : undefined
        );
      } finally {
        cluster.disconnect();
      }
    });
  }

  for (const terminal of ["ASK", "WRONGTYPE"]) {
    it(`counts MOVED and the terminal ${terminal} at the redirection limit`, async () => {
      const add = sinon.spy();
      enableErrors(add);
      const host = "127.0.0.1";
      const port = 30127;
      // Keep both nodes in the pool when MOVED triggers a slot refresh.
      const slots = [
        [0, 12182, [host, port]],
        [12183, 16383, [host, 30128]],
      ];
      new MockServer(
        port,
        ([cmd]) => {
          if (cmd === "get") return new Error("MOVED 12182 127.0.0.1:30128");
        },
        slots
      );
      new MockServer(
        30128,
        ([cmd]) => {
          if (cmd === "get") {
            return new Error(
              terminal === "ASK"
                ? "ASK 12182 127.0.0.1:30127"
                : "WRONGTYPE invalid value"
            );
          }
        },
        slots
      );
      const cluster = new copy.Cluster([{ host, port }], {
        maxRedirections: 1,
        enableReadyCheck: false,
      });
      try {
        await assert.rejects(
          cluster.get("foo"),
          /Too many Cluster redirections/
        );
        expect(
          add.args.map(([, a]) => [
            a["db.response.status_code"],
            a["redis.client.errors.internal"],
            a["redis.client.operation.retry_attempts"],
          ])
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
      } finally {
        cluster.disconnect();
      }
    });
  }

  for (const mode of ["pipeline", "auto", "standalone"]) {
    for (const [key, expected] of [
      ["string", ["NOSCRIPT"]],
      ["list", ["NOSCRIPT", "WRONGTYPE"]],
    ] as const) {
      it(`counts each failure once during script fallback on a ${key} (${mode})`, async () => {
        const add = sinon.spy();
        enableErrors(add);
        new MockServer(30133, ([name, , , target]) => {
          if (name === "evalsha") return new Error("NOSCRIPT missing");
          if (name === "eval") {
            return target === "list"
              ? new Error("WRONGTYPE invalid value")
              : "value";
          }
        });
        const redis = new copy.Redis({
          port: 30133,
          enableAutoPipelining: mode === "auto",
        });
        redis.defineCommand("readValue", {
          numberOfKeys: 1,
          lua: 'return redis.call("get", KEYS[1])',
        });
        try {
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
          expect(add.args.map(([, a]) => a["db.response.status_code"])).to.eql(
            expected
          );
        } finally {
          redis.disconnect();
        }
      });
    }
  }

  it("keeps script fallback and reconnect retries separate from cluster redirects", async () => {
    const add = sinon.spy();
    enableErrors(add);
    let gets = 0;
    new MockServer(30129, ([name]) => {
      if (name === "eval") return "done";
      if (name === "evalsha") return new Error("NOSCRIPT missing");
      if (name === "get")
        return ++gets === 1 ? new Error("READONLY replica") : "value";
    });
    const redis = new copy.Redis({
      port: 30129,
      reconnectOnError: (err) =>
        err.message.startsWith("READONLY") ? 2 : false,
    });
    try {
      redis.defineCommand("readValue", { numberOfKeys: 0, lua: "return 1" });
      const scripted = redis as RedisClient & { readValue(): Promise<string> };
      expect(await scripted.readValue()).to.equal("done");
      expect(await scripted.readValue()).to.equal("done");
      expect(await redis.get("key")).to.equal("value");
      expect(
        add.args.map(([, a]) => [
          a["db.response.status_code"],
          a["redis.client.errors.internal"],
        ])
      ).to.eql([
        ["NOSCRIPT", false],
        ["READONLY", true],
      ]);
      for (const [, a] of add.args)
        expect(a).not.to.have.property("redis.client.operation.retry_attempts");
    } finally {
      redis.disconnect();
    }
  });
});
