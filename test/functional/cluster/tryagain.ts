import MockServer from "../../helpers/mock_server";
import { expect } from "chai";
import { Cluster } from "../../../lib";

describe("cluster:TRYAGAIN", () => {
  it("should retry the command", (done) => {
    let cluster;
    let times = 0;
    const slotTable = [[0, 16383, ["127.0.0.1", 30001]]];
    new MockServer(30001, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }
      if (argv[0] === "get" && argv[1] === "foo") {
        if (times++ === 1) {
          process.nextTick(() => {
            cluster.disconnect();
            done();
          });
        } else {
          return new Error(
            "TRYAGAIN Multiple keys request during rehashing of slot"
          );
        }
      }
    });

    cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      retryDelayOnTryAgain: 1,
    });
    cluster.get("foo");
  });

  // The node takes the first SET and answers TRYAGAIN. The command timer keeps
  // running during the 200 ms retry delay, so the command times out at 50 ms.
  // The retry must not send it: the caller was told it failed.
  it("should not resend a command that timed out while waiting to retry", async () => {
    const slotTable = [[0, 16383, ["127.0.0.1", 30001]]];
    let sets = 0;
    new MockServer(30001, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return slotTable;
      }
      if (argv[0] === "set") {
        sets += 1;
        if (sets === 1) {
          return new Error(
            "TRYAGAIN Multiple keys request during rehashing of slot"
          );
        }
      }
    });

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      retryDelayOnTryAgain: 200,
      commandTimeoutIncludesOfflineQueue: true,
      redisOptions: { commandTimeout: 50 },
    });
    try {
      await new Promise((resolve) => cluster.once("ready", resolve));

      const error = await cluster.set("foo", "bar").then(
        () => null,
        (err: Error) => err
      );
      expect(error).to.be.an.instanceOf(Error);
      expect(error.message).to.eql("Command timed out");

      // Wait past the retry delay: a resend would reach the node by then.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(sets).to.eql(1);
    } finally {
      cluster.disconnect();
    }
  });
});
