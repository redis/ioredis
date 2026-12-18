import MockServer from "../../helpers/mock_server";
import { Cluster } from "../../../lib";
import { expect, use } from "chai";

use(require("chai-as-promised"));

describe("cluster:dnsLookup", () => {
  it("resolve hostnames to IPs", (done) => {
    const slotTable = [
      [0, 1000, ["127.0.0.1", 30001]],
      [1001, 16383, ["127.0.0.1", 30002]],
    ];
    new MockServer(30001, () => {}, slotTable);
    new MockServer(30002, () => {}, slotTable);

    const cluster = new Cluster([{ host: "localhost", port: "30001" }]);
    cluster.on("ready", () => {
      const nodes = cluster.nodes("master");
      expect(nodes.length).to.eql(2);
      expect(nodes[0].options.host).to.eql("127.0.0.1");
      expect(nodes[1].options.host).to.eql("127.0.0.1");
      cluster.disconnect();
      done();
    });
  });

  it("support customize dnsLookup function", (done) => {
    let dnsLookupCalledCount = 0;
    const slotTable = [
      [0, 1000, ["127.0.0.1", 30001]],
      [1001, 16383, ["127.0.0.1", 30002]],
    ];
    new MockServer(30001, (argv, c) => {}, slotTable);
    new MockServer(30002, (argv, c) => {}, slotTable);

    const cluster = new Cluster([{ host: "a.com", port: "30001" }], {
      dnsLookup(hostname, callback) {
        dnsLookupCalledCount += 1;
        if (hostname === "a.com") {
          callback(null, "127.0.0.1");
        } else {
          callback(new Error("Unknown hostname"));
        }
      },
    });
    cluster.on("ready", () => {
      const nodes = cluster.nodes("master");
      expect(nodes.length).to.eql(2);
      expect(nodes[0].options.host).to.eql("127.0.0.1");
      expect(nodes[1].options.host).to.eql("127.0.0.1");
      expect(dnsLookupCalledCount).to.eql(1);
      cluster.disconnect();
      done();
    });
  });

  it("reconnects when dns lookup fails", (done) => {
    const slotTable = [
      [0, 1000, ["127.0.0.1", 30001]],
      [1001, 16383, ["127.0.0.1", 30002]],
    ];
    new MockServer(30001, (argv, c) => {}, slotTable);
    new MockServer(30002, (argv, c) => {}, slotTable);

    let retried = false;
    const cluster = new Cluster([{ host: "localhost", port: "30001" }], {
      dnsLookup(_, callback) {
        if (retried) {
          callback(null, "127.0.0.1");
        } else {
          callback(new Error("Random Exception"));
        }
      },
      clusterRetryStrategy: function (_, reason) {
        expect(reason.message).to.eql("Random Exception");
        expect(retried).to.eql(false);
        retried = true;
        return 0;
      },
    });
    cluster.on("ready", () => {
      cluster.disconnect();
      done();
    });
  });

  it("reconnects when dns lookup thrown an error", (done) => {
    const slotTable = [
      [0, 1000, ["127.0.0.1", 30001]],
      [1001, 16383, ["127.0.0.1", 30002]],
    ];
    new MockServer(30001, (argv, c) => {}, slotTable);
    new MockServer(30002, (argv, c) => {}, slotTable);

    let retried = false;
    const cluster = new Cluster([{ host: "localhost", port: "30001" }], {
      dnsLookup(_, callback) {
        if (retried) {
          callback(null, "127.0.0.1");
        } else {
          throw new Error("Random Exception");
        }
      },
      clusterRetryStrategy: function (_, reason) {
        expect(reason.message).to.eql("Random Exception");
        expect(retried).to.eql(false);
        retried = true;
        return 0;
      },
    });
    cluster.on("ready", () => {
      cluster.disconnect();
      done();
    });
  });

  ["disconnect", "quit"].forEach((method) => {
    it(`ends when ${method}() is called while resolving the startup nodes`, async () => {
      const slotTable = [[0, 16383, ["127.0.0.1", 30001]]];
      new MockServer(30001, () => {}, slotTable);

      let resolveLookup: () => void;
      const cluster = new Cluster([{ host: "a.com", port: "30001" }], {
        dnsLookup(_, callback) {
          resolveLookup = () => callback(null, "127.0.0.1");
        },
      });
      const pending = cluster.get("foo");
      const pendingPipeline = cluster.pipeline().get("foo").exec();
      const end = new Promise((resolve) => cluster.once("end", resolve));

      await new Promise((resolve) => setImmediate(resolve));
      cluster[method]();
      resolveLookup();

      await end;
      expect(cluster.status).to.eql("end");
      await expect(pending).to.be.rejectedWith(
        "None of startup nodes is available"
      );
      await expect(pendingPipeline).to.be.rejectedWith(
        "None of startup nodes is available"
      );
    });
  });

  describe("disconnect() while connect() processes the startup nodes", () => {
    const NO_NODE = "None of startup nodes is available";
    const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

    function createCluster() {
      const lookups: Array<(error?: Error) => void> = [];
      const cluster = new Cluster([{ host: "a.com", port: 30001 }], {
        lazyConnect: true,
        enableAutoPipelining: true,
        // Keep SET out of the auto pipeline so that it waits in the offline
        // queue, while GET waits for the slots as an auto-pipelined command.
        autoPipeliningIgnoredCommands: ["set"],
        clusterRetryStrategy: null,
        dnsLookup(_, callback) {
          lookups.push((error) =>
            error ? callback(error, undefined) : callback(null, "127.0.0.1")
          );
        },
      });
      const events: string[] = [];
      for (const event of ["close", "end", "+node"]) {
        cluster.on(event, () => events.push(event));
      }
      return { cluster, lookups, events };
    }

    // Queues one command of each kind that waits for the startup nodes and
    // records every time one of them settles.
    function queueCommands(cluster: Cluster) {
      const settled: string[] = [];
      const record = (kind: string) => (err: Error | null) => {
        settled.push(`${kind}: ${err && err.message}`);
      };
      cluster.set("foo", "bar", record("offline queue"));
      cluster.get("foo", record("auto pipeline"));
      cluster.pipeline().get("foo").exec(record("pipeline"));
      return settled;
    }

    for (const pause of [0, 1, 2, 3, "setImmediate"] as const) {
      it(`rejects waiting commands before the lookup returns (pause: ${pause})`, async () => {
        const { cluster, lookups, events } = createCluster();
        const connecting = cluster.connect();
        const settled = queueCommands(cluster);
        // A number of promise jobs, or a full turn of the event loop.
        if (pause === "setImmediate") await nextTurn();
        else for (let i = 0; i < pause; i++) await null;

        cluster.disconnect();
        await nextTurn();
        expect(settled).to.have.members([
          `offline queue: ${NO_NODE}`,
          `auto pipeline: ${NO_NODE}`,
          `pipeline: ${NO_NODE}`,
        ]);
        // The cluster itself still ends only once the lookup returns.
        expect(cluster.status).to.eql("disconnecting");
        expect(events).to.eql([]);

        lookups[0]();
        await expect(connecting).to.be.rejectedWith("Connection is aborted");
        await nextTurn();
        expect(cluster.status).to.eql("end");
        expect(events).to.eql(["close", "end"]);
        expect(settled).to.have.lengthOf(3);
      });
    }

    it("leaves waiting commands alone once the startup nodes are processed", async () => {
      // The ready check never completes, so SET waits in the offline queue.
      new MockServer(
        30001,
        (argv, c, flags) => {
          if (argv[0] === "cluster" && argv[1].toLowerCase() === "info") {
            flags.hang = true;
          }
        },
        [[0, 16383, ["127.0.0.1", 30001]]]
      );
      const cluster = new Cluster([{ host: "127.0.0.1", port: 30001 }], {
        lazyConnect: true,
      });
      cluster.connect().catch(() => {});
      await new Promise((resolve) => cluster.once("connect", resolve));
      const order: string[] = [];
      cluster.on("close", () => order.push("close"));
      const offline = cluster.set("foo", "bar").catch(() => {
        order.push("offline rejected");
      });

      cluster.disconnect();
      await offline;
      // Rejected by the usual closing path, as before.
      expect(order).to.eql(["close", "offline rejected"]);
    });

    it("settles waiting commands only once when the lookup then fails", async () => {
      const { cluster, lookups, events } = createCluster();
      const connecting = cluster.connect();
      const settled = queueCommands(cluster);
      cluster.disconnect();
      await nextTurn();
      expect(settled).to.have.lengthOf(3);

      lookups[0](new Error("lookup failed"));
      await expect(connecting).to.be.rejectedWith("lookup failed");
      await nextTurn();
      expect(cluster.status).to.eql("end");
      expect(events).to.eql(["close", "end"]);
      expect(settled).to.have.lengthOf(3);
    });
  });
});
