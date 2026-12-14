import { expect, use } from "chai";
import * as calculateKeySlot from "../../../lib/utils/calculateSlot";

import { default as Cluster } from "../../../lib/cluster";
import MockServer from "../../helpers/mock_server";

use(require("chai-as-promised"));

/*
  In this suite, foo1 and foo5 are usually served by the same node in a 3-nodes cluster.
  Instead foo1 and foo2 are usually served by different nodes in a 3-nodes cluster.
*/
describe("autoPipelining for cluster", () => {
  function changeSlot(cluster, from, to) {
    cluster.slots[from] = cluster.slots[to];
    cluster._groupsBySlot[from] = cluster._groupsBySlot[to];
  }

  beforeEach(() => {
    const slotTable = [
      [0, 5000, ["127.0.0.1", 30001]],
      [5001, 9999, ["127.0.0.1", 30002]],
      [10000, 16383, ["127.0.0.1", 30003], ["127.0.0.1", 30004]],
    ];

    new MockServer(30001, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }

      if (argv[0] === "get" && argv[1] === "foo2") {
        return "bar2";
      }

      if (argv[0] === "msetex" && argv[1] === "1" && argv[2] === "foo2") {
        return 1;
      }

      if (argv[0] === "mset" && argv[1] === "foo2") {
        return "OK";
      }

      if (argv[0] === "msetnx" && argv[1] === "foo2") {
        return 1;
      }

      if (argv[0] === "get" && argv[1] === "foo6") {
        return "bar6";
      }

      // Buffer.from([0xfe]) hashes to slot 3793.
      if (argv[0] === "get" && argv[1] === "\ufffd") {
        return "binary-fe";
      }

      if (argv[0] === "get" && argv[1] === "baz:foo10") {
        return "bar10";
      }
    });

    new MockServer(30002, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }

      if (argv[0] === "get" && argv[1] === "foo3") {
        return "bar3";
      }

      if (argv[0] === "get" && argv[1] === "foo4") {
        return "bar4";
      }

      // Buffer.from([0xff]) hashes to slot 7920.
      if (argv[0] === "get" && argv[1] === "\ufffd") {
        return "binary-ff";
      }
    });

    new MockServer(30003, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }

      if (argv[0] === "set" && !argv[2]) {
        return new Error("ERR wrong number of arguments for 'set' command");
      }

      if (argv[0] === "get" && argv[1] === "foo1") {
        return "bar1";
      }

      if (argv[0] === "msetex" && argv[1] === "1" && argv[2] === "foo1") {
        return 1;
      }

      if (argv[0] === "mset" && argv[1] === "foo1") {
        return "OK";
      }

      if (argv[0] === "msetnx" && argv[1] === "foo1") {
        return 1;
      }

      if (argv[0] === "get" && argv[1] === "foo5") {
        return "bar5";
      }

      if (argv[0] === "get" && argv[1] === "baz:foo1") {
        return "bar1";
      }

      if (
        (argv[0] === "evalsha" || argv[0] === "eval") &&
        argv.includes("write-script")
      ) {
        return "written-on-master";
      }

      if (argv[0] === "evalsha" || argv[0] === "eval") {
        return argv.slice(argv.length - 4);
      }
      if (argv[0] === "get" && argv[1] === "replica_read") {
        return "from-master";
      }
    });

    new MockServer(30004, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }
      if (argv[0] === "readonly") {
        return "OK";
      }
      if (argv[0] === "evalsha" || argv[0] === "eval") {
        if (argv.includes("write-script")) {
          return new Error(
            "READONLY You can't write against a read only replica."
          );
        }
        return "from-replica";
      }
      if (argv[0] === "get" && argv[1] === "replica_read") {
        return "from-replica";
      }
    });
  });

  const hosts = [
    {
      host: "127.0.0.1",
      port: 30001,
    },
    {
      host: "127.0.0.1",
      port: 30002,
    },
    {
      host: "127.0.0.1",
      port: 30003,
    },
  ];

  it("should automatic add commands to auto pipelines", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    await cluster.set("foo1", "bar1");
    expect(cluster.autoPipelineQueueSize).to.eql(0);

    const promise = cluster.get("foo1");
    expect(cluster.autoPipelineQueueSize).to.eql(1);

    const res = await promise;
    expect(res).to.eql("bar1");
    expect(cluster.autoPipelineQueueSize).to.eql(0);

    cluster.disconnect();
  });

  it("should not add non-compatible commands to auto pipelines", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    expect(cluster.autoPipelineQueueSize).to.eql(0);
    const promises = [];

    promises.push(cluster.subscribe("subscribe").catch(() => {}));
    promises.push(cluster.unsubscribe("subscribe").catch(() => {}));
    promises.push(cluster.client("help").catch(() => {}));

    expect(cluster.autoPipelineQueueSize).to.eql(0);
    await promises;

    cluster.disconnect();
  });

  it("should not add blacklisted commands to auto pipelines", async () => {
    const cluster = new Cluster(hosts, {
      enableAutoPipelining: true,
      autoPipeliningIgnoredCommands: ["hmget"],
    });
    await new Promise((resolve) => cluster.once("connect", resolve));

    expect(cluster.autoPipelineQueueSize).to.eql(0);

    const promise = cluster.hmget("foo1").catch(() => {});

    expect(cluster.autoPipelineQueueSize).to.eql(0);
    await promise;

    cluster.disconnect();
  });

  it("should support custom commands", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    cluster.defineCommand("echo", {
      numberOfKeys: 2,
      lua: "return {KEYS[1],KEYS[2],ARGV[1],ARGV[2]}",
    });

    const promise = cluster.echo("foo1", "foo1", "bar1", "bar2");
    expect(cluster.autoPipelineQueueSize).to.eql(1);
    expect(await promise).to.eql(["foo1", "foo1", "bar1", "bar2"]);

    await cluster.echo("foo1", "foo1", "bar1", "bar2");

    cluster.disconnect();
  });

  it("should align late custom command results in an existing auto pipeline", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    // The get creates the auto pipeline before the custom command is defined.
    const existingResult = cluster.get("foo1");
    cluster.defineCommand("lateEcho", {
      numberOfKeys: 2,
      lua: "return {KEYS[1],KEYS[2],ARGV[1],ARGV[2]}",
    });

    const stringResult = cluster.lateEcho("foo1", "foo1", "bar1", "bar2");
    const bufferArg1 = Buffer.from("buffer1");
    const bufferArg2 = Buffer.from("buffer2");
    const bufferResult = cluster.lateEchoBuffer(
      "foo1",
      "foo1",
      bufferArg1,
      bufferArg2
    );

    expect(
      await Promise.all([existingResult, stringResult, bufferResult])
    ).to.eql([
      "bar1",
      ["foo1", "foo1", "bar1", "bar2"],
      [Buffer.from("foo1"), Buffer.from("foo1"), bufferArg1, bufferArg2],
    ]);

    cluster.disconnect();
  });

  it("should support multiple commands", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    await cluster.set("foo1", "bar1");
    await cluster.set("foo5", "bar5");

    expect(
      await Promise.all([
        cluster.get("foo1"),
        cluster.get("foo5"),
        cluster.get("foo1"),
        cluster.get("foo5"),
        cluster.get("foo1"),
      ])
    ).to.eql(["bar1", "bar5", "bar1", "bar5", "bar1"]);

    cluster.disconnect();
  });

  it("should bucket MSETEX by its first key", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    const result = await Promise.all([
      cluster.msetex(1, "foo1", "bar1"),
      cluster.msetex(1, "foo2", "bar2"),
    ]);

    expect(result).to.eql([1, 1]);

    cluster.disconnect();
  });

  it("should bucket MSET and MSETNX with an object or Map by their first key", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    const result = await Promise.all([
      cluster.get("foo1"),
      cluster.mset({ foo1: "bar1" }),
      cluster.mset({ foo2: "bar2" }),
      cluster.mset(new Map([["foo1", "bar1"]])),
      cluster.mset(new Map([["foo2", "bar2"]])),
      cluster.msetnx({ foo1: "bar1" }),
      cluster.msetnx(new Map([["foo2", "bar2"]])),
    ]);

    expect(result).to.eql(["bar1", "OK", "OK", "OK", "OK", 1, 1]);

    cluster.disconnect();
  });

  it("should support building pipelines when a prefix is used", async () => {
    const cluster = new Cluster(hosts, {
      enableAutoPipelining: true,
      keyPrefix: "baz:",
    });
    await new Promise((resolve) => cluster.once("connect", resolve));

    await cluster.set("foo1", "bar1");
    await cluster.set("foo10", "bar10");

    expect(
      await Promise.all([cluster.get("foo1"), cluster.get("foo10")])
    ).to.eql(["bar1", "bar10"]);

    cluster.disconnect();
  });

  it("should support building pipelines when a prefix is used with arrays to flatten", async () => {
    const cluster = new Cluster(hosts, {
      enableAutoPipelining: true,
      keyPrefix: "baz:",
    });
    await new Promise((resolve) => cluster.once("connect", resolve));

    await cluster.set(["foo1"], "bar1");
    await cluster.set(["foo10"], "bar10");

    expect(
      await Promise.all([cluster.get(["foo1"]), cluster.get(["foo10"])])
    ).to.eql(["bar1", "bar10"]);

    cluster.disconnect();
  });

  it("should bucket binary Buffer keys by their raw bytes", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    // Both keys decode to "\ufffd" as UTF-8 strings, but their bytes hash to
    // slots served by different nodes.
    expect(
      await Promise.all([
        cluster.get(Buffer.from([0xff])),
        cluster.get(Buffer.from([0xfe])),
      ])
    ).to.eql(["binary-ff", "binary-fe"]);

    cluster.disconnect();
  });

  it("should support commands queued after a pipeline is already queued for execution", (done) => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    cluster.once("connect", () => {
      let value1;
      expect(cluster.autoPipelineQueueSize).to.eql(0);

      cluster.set("foo1", "bar1", () => {});
      cluster.set("foo5", "bar5", () => {});

      cluster.get("foo1", (err, v1) => {
        expect(err).to.eql(null);
        value1 = v1;
      });

      process.nextTick(() => {
        cluster.get("foo5", (err, value2) => {
          expect(err).to.eql(null);

          expect(value1).to.eql("bar1");
          expect(value2).to.eql("bar5");
          expect(cluster.autoPipelineQueueSize).to.eql(0);

          cluster.disconnect();
          done();
        });
      });

      expect(cluster.autoPipelineQueueSize).to.eql(3);
    });
  });

  it("should correctly track pipeline length", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    expect(cluster.autoPipelineQueueSize).to.eql(0);
    const promise1 = cluster.set("foo1", "bar");
    const promise2 = cluster.set("foo5", "bar");
    expect(cluster.autoPipelineQueueSize).to.eql(2);
    await promise1;
    await promise2;

    expect(cluster.autoPipelineQueueSize).to.eql(0);
    const promise3 = Promise.all([
      cluster.get("foo1"),
      cluster.get("foo5"),
      cluster.get("foo1"),
      cluster.get("foo5"),
      cluster.get("foo1"),
    ]);
    expect(cluster.autoPipelineQueueSize).to.eql(5);
    await promise3;

    cluster.disconnect();
  });

  it("should handle rejections", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await cluster.set("foo1", "bar");
    await expect(cluster.set("foo1")).to.eventually.be.rejectedWith(
      "ERR wrong number of arguments for 'set' command"
    );

    cluster.disconnect();
  });

  it("should support callbacks in the happy case", (done) => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    cluster.once("connect", () => {
      let value1, value2;

      function cb() {
        expect(value1).to.eql("bar1");
        expect(value2).to.eql("bar5");
        expect(cluster.autoPipelineQueueSize).to.eql(0);

        cluster.disconnect();
        done();
      }

      expect(cluster.autoPipelineQueueSize).to.eql(0);

      /*
        In this test, foo1 and foo5 usually (like in the case of 3 nodes scenario) belongs
        to different nodes group.
        Therefore we are also testing callback scenario with multiple pipelines fired together.
      */
      cluster.set("foo1", "bar1", () => {});

      expect(cluster.autoPipelineQueueSize).to.eql(1);

      cluster.set("foo5", "bar5", () => {
        cluster.get("foo1", (err, v1) => {
          expect(err).to.eql(null);
          value1 = v1;

          // This is needed as we cannot really predict which nodes responds first
          if (value1 && value2) {
            cb();
          }
        });

        expect(cluster.autoPipelineQueueSize).to.eql(1);

        cluster.get("foo5", (err, v2) => {
          expect(err).to.eql(null);
          value2 = v2;

          // This is needed as we cannot really predict which nodes responds first
          if (value1 && value2) {
            cb();
          }
        });

        expect(cluster.autoPipelineQueueSize).to.eql(2);
      });

      expect(cluster.autoPipelineQueueSize).to.eql(2);
    });
  });

  it("should support callbacks in the failure case", (done) => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    cluster.once("connect", () => {
      expect(cluster.autoPipelineQueueSize).to.eql(0);

      cluster.set("foo1", "bar1", (err) => {
        expect(err).to.eql(null);
      });

      expect(cluster.autoPipelineQueueSize).to.eql(1);

      cluster.set("foo5", (err) => {
        expect(err.message).to.include(
          "ERR wrong number of arguments for 'set' command"
        );

        cluster.disconnect();
        done();
      });

      expect(cluster.autoPipelineQueueSize).to.eql(2);
    });
  });

  it("should handle large pipelines without RangeError", async () => {
    const largeValue = "x".repeat(1024 * 1024);
    const store = {};

    const slotTable = [
      [0, 8191, ["127.0.0.1", 30005]],
      [8192, 16383, ["127.0.0.1", 30006]],
    ];

    const handler = (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }

      if (argv[0] === "set") {
        store[argv[1]] = argv[2];
        return "OK";
      }

      if (argv[0] === "get") {
        return store[argv[1]] || null;
      }
    };

    new MockServer(30005, handler);
    new MockServer(30006, handler);

    const cluster = new Cluster(
      [
        { host: "127.0.0.1", port: 30005 },
        { host: "127.0.0.1", port: 30006 },
      ],
      { enableAutoPipelining: true }
    );
    await new Promise((resolve) => cluster.once("connect", resolve));

    await Promise.all(
      Array.from({ length: 600 }, (_, i) => cluster.set(`key${i}`, largeValue))
    );

    const results = await Promise.all(
      Array.from({ length: 600 }, (_, i) => cluster.get(`key${i}`))
    );

    expect(results[0]).to.eql(largeValue);
    expect(results[599]).to.eql(largeValue);

    cluster.disconnect();
  });

  it("should handle callbacks failures", (done) => {
    const listeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");

    process.once("uncaughtException", (err) => {
      expect(err.message).to.eql("ERROR");

      for (const listener of listeners) {
        process.on("uncaughtException", listener);
      }

      cluster.disconnect();
      done();
    });

    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    cluster.once("connect", () => {
      expect(cluster.autoPipelineQueueSize).to.eql(0);

      cluster.set("foo1", "bar1", (err) => {
        expect(err).to.eql(null);

        throw new Error("ERROR");
      });

      cluster.set("foo5", "bar5", (err) => {
        expect(err).to.eql(null);

        expect(cluster.autoPipelineQueueSize).to.eql(0);
      });

      expect(cluster.autoPipelineQueueSize).to.eql(2);
    });
  });

  it("should handle general pipeline failures", (done) => {
    const listeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");

    process.once("uncaughtException", (err) => {
      expect(err.message).to.eql("ERROR");

      for (const listener of listeners) {
        process.on("uncaughtException", listener);
      }

      cluster.disconnect();
      done();
    });

    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    cluster.once("connect", () => {
      expect(cluster.autoPipelineQueueSize).to.eql(0);

      cluster.set("foo1", "bar1", (err) => {
        expect(err).to.eql(null);

        throw new Error("ERROR");
      });

      cluster.set("foo5", "bar5", (err) => {
        expect(err).to.eql(null);

        expect(cluster.autoPipelineQueueSize).to.eql(0);
      });

      expect(cluster.autoPipelineQueueSize).to.eql(2);
    });
  });

  it("should handle general pipeline rejections", async () => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });
    await new Promise((resolve) => cluster.once("connect", resolve));

    const promise1 = cluster.set("foo1", "bar");
    const promise2 = cluster.set("foo5", "bar");
    const promise3 = cluster.set("foo2", "bar");
    const promise4 = cluster.set("foo6", "bar");

    // Override slots to induce a failure
    const key1Slot = calculateKeySlot("foo1");
    const key2Slot = calculateKeySlot("foo2");
    const key5Slot = calculateKeySlot("foo5");

    changeSlot(cluster, key1Slot, key2Slot);
    changeSlot(cluster, key2Slot, key5Slot);

    await expect(promise1).to.eventually.be.rejectedWith(
      "All keys in the pipeline should belong to the same slots allocation group"
    );
    await expect(promise2).to.eventually.be.rejectedWith(
      "All keys in the pipeline should belong to the same slots allocation group"
    );
    await expect(promise3).to.eventually.be.rejectedWith(
      "All keys in the pipeline should belong to the same slots allocation group"
    );
    await expect(promise4).to.eventually.be.rejectedWith(
      "All keys in the pipeline should belong to the same slots allocation group"
    );

    cluster.disconnect();
  });

  it("should handle general pipeline failures", (done) => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    cluster.once("connect", () => {
      let err1, err2, err3, err4;

      function cb() {
        expect(err1.message).to.eql(
          "All keys in the pipeline should belong to the same slots allocation group"
        );
        expect(err2.message).to.eql(
          "All keys in the pipeline should belong to the same slots allocation group"
        );
        expect(err3.message).to.eql(
          "All keys in the pipeline should belong to the same slots allocation group"
        );
        expect(err4.message).to.eql(
          "All keys in the pipeline should belong to the same slots allocation group"
        );
        expect(cluster.autoPipelineQueueSize).to.eql(0);

        cluster.disconnect();
        done();
      }

      expect(cluster.autoPipelineQueueSize).to.eql(0);

      cluster.set("foo1", "bar1", (err) => {
        err1 = err;

        if (err1 && err2 && err3 && err4) {
          cb();
        }
      });

      expect(cluster.autoPipelineQueueSize).to.eql(1);

      cluster.set("foo2", "bar2", (err) => {
        err2 = err;

        if (err1 && err2 && err3 && err4) {
          cb();
        }
      });

      expect(cluster.autoPipelineQueueSize).to.eql(2);

      cluster.set("foo5", "bar5", (err) => {
        err3 = err;

        if (err1 && err2 && err3 && err4) {
          cb();
        }
      });

      expect(cluster.autoPipelineQueueSize).to.eql(3);

      cluster.set("foo6", "bar6", (err) => {
        err4 = err;

        if (err1 && err2 && err3 && err4) {
          cb();
        }
      });

      expect(cluster.autoPipelineQueueSize).to.eql(4);

      // Override slots to induce a failure
      const key1Slot = calculateKeySlot("foo1");
      const key2Slot = calculateKeySlot("foo2");
      const key5Slot = calculateKeySlot("foo5");
      changeSlot(cluster, key1Slot, key2Slot);
      changeSlot(cluster, key2Slot, key5Slot);
    });
  });

  it("should handle general pipeline failures callbacks failure", (done) => {
    const cluster = new Cluster(hosts, { enableAutoPipelining: true });

    const listeners = process.listeners("uncaughtException");
    process.removeAllListeners("uncaughtException");

    cluster.once("connect", () => {
      let err1, err5;

      process.once("uncaughtException", (err) => {
        expect(err.message).to.eql("ERROR");
        expect(err1.message).to.eql(
          "All keys in the pipeline should belong to the same slots allocation group"
        );
        expect(err5.message).to.eql(
          "All keys in the pipeline should belong to the same slots allocation group"
        );

        for (const listener of listeners) {
          process.on("uncaughtException", listener);
        }

        cluster.disconnect();
        done();
      });

      cluster.set("foo1", "bar1", (err) => {
        err1 = err;
      });
      cluster.set("foo5", "bar5", (err) => {
        err5 = err;
      });

      expect(cluster.autoPipelineQueueSize).to.eql(2);

      cluster.set("foo2", (err) => {
        throw new Error("ERROR");
      });

      expect(cluster.autoPipelineQueueSize).to.eql(3);

      const key1Slot = calculateKeySlot("foo1");
      const key2Slot = calculateKeySlot("foo2");
      changeSlot(cluster, key1Slot, key2Slot);
    });
  });

  it("should support lazyConnect", async () => {
    const cluster = new Cluster(hosts, {
      enableAutoPipelining: true,
      lazyConnect: true,
    });

    await cluster.set("foo1", "bar1");
    await cluster.set("foo5", "bar5");

    expect(
      await Promise.all([
        cluster.get("foo1"),
        cluster.get("foo5"),
        cluster.get("foo1"),
        cluster.get("foo5"),
        cluster.get("foo1"),
      ])
    ).to.eql(["bar1", "bar5", "bar1", "bar5", "bar1"]);

    cluster.disconnect();
  });

  it("should route keys whose slot is missing from a partially populated cache", async () => {
    // Only slots 0-8191 are served, so a key hashing above that has no entry
    // in the slot cache (unassigned slots, or a topology that is still being
    // discovered). Auto pipelining must route it like a regular command
    // instead of throwing on the missing entry.
    const partialSlotTable = [[0, 8191, ["127.0.0.1", 30007]]];
    let dispatched = 0;
    new MockServer(30007, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return partialSlotTable;
      }
      if (argv[0] === "get") {
        dispatched++;
        return "value";
      }
    });

    let key;
    for (let i = 0; i < 1000 && !key; i++) {
      const candidate = `probe${i}`;
      if (calculateKeySlot(candidate) > 8191) {
        key = candidate;
      }
    }

    const cluster = new Cluster([{ host: "127.0.0.1", port: 30007 }], {
      enableAutoPipelining: true,
    });

    try {
      await new Promise((resolve) => cluster.once("ready", resolve));
      await expect(cluster.get(key)).to.eventually.eql("value");
      expect(dispatched).to.eql(1);
    } finally {
      cluster.disconnect();
    }
  });

  it("should route writes to master and reads to replica with scaleReads", async () => {
    const cluster = new Cluster(hosts, {
      enableAutoPipelining: true,
      scaleReads: "slave",
    });
    await new Promise((resolve) => cluster.once("connect", resolve));

    const [setResult, getResult] = await Promise.all([
      cluster.set("replica_read", "bar"),
      cluster.get("replica_read"),
    ]);

    expect(setResult).to.eql("OK");
    expect(getResult).to.eql("from-replica");

    cluster.disconnect();
  });

  it("should split a read-only script from a write script with scaleReads", async () => {
    const cluster = new Cluster(hosts, {
      enableAutoPipelining: true,
      scaleReads: "slave",
    });
    await new Promise((resolve) => cluster.once("connect", resolve));

    cluster.defineCommand("roScript", {
      numberOfKeys: 1,
      lua: "return redis.call('get', KEYS[1])",
      readOnly: true,
    });
    cluster.defineCommand("wrScript", {
      numberOfKeys: 1,
      lua: "return redis.call('set', KEYS[1], ARGV[1])",
    });

    // The read-only script routes its auto pipeline to a replica. A write
    // script batched with it must still go to the master; a replica rejects
    // it with READONLY.
    const [readResult, writeResult] = await Promise.all([
      cluster.roScript("foo1", "arg"),
      cluster.wrScript("foo1", "write-script"),
    ]);

    expect(readResult).to.eql("from-replica");
    expect(writeResult).to.eql("written-on-master");

    cluster.disconnect();
  });
});

