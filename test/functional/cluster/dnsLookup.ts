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

  [
    {
      title: "the default clusterRetryStrategy",
      options: {},
    },
    {
      title: "a clusterRetryStrategy that returns null",
      options: { clusterRetryStrategy: () => null },
    },
  ].forEach(({ title, options }) => {
    it(`ignores a stale lookup failure after reconnecting (${title})`, async () => {
      const slotTable = [[0, 16383, ["127.0.0.1", 30001]]];
      new MockServer(
        30001,
        (argv) => (argv[0] === "get" ? "bar" : undefined),
        slotTable
      );

      const lookups: Array<(err: Error | null, address?: string) => void> = [];
      const cluster = new Cluster([{ host: "a.com", port: "30001" }], {
        lazyConnect: true,
        dnsLookup(_, callback) {
          lookups.push(callback);
        },
        ...options,
      });
      const events: string[] = [];
      ["close", "reconnecting", "end"].forEach((event) => {
        cluster.on(event, () => events.push(event));
      });

      try {
        // The first attempt is superseded while its lookup is still pending.
        const first = expect(cluster.connect()).to.be.rejectedWith(
          "stale lookup failure"
        );
        cluster.disconnect();
        const second = cluster.connect();
        expect(lookups.length).to.eql(2);

        lookups[1](null, "127.0.0.1");
        await second;
        expect(cluster.status).to.eql("ready");

        // The lookup of the first attempt fails late: only its own promise
        // rejects, the ready connection must stay untouched.
        lookups[0](new Error("stale lookup failure"));
        await first;
        // Status events are emitted on the next tick.
        await new Promise((resolve) => setImmediate(resolve));

        expect(events).to.eql([]);
        expect(cluster.status).to.eql("ready");
        expect(lookups.length).to.eql(2);
        expect(await cluster.get("foo")).to.eql("bar");
      } finally {
        cluster.disconnect();
      }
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
});
