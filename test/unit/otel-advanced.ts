import { strict as assert } from "node:assert";
import { once } from "node:events";
import { expect } from "chai";
import * as sinon from "sinon";
import type { Cluster, MetricConfig, Redis, RedisOptions } from "../../lib";
import MockServer, { pushFrame } from "../helpers/mock_server";
import { loadCopy, trackSubscriptions } from "../helpers/otel";

describe("OpenTelemetry opt-in metrics", () => {
  const port = 30281;
  const closed = "redis.client.connection.closed";
  const messages = "redis.client.pubsub.messages";
  const lag = "redis.client.stream.lag";
  const duration = "db.client.operation.duration";
  const name = "db.operation.name";
  const channel = "redis.client.pubsub.channel";
  const stream = "redis.client.stream.name";
  const advanced = [
    "connection-advanced",
    "pubsub",
    "streaming",
    "command",
  ] as const;
  const host = "127.0.0.1";
  const slots = [
    [0, 12182, [host, port]],
    [12183, 16383, [host, port + 1]],
  ];
  let copy: ReturnType<typeof loadCopy>;
  let tracking: ReturnType<typeof trackSubscriptions>;
  let clients: (Redis | Cluster)[];
  let samples: Record<string, sinon.SinonStub>;

  beforeEach(() => {
    tracking = trackSubscriptions(advancedChannels);
    copy = loadCopy();
    clients = [];
    samples = {};
  });

  afterEach(() => {
    for (const client of clients) client.disconnect();
    tracking.restore();
    sinon.restore();
  });

  const advancedChannels = [
    "transport",
    "pubsub:message",
    "stream:delivery",
    "operation",
  ];

  function enable(
    enabledMetricGroups: MetricConfig["enabledMetricGroups"],
    options: MetricConfig = {}
  ) {
    const settings = {};
    function instrument(key, config) {
      settings[key] = config;
      const record = (samples[key] = sinon.stub());
      return { add: record, record };
    }
    const meter = { createCounter: instrument, createHistogram: instrument };
    copy.OpenTelemetry.init({
      metrics: {
        enabled: true,
        enabledMetricGroups,
        meterProvider: { getMeter: () => meter },
        ...options,
      },
    });
    return settings;
  }

  function connectCluster(redisOptions?: RedisOptions) {
    const cluster = new copy.Cluster([{ host, port }], {
      enableReadyCheck: false,
      redisOptions: { protocol: 2, ...redisOptions },
    });
    clients.push(cluster);
    return cluster;
  }

  function connect(options: RedisOptions = {}) {
    const client = new copy.Redis({
      port,
      protocol: 2,
      enableReadyCheck: false,
      disableClientInfo: true,
      retryStrategy: null,
      ...options,
    });
    clients.push(client);
    return client;
  }

  it("installs only the selected groups and copies independent bucket advice", () => {
    const buckets = [0.1, 1];
    const settings = enable([...advanced, "command"], {
      bucketsOperationDuration: buckets,
      bucketsStreamProcessingDuration: [2],
    });
    buckets[0] = 0;
    expect(Object.keys(settings)).to.have.members([
      closed,
      messages,
      lag,
      duration,
    ]);
    expect(settings[closed].unit).to.equal("{connection}");
    expect(settings[messages].unit).to.equal("{message}");
    expect(settings[lag].unit).to.equal("s");
    expect(settings[duration].unit).to.equal("s");
    expect(settings[lag].advice.explicitBucketBoundaries).to.eql([2]);
    expect(settings[duration].advice.explicitBucketBoundaries).to.eql([0.1, 1]);
    expect(tracking.subscriptions.map((s) => s.callCount)).to.eql([
      0, 0, 0, 0, 0, 0, 1, 1, 1, 1,
    ]);
  });

  it("validates options before requesting a meter", () => {
    const getMeter = sinon.spy();
    for (const [key, value] of Object.entries({
      bucketsOperationDuration: [-1],
      bucketsStreamProcessingDuration: [1, 1],
      hidePubSubChannelNames: 1,
      hideStreamNames: null,
      includeCommands: "GET",
      excludeCommands: [" "],
    })) {
      expect(() =>
        enable(advanced, { [key]: value, meterProvider: { getMeter } })
      ).to.throw(key);
    }
    sinon.assert.notCalled(getMeter);
  });

  it("pairs diagnostics without initialization and bounds unknown names", async () => {
    new MockServer(port);
    const client = connect();
    await client.call("private-operation", "secret");
    const events = tracking.independent.args.map(([event]) => event);
    const start = events.find((event) => event.type === "start");
    expect(start.name).to.equal("_OTHER");
    const ends = events.filter((event) => event.type === "end");
    expect(ends).to.have.length(1);
    expect(ends[0].start).to.equal(start);
    expect(JSON.stringify(events)).not.to.match(/secret|private-operation/);
  });

  it("counts established transports only, even when readiness fails", async () => {
    enable(["connection-advanced"]);
    connect({ lazyConnect: true }).disconnect();
    const refused = connect();
    refused.on("error", () => {});
    await new Promise((resolve) => refused.on("end", resolve));
    sinon.assert.notCalled(samples[closed]);
    new MockServer(port, ([cmd]) => {
      if (cmd === "info") return new Error("ERR secret");
    });
    const client = connect({ enableReadyCheck: true });
    await new Promise((resolve) => {
      client.on("error", () => {});
      client.on("end", resolve);
    });
    sinon.assert.calledOnce(samples[closed]);
    expect(samples[closed].firstCall.args[1]).to.include({
      "redis.client.connection.close.reason": "healthcheck_failed",
      "server.port": String(port),
    });
  });

  it("observes wire replies without inspecting application objects", async () => {
    enable(["streaming", "pubsub", "command"]);
    new MockServer(port, ([cmd]) => {
      if (cmd === "publish") return 0;
      if (cmd === "xread") return [["events", [["1000-0", ["f", "secret"]]]]];
    });
    let reads = 0;
    const transformed = {
      get secret() {
        reads++;
        throw new Error("not part of the protocol");
      },
    };
    copy.Redis.Command.setReplyTransformer("publish", (count) => ({ count }));
    copy.Redis.Command.setReplyTransformer("xread", () => transformed);
    const client = connect({ stringNumbers: true });
    const result = await client
      .pipeline()
      .publish("news", "secret")
      .xread("STREAMS", "events", "0")
      .exec();
    expect(result[0][1]).to.eql({ count: "0" });
    expect(result[1][1]).to.equal(transformed);
    expect(reads).to.equal(0);
    sinon.assert.calledOnce(samples[messages]);
    sinon.assert.calledOnce(samples[lag]);
    expect(samples[lag].firstCall.args[1][stream]).to.equal("events");
    sinon.assert.calledOnce(samples[duration]);
    expect(JSON.stringify(tracking.independent.args)).not.to.include("secret");
  });

  it("keeps the stream and database of each successful EXEC member", async () => {
    enable(["streaming", "pubsub"]);
    const rows = [["events", [["1000-0", ["f", "secret"]]]]];
    new MockServer(port, ([cmd]) => {
      if (cmd === "multi") return;
      if (cmd === "exec") return [rows, "OK", rows, 0, rows];
      return "QUEUED";
    });
    let converted = 0;
    copy.Redis.Command.setReplyTransformer("publish", () => ({}));
    copy.Redis.Command.setReplyTransformer("xread", (reply) => {
      if (!Array.isArray(reply)) return reply;
      if (++converted === 3) throw new Error("conversion failed");
      const [[, entries]] = reply;
      return { [entries[0][1][1]]: entries };
    });
    const result = await connect()
      .multi()
      .xread("STREAMS", "events", "0")
      .select(1)
      .xread("STREAMS", "events", "0")
      .publish("news", "secret")
      .xread("STREAMS", "events", "0")
      .exec();
    expect(result[0][1]).to.have.property("secret");
    expect(result[4][0].message).to.equal("conversion failed");
    expect(
      samples[lag].args.map(([, a]) => [a[stream], a["db.namespace"]])
    ).to.eql([
      ["events", "0"],
      ["events", "1"],
    ]);
    sinon.assert.calledOnce(samples[messages]);
    expect(JSON.stringify(tracking.independent.args)).not.to.include("secret");
  });

  it("measures retained results at delivery even after the connection ends", async () => {
    enable(["pubsub", "streaming"]);
    let time = 2000;
    sinon.stub(Date, "now").callsFake(() => time);
    new MockServer(port, ([cmd], socket, flags) => {
      if (cmd === "publish") return 0;
      if (cmd === "xread") return [["events", [["1000-0", ["k", "v"]]]]];
      if (cmd === "blpop") flags.hang = true;
    });
    const client = connect({
      metrics: { customAttributes: { service: "cart" } },
    });
    const result = client
      .pipeline()
      .publish("news", "body")
      .xread("STREAMS", "events", "0", () => {
        time = 5000;
        client.disconnect();
      })
      .blpop("queue", 0)
      .exec();
    const [published, read, pending] = await result;
    expect(published).to.eql([null, 0]);
    expect(read[1][0][0]).to.equal("events");
    expect(pending[0]).to.be.instanceOf(Error);
    for (const instrument of [messages, lag]) {
      sinon.assert.calledOnce(samples[instrument]);
      expect(samples[instrument].firstCall.args[1]).to.include({
        service: "cart",
        "server.port": String(port),
      });
    }
    expect(samples[lag].firstCall.args[0]).to.equal(4);
  });

  it("distinguishes requested reconnects from transport failures", async () => {
    enable(["connection-advanced"]);
    new MockServer(port, ([cmd]) => {
      if (cmd === "get") return new Error("READONLY failure");
    });
    for (const reconnect of [true, false]) {
      const client = connect();
      await once(client, "ready");
      client.disconnect(reconnect);
      await once(client, "end");
    }
    const client = connect({ reconnectOnError: () => true });
    const end = once(client, "end");
    await assert.rejects(client.get("key"), /READONLY/);
    await end;
    expect(
      samples[closed].args.map(
        ([, a]) => a["redis.client.connection.close.reason"]
      )
    ).to.eql(["application_close", "application_close", "error"]);
  });

  it("matches SENTINEL as a built-in operation", async () => {
    enable(["command"], { includeCommands: ["sentinel"] });
    new MockServer(port);
    await connect().sentinel("masters");
    sinon.assert.calledOnce(samples[duration]);
    expect(samples[duration].firstCall.args[1][name]).to.equal("SENTINEL");
  });

  it("observes the retained EXEC entries and only one outer operation", async () => {
    enable(["pubsub", "streaming", "command"]);
    new MockServer(port, ([cmd]) => {
      if (cmd === "multi") return;
      if (cmd === "exec")
        return [
          0,
          new Error("ERR secret"),
          [
            [
              "events",
              [
                ["1000-0", ["key", "secret"]],
                ["1500-1", ["key", "secret"]],
              ],
            ],
          ],
        ];
      return "QUEUED";
    });
    const client = connect();
    await once(client, "ready");
    sinon.stub(Date, "now").returns(2000);
    const result = await client
      .multi()
      .publish("news", "secret")
      .publish("bad", "secret")
      .xread("STREAMS", "events", "0")
      .exec();
    expect(result[1][0]).to.be.instanceOf(Error);
    sinon.assert.calledOnce(samples[messages]);
    expect(samples[messages].firstCall.args[1][channel]).to.equal("news");
    expect(samples[lag].args.map(([age]) => age)).to.eql([1, 0.5]);
    sinon.assert.calledOnce(samples[duration]);
    expect(samples[duration].firstCall.args[1]).to.include({
      [name]: "MULTI",
      "db.operation.batch.size": 3,
    });
    expect(JSON.stringify(tracking.independent.args)).not.to.include("secret");
  });

  it("attributes the two actual handoff closes and a rejected WATCH to their owners", async () => {
    enable(["connection-advanced", "command"], { includeCommands: ["multi"] });
    const source = new MockServer(port);
    const target = new MockServer(port + 1);
    const client = connect({ protocol: 3 });
    await client.watch("key");
    const displaced = new Promise<void>((resolve) =>
      samples[closed].onFirstCall().callsFake(() => resolve())
    );
    source.broadcast(pushFrame("MOVING", 1, 10, `127.0.0.1:${port + 1}`));
    await once(target, "connect");
    await displaced;
    await assert.rejects(client.multi().get("key").exec(), {
      name: "WatchError",
    });
    client.disconnect();
    await once(client, "end");
    expect(samples[closed].args.map(([, a]) => a["server.port"])).to.eql([
      String(port),
      String(port + 1),
    ]);
    sinon.assert.calledOnce(samples[duration]);
    expect(samples[duration].firstCall.args[1]).to.include({
      [name]: "MULTI",
      "error.type": "WatchError",
    });
  });

  for (const protocol of [2, 3] as const) {
    it(`counts each RESP${protocol} frame once across string and Buffer listeners`, async () => {
      enable(["pubsub"], { hidePubSubChannelNames: protocol === 3 });
      const frame = (...values) =>
        protocol === 3 ? pushFrame(...values) : values;
      const server = new MockServer(port, ([cmd]) => {
        if (cmd === "subscribe") return frame(cmd, "+switch-master", 1);
      });
      const client = connect({ protocol });
      await client.subscribe("+switch-master");
      const received = Promise.all(
        ["message", "messageBuffer", "pmessage", "smessage"].map((event) =>
          once(client, event)
        )
      );
      server.broadcast(frame("message", "+switch-master", "secret"));
      server.broadcast(frame("pmessage", "*", "news", "secret"));
      server.broadcast(frame("smessage", "shard", "secret"));
      await received;
      const labels = samples[messages].args.map(([, a]) => a);
      expect(labels.map((a) => a["redis.client.pubsub.sharded"])).to.eql([
        false,
        false,
        true,
      ]);
      expect(labels.map((a) => a[channel])).to.eql(
        protocol === 3
          ? [undefined, undefined, undefined]
          : ["+switch-master", "news", "shard"]
      );
      expect(JSON.stringify(tracking.independent.args)).not.to.include(
        "secret"
      );
    });
  }

  it("counts valid entry ages, isolates SDK errors and omits hidden names", async () => {
    enable(["streaming"], { hideStreamNames: true });
    const rows = [
      ["500-0", ["field", "secret"]],
      ["600-1", null],
      ["bad", []],
      ["2001-0", []],
      ["1000-2", []],
    ];
    new MockServer(port, ([cmd]) => {
      if (cmd === "xreadgroup") return [["events", rows]];
    });
    const client = connect();
    await once(client, "ready");
    sinon.stub(Date, "now").returns(2000);
    samples[lag].onFirstCall().throws();
    const result = await client.xreadgroupBuffer(
      "GROUP",
      "team",
      "secret",
      "STREAMS",
      "events",
      "0"
    );
    expect(result[0][1]).to.have.length(rows.length);
    expect(samples[lag].args.map(([age]) => age)).to.eql([1.5, 1]);
    expect(samples[lag].secondCall.args[1]).not.to.have.property(stream);
    expect(
      samples[lag].secondCall.args[1]["redis.client.stream.consumer_group"]
    ).to.equal("team");
    const events = JSON.stringify(tracking.independent.args);
    expect(events).not.to.include("secret");
    expect(events).not.to.include("500-0");
    expect(events).to.include("events");
  });

  it("measures through offline queueing and snapshots the original database", async () => {
    enable(["command"], { includeCommands: [], excludeCommands: [] });
    new MockServer(port);
    const client = connect({ lazyConnect: true });
    let time = 100;
    sinon.stub(performance, "now").callsFake(() => time);
    const callback = sinon.spy();
    const get = client.get("secret", callback);
    time = 350;
    await get;
    await Promise.all([client.get("key"), client.select(2)]);
    await client.get("secret");
    sinon.assert.calledOnce(callback);
    expect(
      samples[duration].args.map(([s, a]) => [s, a[name], a["db.namespace"]])
    ).to.eql([
      [0.25, "GET", "0"],
      [0, "GET", "0"],
      [0, "SELECT", "0"],
      [0, "GET", "2"],
    ]);
    expect(JSON.stringify(tracking.independent.args)).not.to.include("secret");
  });

  it("does not restart a timed-out offline command or count its late reply", async () => {
    enable(["command", "pubsub"], { includeCommands: ["publish"] });
    let readyCheck: () => void;
    const waiting = new Promise<void>((resolve) => (readyCheck = resolve));
    let release: () => void;
    let writes = 0;
    const server = new MockServer(port, ([cmd], socket, flags) => {
      if (cmd === "info") {
        flags.hang = true;
        readyCheck();
        release = () => server.write(socket, "loading:0\r\n");
      }
      if (cmd === "publish") {
        writes++;
        return 0;
      }
    });
    const client = connect({ enableReadyCheck: true });
    const command = new copy.Redis.Command("publish", ["news", "secret"]);
    const result = client.sendCommand(command);
    await waiting;
    command.setTimeout(1);
    await assert.rejects(result, /timed out/);
    release();
    await client.ping();
    expect(writes).to.equal(1);
    sinon.assert.notCalled(samples[messages]);
    sinon.assert.calledOnce(samples[duration]);
    expect(samples[duration].firstCall.args[1]["error.type"]).to.equal(
      "TimeoutError"
    );
    expect(await client.publish(Buffer.from([255]), "secret")).to.equal(0);
    sinon.assert.calledOnce(samples[messages]);
    expect(samples[messages].firstCall.args[1]).not.to.have.property(channel);
  });

  it("filters auto calls individually and explicit batches by their outer name", async () => {
    enable(["command"], {
      includeCommands: ["gEt", "set", "pipeline"],
      excludeCommands: ["SET"],
    });
    new MockServer(port);
    const client = connect({ enableAutoPipelining: true });
    await Promise.all([client.get("a"), client.set("b", "v"), client.get("c")]);
    const pipeline = client.pipeline().get("x").get("y");
    const result = pipeline.exec();
    expect(result).to.equal(pipeline.promise);
    await result;
    expect(samples[duration].args.map(([, a]) => a[name])).to.eql([
      "GET",
      "GET",
      "PIPELINE",
    ]);
    expect(
      samples[duration].lastCall.args[1]["db.operation.batch.size"]
    ).to.equal(2);
    expect(
      tracking.independent.args.some(
        ([e]) => e.type === "start" && e.name === "SET"
      )
    ).to.equal(true);
  });

  it("keeps a script fallback in one operation and reports only a terminal failure", async () => {
    enable(["command"]);
    new MockServer(port, ([cmd]) => {
      if (cmd === "evalsha") return new Error("NOSCRIPT missing");
      if (cmd === "get") return new Error("WRONGTYPE secret");
    });
    const client = connect();
    client.defineCommand("privateName", {
      lua: "return 'secret'",
      numberOfKeys: 0,
    });
    await client["privateName"]();
    await client["privateName"]();
    await assert.rejects(client.get("secret"), /WRONGTYPE/);
    expect(
      samples[duration].args.map(([, a]) => [
        a[name],
        a["db.response.status_code"],
      ])
    ).to.eql([
      ["EVALSHA", undefined],
      ["EVALSHA", undefined],
      ["GET", "WRONGTYPE"],
    ]);
    expect(JSON.stringify(tracking.independent.args)).not.to.include("secret");
  });

  it("drops the first XREAD when a Cluster replay times out locally", async () => {
    enable(["streaming"]);
    const now = sinon.stub(Date, "now").returns(1000);
    let reads = 0;
    new MockServer(
      port,
      ([cmd]) => {
        if (cmd === "xread") return [["foo", [[`${++reads}-0`, ["f", "v"]]]]];
        if (cmd === "get" && reads === 1) {
          // Advance past the blocking deadline before the batch is retried.
          now.returns(11000);
          return new Error("CLUSTERDOWN unavailable");
        }
        if (cmd === "get") return "ok";
      },
      slots
    );
    const cluster = connectCluster({ blockingTimeout: 10000 });
    await once(cluster, "ready");
    const result = await cluster
      .pipeline()
      .xread("BLOCK", 0, "STREAMS", "foo", "0")
      .get("foo")
      .exec();
    expect(reads).to.equal(2);
    expect(result).to.eql([
      [null, null],
      [null, "ok"],
    ]);
    expect(tracking.independent.args.some(([e]) => e.timestamps)).to.equal(
      false
    );
    sinon.assert.notCalled(samples[lag]);
  });

  it("retains only the final XREAD after a Cluster batch replay", async () => {
    enable(["command", "streaming"], {
      includeCommands: ["PIPELINE", "GET", "XREAD"],
    });
    let reads = 0;
    new MockServer(
      port,
      ([cmd]) => {
        if (cmd === "xread")
          return [["discarded", [[`${++reads}-0`, ["f", "v"]]]]];
        if (cmd === "get") return new Error(`MOVED 12182 ${host}:${port + 1}`);
        if (cmd === "exec")
          return new Error(
            "EXECABORT Transaction discarded because of previous errors."
          );
      },
      slots
    );
    new MockServer(
      port + 1,
      ([cmd, , , id]) => {
        if (cmd === "xread" && id === "1") return null;
        if (cmd === "xread")
          return [["retained", [[`${++reads}-0`, ["f", "v"]]]]];
        if (cmd === "get") return "QUEUED";
        if (cmd === "exec") return ["ok"];
      },
      slots
    );
    const cluster = connectCluster();
    await once(cluster, "ready");
    const result = await cluster
      .pipeline()
      .xread("STREAMS", "foo", "0")
      .xread("STREAMS", "foo", "1")
      .multi()
      .get("foo")
      .exec()
      .exec();
    expect(reads).to.equal(3);
    expect(result[1]).to.eql([null, null]);
    expect(result[0][1][0][0]).to.equal("retained");
    sinon.assert.calledOnce(samples[lag]);
    expect(samples[lag].firstCall.args[1]).to.include({
      [stream]: "retained",
      "server.port": String(port + 1),
    });
    sinon.assert.calledOnce(samples[duration]);
    expect(samples[duration].firstCall.args[1][name]).to.equal("PIPELINE");
  });

  it("pairs a redirected call and a redirected pipeline member with their original owners", async () => {
    enable(["command", "streaming"], {
      includeCommands: ["GET", "PIPELINE", "XREAD", "ASKING"],
    });
    new MockServer(
      port,
      ([cmd]) => {
        if (cmd === "get") return new Error(`MOVED 12182 ${host}:${port + 1}`);
        if (cmd === "xread") return new Error(`ASK 5061 ${host}:${port + 1}`);
      },
      slots
    );
    new MockServer(
      port + 1,
      ([cmd]) => {
        if (cmd === "get") return "ok";
        if (cmd === "xread") return [["bar", [["1-0", ["k", "v"]]]]];
      },
      slots
    );
    const cluster = connectCluster();
    expect(await cluster.get("foo")).to.equal("ok");
    const result = await cluster.pipeline().xread("STREAMS", "bar", "0").exec();
    expect(result[0][1][0][0]).to.equal("bar");
    sinon.assert.calledOnce(samples[lag]);
    expect(samples[duration].args.map(([, a]) => a[name])).to.eql([
      "GET",
      "PIPELINE",
    ]);
  });

  it("rejects a throwing reply transformation without reporting delivery", async () => {
    enable(["command", "streaming"]);
    new MockServer(port, () => [["events", [["1-0", ["k", "v"]]]]]);
    const client = connect();
    copy.Redis.Command.setReplyTransformer("xread", () => {
      throw new Error("sensitive");
    });
    await assert.rejects(client.xread("STREAMS", "events", "0"), /sensitive/);
    sinon.assert.notCalled(samples[lag]);
    sinon.assert.calledOnce(samples[duration]);
    expect(samples[duration].firstCall.args[1]["error.type"]).to.equal("Error");
  });

  it("matches manual EXEC positions after an unrelated QUEUED reply and clears DISCARD", async () => {
    enable(["pubsub"]);
    new MockServer(port, ([cmd]) => {
      if (cmd === "exec") return [null, 0];
      if (cmd === "publish" || cmd === "get") return "QUEUED";
    });
    const client = connect();
    await client.multi({ pipeline: false });
    await client.publish("discarded", "secret");
    await client.discard();
    await client.multi({ pipeline: false });
    await client.get("key");
    await client.publish("news", "secret");
    sinon.assert.notCalled(samples[messages]);
    await client.exec();
    sinon.assert.calledOnce(samples[messages]);
    expect(samples[messages].firstCall.args[1][channel]).to.equal("news");
  });
});