describe("autoPipelining for cluster: redirected commands", () => {
  const slotTable = [
    [0, 12181, ["127.0.0.1", 30001]],
    [12182, 16383, ["127.0.0.1", 30002]],
  ];
  const fooSlot = calculateKeySlot("foo");

  function serve(port: number, handler: (argv: string[]) => any) {
    return new MockServer(port, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }
      return handler(argv);
    });
  }

  it("recovers a moved read batched with a successful write", async () => {
    let incrsOnOldOwner = 0;
    serve(30001, (argv) => {
      if (argv[0] === "get" && argv[1] === "foo") {
        return "bar";
      }
    });
    serve(30002, (argv) => {
      if (argv[0] === "get" && argv[1] === "foo") {
        return new Error(`MOVED ${fooSlot} 127.0.0.1:30001`);
      }
      if (argv[0] === "incr") {
        incrsOnOldOwner++;
        return incrsOnOldOwner;
      }
    });

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      enableAutoPipelining: true,
    });
    try {
      await new Promise((resolve) => cluster.once("ready", resolve));
      const [read, write] = await Promise.all([
        cluster.get("foo"),
        cluster.incr("a"),
      ]);
      expect(read).to.eql("bar");
      expect(write).to.eql(1);
      expect(incrsOnOldOwner).to.eql(1);
    } finally {
      cluster.disconnect();
    }
  });

  it("does not fail an unmoved read batched with a moved one", async () => {
    serve(30001, (argv) => {
      if (argv[0] === "get" && argv[1] === "foo") {
        return "bar";
      }
    });
    serve(30002, (argv) => {
      if (argv[0] === "get" && argv[1] === "foo") {
        return new Error(`MOVED ${fooSlot} 127.0.0.1:30001`);
      }
      if (argv[0] === "get" && argv[1] === "y") {
        return "stays";
      }
    });

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      enableAutoPipelining: true,
    });
    try {
      await new Promise((resolve) => cluster.once("ready", resolve));
      const results = await Promise.allSettled([
        cluster.get("foo"),
        cluster.get("y"),
      ]);
      expect(results).to.eql([
        { status: "fulfilled", value: "bar" },
        { status: "fulfilled", value: "stays" },
      ]);
    } finally {
      cluster.disconnect();
    }
  });
});
