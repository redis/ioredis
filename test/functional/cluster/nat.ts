import * as calculateSlot from "../../../lib/utils/calculateSlot";
import MockServer from "../../helpers/mock_server";
import { expect } from "chai";
import { Cluster } from "../../../lib";
import * as sinon from "sinon";

describe("NAT", () => {
  it("works for normal case with object", (done) => {
    const slotTable = [
      [0, 1, ["192.168.1.1", 30001]],
      [2, 16383, ["192.168.1.2", 30001]],
    ];

    let cluster;
    new MockServer(30001, null, slotTable);
    new MockServer(
      30002,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          cluster.disconnect();
          done();
        }
      },
      slotTable
    );

    cluster = new Cluster(
      [
        {
          host: "127.0.0.1",
          port: 30001,
        },
      ],
      {
        natMap: {
          "192.168.1.1:30001": { host: "127.0.0.1", port: 30001 },
          "192.168.1.2:30001": { host: "127.0.0.1", port: 30002 },
        },
      }
    );

    cluster.get("foo");
  });

  it("works for normal case with function", (done) => {
    const slotTable = [
      [0, 1, ["192.168.1.1", 30001]],
      [2, 16383, ["192.168.1.2", 30001]],
    ];

    let cluster;
    new MockServer(30001, null, slotTable);
    new MockServer(
      30002,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          cluster.disconnect();
          done();
        }
      },
      slotTable
    );

    cluster = new Cluster(
      [
        {
          host: "127.0.0.1",
          port: 30001,
        },
      ],
      {
        natMap: (key) => {
          if(key === "192.168.1.1:30001") {
            return { host: "127.0.0.1", port: 30001 };
          }
          if(key === "192.168.1.2:30001") {
            return  { host: "127.0.0.1", port: 30002 };
          }
          return null;
        }
      }
    );

    cluster.get("foo");
  });

  it("works if natMap does not match all the cases", (done) => {
    const slotTable = [
      [0, 1, ["192.168.1.1", 30001]],
      [2, 16383, ["127.0.0.1", 30002]],
    ];

    let cluster;
    new MockServer(30001, null, slotTable);
    new MockServer(
      30002,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          cluster.disconnect();
          done();
        }
      },
      slotTable
    );

    cluster = new Cluster(
      [
        {
          host: "127.0.0.1",
          port: 30001,
        },
      ],
      {
        natMap: {
          "192.168.1.1:30001": { host: "127.0.0.1", port: 30001 },
        },
      }
    );

    cluster.get("foo");
  });

  it("works for moved", (done) => {
    const slotTable = [[0, 16383, ["192.168.1.1", 30001]]];

    let cluster;
    new MockServer(
      30001,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          return new Error(
            "MOVED " + calculateSlot("foo") + " 192.168.1.2:30001"
          );
        }
      },
      slotTable
    );
    new MockServer(
      30002,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          expect(cluster.slots[calculateSlot("foo")][0]).to.eql(
            "127.0.0.1:30002"
          );
          cluster.disconnect();
          done();
        }
      },
      slotTable
    );

    cluster = new Cluster(
      [
        {
          host: "127.0.0.1",
          port: 30001,
        },
      ],
      {
        natMap: {
          "192.168.1.1:30001": { host: "127.0.0.1", port: 30001 },
          "192.168.1.2:30001": { host: "127.0.0.1", port: 30002 },
        },
      }
    );

    cluster.once("ready", () => {
      // Keep the slot cache as the MOVED handler left it.
      sinon.stub(cluster, "refreshSlotsCache");
      cluster.get("foo");
    });
  });

  it("works for moved in a pipeline", (done) => {
    const slotTable = [[0, 16383, ["192.168.1.1", 30001]]];

    let cluster;
    new MockServer(
      30001,
      ([command]) => {
        // A transaction is retried as a whole by the pipeline itself.
        if (["multi", "get", "exec"].includes(command)) {
          return new Error(
            "MOVED " + calculateSlot("foo") + " 192.168.1.2:30001"
          );
        }
      },
      slotTable
    );
    new MockServer(
      30002,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          expect(cluster.slots[calculateSlot("foo")][0]).to.eql(
            "127.0.0.1:30002"
          );
          cluster.disconnect();
          done();
        }
      },
      slotTable
    );

    cluster = new Cluster([{ host: "127.0.0.1", port: 30001 }], {
      natMap: {
        "192.168.1.1:30001": { host: "127.0.0.1", port: 30001 },
        "192.168.1.2:30001": { host: "127.0.0.1", port: 30002 },
      },
    });

    cluster.once("ready", () => {
      // Keep the slot cache as the MOVED handler left it.
      sinon.stub(cluster, "refreshSlotsCache");
      cluster.pipeline().multi().get("foo").exec().exec();
    });
  });

  it("works for ask", (done) => {
    const slotTable = [[0, 16383, ["192.168.1.1", 30001]]];

    let cluster;
    let asked = false;
    new MockServer(
      30001,
      ([command, arg]) => {
        if (command === "get" && arg === "foo") {
          return new Error(
            "ASK " + calculateSlot("foo") + " 192.168.1.2:30001"
          );
        }
      },
      slotTable
    );
    new MockServer(
      30002,
      ([command, arg]) => {
        if (command === "asking") {
          asked = true;
        }
        if (command === "get" && arg === "foo") {
          if (!asked) {
            throw new Error("expected asked to be true");
          }
          cluster.disconnect();
          done();
        }
      },
      slotTable
    );

    cluster = new Cluster(
      [
        {
          host: "127.0.0.1",
          port: 30001,
        },
      ],
      {
        natMap: {
          "192.168.1.1:30001": { host: "127.0.0.1", port: 30001 },
          "192.168.1.2:30001": { host: "127.0.0.1", port: 30002 },
        },
      }
    );

    cluster.get("foo");
  });

  it("keeps options immutable", (done) => {
    const slotTable = [[0, 16383, ["192.168.1.1", 30001]]];

    new MockServer(30001, null, slotTable);

    const cluster = new Cluster(
      [
        {
          host: "127.0.0.1",
          port: 30001,
        },
      ],
      Object.freeze({
        natMap: Object.freeze({
          "192.168.1.1:30001": Object.freeze({
            host: "127.0.0.1",
            port: 30001,
          }),
        }),
      })
    );

    const reset = sinon.spy(cluster.connectionPool, "reset");

    cluster.on("ready", () => {
      expect(reset.secondCall.args[0]).to.deep.equal([
        { host: "127.0.0.1", port: 30001, readOnly: false },
      ]);
      cluster.disconnect();
      done();
    });
  });
});
