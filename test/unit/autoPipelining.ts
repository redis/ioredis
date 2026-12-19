import { expect } from "chai";
import * as sinon from "sinon";
import Command from "../../lib/Command";
import Pipeline from "../../lib/Pipeline";
import Redis from "../../lib/Redis";
import Cluster from "../../lib/cluster";
import {
  getFirstValueInFlattenedArray,
  shouldUseAutoPipelining,
} from "../../lib/autoPipelining";
import MockServer from "../helpers/mock_server";

describe("autoPipelining", function () {
  const expectGetFirstValueIs = (values, expected) => {
    expect(getFirstValueInFlattenedArray(values)).to.eql(expected);
  };

  it("should keep subscriber-mode commands out of auto pipelines", function () {
    const client = {
      options: {
        enableAutoPipelining: true,
        autoPipeliningIgnoredCommands: [],
      },
      isPipeline: false,
    };
    for (const name of [
      "subscribe",
      "psubscribe",
      "unsubscribe",
      "punsubscribe",
      "ssubscribe",
      "sunsubscribe",
    ]) {
      expect(
        shouldUseAutoPipelining(client, name, name),
        `${name} must bypass auto pipelines`
      ).to.equal(false);
    }
  });

  it("should be able to efficiently get array args", function () {
    expectGetFirstValueIs([], undefined);
    expectGetFirstValueIs([null, "key"], null);
    expectGetFirstValueIs(["key", "value"], "key");
    expectGetFirstValueIs([[], "key"], "key");
    expectGetFirstValueIs([["key"]], "key");
    expectGetFirstValueIs([[["key"]]], ["key"]);
    expectGetFirstValueIs([0, 1, 2, 3, 4], 0);
    expectGetFirstValueIs([[true]], true);
    expectGetFirstValueIs([Buffer.from("test")], Buffer.from("test"));
    expectGetFirstValueIs([{}], {});
    // lodash.isArguments is true for this legacy js way to get argument lists
    const createArguments = function () {
      return arguments;
    };
    // @ts-expect-error
    expectGetFirstValueIs([createArguments(), createArguments("key")], "key");
    // @ts-expect-error
    expectGetFirstValueIs([createArguments("")], "");
  });

  it("should preserve the command name and buffer reply for callBuffer", async () => {
    new MockServer(30000, ([command, value]) => {
      if (command === "echo") {
        return value;
      }
    });
    const redis = new Redis(30000, {
      enableAutoPipelining: true,
      enableReadyCheck: false,
    });

    try {
      const replies = Promise.all([
        redis.call("echo", "text"),
        redis.callBuffer("echo", "binary"),
      ]);
      expect(redis.autoPipelineQueueSize).to.equal(2);
      expect(await replies).to.eql(["text", Buffer.from("binary")]);
    } finally {
      redis.disconnect();
    }
  });

  it("should not misalign replies after a synchronous enqueue failure", async () => {
    const received: string[] = [];
    new MockServer(30000, (argv) => {
      if (argv[0] === "get") {
        received.push(argv[1]);
        return argv[1];
      }
    });
    const redis = new Redis(30000, {
      enableAutoPipelining: true,
      enableReadyCheck: false,
    });
    const enqueueError = new Error("cannot enqueue this command");
    const sendCommand = Pipeline.prototype.sendCommand;
    const stub = sinon
      .stub(Pipeline.prototype, "sendCommand")
      .callsFake(function (this: Pipeline, command: Command) {
        if (command.name === "get" && command.args[0] === "rejected") {
          throw enqueueError;
        }
        return sendCommand.call(this, command);
      });

    try {
      const results = await Promise.allSettled([
        redis.get("before"),
        redis.get("rejected"),
        redis.get("after"),
      ]);

      expect(results).to.eql([
        { status: "fulfilled", value: "before" },
        { status: "rejected", reason: enqueueError },
        { status: "fulfilled", value: "after" },
      ]);
      expect(received).to.eql(["before", "after"]);
    } finally {
      stub.restore();
      redis.disconnect();
    }
  });

  it("should keep two uncached slots in separate pipelines", async function () {
    const redis = new Redis(30000, {
      enableAutoPipelining: true,
      lazyConnect: true,
    });
    // A cluster whose slot cache is populated but holds no node group for any
    // slot: the state `client.slots[slot]` used to be indexed without a check.
    Object.defineProperty(redis, "isCluster", { value: true });
    (redis as any).slots = new Array(16384);
    (redis as any)._groupsBySlot = new Array(16384);
    // Only the buckets are read here; the pipelines themselves are not run.
    const exec = sinon.stub(Pipeline.prototype, "exec").callsFake(function () {
      return Promise.resolve([]);
    });

    try {
      (redis as any).get("a").catch(() => {});
      (redis as any).get("b").catch(() => {});
      // Two slots with no node group must not land in one pipeline: Pipeline
      // compares their two empty allocation groups as equal and would send
      // both commands to the first key's node.
      expect([...(redis as any)._autoPipelines.keys()]).to.have.lengthOf(2);
      // Let the pipelines scheduled above run while exec is still stubbed.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      exec.restore();
      redis.disconnect();
    }
  });

  it("should enqueue builtins added after a pipeline was created", async () => {
    const received: string[] = [];
    new MockServer(30000, (argv) => {
      if (argv[0] === "get" || argv[0] === "lateget") {
        received.push(argv[1]);
        return argv[1] === "rejected"
          ? new Error("ERR command rejected")
          : argv[1];
      }
    });
    const redis = new Redis(30000, {
      enableAutoPipelining: true,
      enableReadyCheck: false,
    });

    try {
      const before = redis.get("before");
      redis.addBuiltinCommand("lateget");
      // @ts-expect-error
      const stringResult = redis.lateget("string");
      // @ts-expect-error
      const bufferResult = redis.lategetBuffer("buffer");
      // @ts-expect-error
      const rejected = redis
        .lateget("rejected")
        .catch((err: Error) => err.message);

      expect(
        await Promise.all([
          before,
          stringResult,
          bufferResult,
          rejected,
          redis.get("after"),
        ])
      ).to.eql([
        "before",
        "string",
        Buffer.from("buffer"),
        "ERR command rejected",
        "after",
      ]);
      expect(received).to.eql([
        "before",
        "string",
        "buffer",
        "rejected",
        "after",
      ]);
    } finally {
      redis.disconnect();
    }
  });

  it("should route uppercase GET to replica and SET to master in cluster auto-pipelining with scaleReads", async () => {
    const cluster = new Cluster([], {
      lazyConnect: true,
      scaleReads: "slave",
      enableAutoPipelining: true,
    });
    cluster.status = "ready";
    const master = {
      sendCommand: sinon.spy((cmd: Command) => cmd.resolve("OK")),
      stream: { write: sinon.spy() },
    };
    const slave = {
      sendCommand: sinon.spy((cmd: Command) => cmd.resolve("value")),
      stream: { write: sinon.spy() },
    };
    const getInstanceByKey = sinon
      .stub(cluster["connectionPool"], "getInstanceByKey")
      .callsFake((key) =>
        key === "127.0.0.1:7000" ? (master as any) : (slave as any)
      );

    const slot = new Command("GET", ["k"]).getSlot()!;
    cluster.slots[slot] = ["127.0.0.1:7000", "127.0.0.1:7001"];

    try {
      const getPromise = cluster.call("GET", "k");
      const setPromise = cluster.call("SET", "k", "v");

      expect([...(cluster as any)._autoPipelines.keys()]).to.have.members([
        "127.0.0.1:7000,127.0.0.1:7001:read",
        "127.0.0.1:7000,127.0.0.1:7001:write",
      ]);

      await Promise.all([getPromise, setPromise]);

      expect(slave.sendCommand.callCount).to.equal(1);
      expect(slave.sendCommand.firstCall.args[0].name).to.equal("GET");
      expect(master.sendCommand.callCount).to.equal(1);
      expect(master.sendCommand.firstCall.args[0].name).to.equal("SET");
    } finally {
      getInstanceByKey.restore();
      cluster.disconnect();
    }
  });
});
