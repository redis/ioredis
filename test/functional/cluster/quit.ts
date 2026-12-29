import MockServer from "../../helpers/mock_server";
import { expect } from "chai";
import { Cluster } from "../../../lib";

describe("cluster:quit", () => {
  it("quit successfully when server is disconnecting", (done) => {
    const slotTable = [
      [0, 1000, ["127.0.0.1", 30001]],
      [1001, 16383, ["127.0.0.1", 30002]],
    ];
    const server = new MockServer(
      30001,
      (argv, c) => {
        if (argv[0] === "quit") {
          c.destroy();
        }
      },
      slotTable
    );
    new MockServer(
      30002,
      (argv, c) => {
        if (argv[0] === "quit") {
          c.destroy();
        }
      },
      slotTable
    );

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }]);
    cluster.on("ready", () => {
      server.disconnect();
      cluster.quit((err, res) => {
        expect(err).to.eql(null);
        expect(res).to.eql("OK");
        cluster.disconnect();
        done();
      });
    });
  });

  it("failed when quit returns error", (done) => {
    const ERROR_MESSAGE = "quit random error";
    const slotTable = [
      [0, 16381, ["127.0.0.1", 30001]],
      [16382, 16383, ["127.0.0.1", 30002]],
    ];
    new MockServer(
      30001,
      function (argv, c) {
        if (argv[0] === "quit") {
          return new Error(ERROR_MESSAGE);
        }
      },
      slotTable
    );
    new MockServer(
      30002,
      function (argv, c) {
        if (argv[0] === "quit") {
          c.destroy();
        }
      },
      slotTable
    );

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }]);
    cluster.get("foo", () => {
      cluster.quit((err) => {
        expect(err.message).to.eql(ERROR_MESSAGE);
        cluster.disconnect();
        done();
      });
    });
  });

  for (const method of ["quit", "disconnect"] as const) {
    it(`does not become ready when ${method}() is called during the ready check`, async () => {
      const slotTable = [[0, 16383, ["127.0.0.1", 30001]]];
      new MockServer(
        30001,
        (argv, c) => {
          if (argv[0] === "quit") {
            c.destroy();
          }
        },
        slotTable
      );

      const cluster = new Cluster([{ host: "127.0.0.1", port: 30001 }], {
        lazyConnect: true,
        slotsRefreshInterval: 1000,
      });
      const events: string[] = [];
      for (const event of ["connect", "ready", "close", "end"]) {
        cluster.on(event, () => events.push(event));
      }
      const ended = new Promise((resolve) => cluster.once("end", resolve));
      cluster.once("connect", () => cluster[method]());

      const error = await cluster.connect().catch((err) => err);
      expect(error.message).to.eql("Connection is aborted");
      await ended;
      expect(events).to.eql(["connect", "close", "end"]);
      // a timer would keep the process alive
      expect(cluster["slotsTimer"]).to.be.oneOf([null, undefined]);
    });
  }
});
