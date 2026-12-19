import { nodeKeyToRedisOptions } from "../../../lib/cluster/util";
import { Cluster } from "../../../lib";
import Command from "../../../lib/Command";
import { WriteableStream } from "../../../lib/types";
import * as sinon from "sinon";
import { expect } from "chai";

describe("cluster", () => {
  let stub: sinon.SinonStub | undefined;
  beforeEach(() => {
    stub = sinon.stub(Cluster.prototype, "connect");
    stub.callsFake(() => Promise.resolve());
  });

  afterEach(() => {
    if (stub) stub.restore();
  });

  it("should support frozen options", () => {
    const options = Object.freeze({ maxRedirections: 1000 });
    const cluster = new Cluster([{ port: 7777 }], options);
    expect(cluster.options).to.have.property("maxRedirections", 1000);
    expect(cluster.options).to.have.property("scaleReads", "master");
    expect(cluster.options).to.have.property("subscriberNodeRole", "all");
  });

  it("should allow overriding Commander options", () => {
    const cluster = new Cluster([{ port: 7777 }], {
      showFriendlyErrorStack: true,
    });
    expect(cluster.options).to.have.property("showFriendlyErrorStack", true);
  });

  it("should support passing keyPrefix via redisOptions", () => {
    const cluster = new Cluster([{ port: 7777 }], {
      redisOptions: { keyPrefix: "prefix:" },
    });
    expect(cluster.options).to.have.property("keyPrefix", "prefix:");
  });

  it("throws when scaleReads is invalid", () => {
    expect(() => {
      // @ts-expect-error
      new Cluster([{}], { scaleReads: "invalid" });
    }).to.throw(/Invalid option scaleReads/);
  });

  it("throws when subscriberNodeRole is invalid", () => {
    expect(() => {
      // @ts-expect-error
      new Cluster([{}], { subscriberNodeRole: "invalid" });
    }).to.throw(/Invalid option subscriberNodeRole/);
  });

  it("preserves subscriberNodeRole when duplicated", () => {
    const cluster = new Cluster([{}], { subscriberNodeRole: "slave" });
    const duplicate = cluster.duplicate();

    expect(duplicate.options.subscriberNodeRole).to.eql("slave");
  });

  it("disables slotsRefreshInterval by default", () => {
    const cluster = new Cluster([{}]);
    expect(cluster.options.slotsRefreshInterval).to.eql(undefined);
  });

  describe("#nodes()", () => {
    it("throws when role is invalid", () => {
      const cluster = new Cluster([{}]);
      expect(() => {
        // @ts-expect-error
        cluster.nodes("invalid");
      }).to.throw(/Invalid role/);
    });
  });

  describe("#sendCommand", () => {
    it("does not enumerate masters for ordinary commands", () => {
      const cluster = new Cluster([]);
      const getNodes = sinon.spy(cluster["connectionPool"], "getNodes");
      const command = new Command("get", ["key"]);
      cluster.status = "ready";

      try {
        cluster.sendCommand(command);
        expect(getNodes.called).to.equal(false);
      } finally {
        command.resolve(Buffer.from("value"));
        getNodes.restore();
      }
    });

    it("routes uppercase and mixed-case read-only commands according to scaleReads", () => {
      const cluster = new Cluster([], { scaleReads: "slave" });
      cluster.status = "ready";
      const master = { sendCommand: sinon.spy() };
      const slave = { sendCommand: sinon.spy() };
      const getInstanceByKey = sinon
        .stub(cluster["connectionPool"], "getInstanceByKey")
        .callsFake((key) =>
          key === "127.0.0.1:7000" ? (master as any) : (slave as any)
        );

      const upper = new Command("GET", ["key"]);
      const mixed = new Command("Get", ["key"]);
      cluster.slots[upper.getSlot()!] = ["127.0.0.1:7000", "127.0.0.1:7001"];

      try {
        cluster.sendCommand(upper);
        cluster.sendCommand(mixed);
        expect(slave.sendCommand.callCount).to.equal(2);
        expect(master.sendCommand.called).to.equal(false);
      } finally {
        upper.resolve(Buffer.from("value"));
        mixed.resolve(Buffer.from("value"));
        getInstanceByKey.restore();
      }
    });

    it("routes uppercase SSUBSCRIBE and SUNSUBSCRIBE through shardedSubscribers", async () => {
      const cluster = new Cluster([], { shardedSubscribers: true });
      cluster.status = "ready";
      const subRedis = { sendCommand: sinon.spy() };
      const shardedSubscribers = cluster["shardedSubscribers"]!;
      const getResponsibleSubscriber = sinon
        .stub(shardedSubscribers, "getResponsibleSubscriber")
        .returns({ getInstance: () => subRedis } as any);
      const addChannels = sinon
        .stub(shardedSubscribers, "addChannels")
        .returns(1);
      const removeChannels = sinon
        .stub(shardedSubscribers, "removeChannels")
        .returns(0);
      const sunsubscribeAll = sinon
        .stub(shardedSubscribers, "sunsubscribeAll")
        .resolves(0);

      const ssub = new Command("SSUBSCRIBE", ["chan"]);
      const sunsub = new Command("SUNSUBSCRIBE", ["chan"]);
      const sunsubAll = new Command("SUNSUBSCRIBE", []);

      try {
        cluster.sendCommand(ssub);
        cluster.sendCommand(sunsub);
        const count = await cluster.sendCommand(sunsubAll);

        expect(addChannels.calledOnceWith(["chan"])).to.equal(true);
        expect(removeChannels.calledOnceWith(["chan"])).to.equal(true);
        expect(sunsubscribeAll.calledOnce).to.equal(true);
        expect(count).to.equal(0);
        expect(subRedis.sendCommand.callCount).to.equal(2);
      } finally {
        ssub.resolve(1);
        sunsub.resolve(0);
        getResponsibleSubscriber.restore();
        addChannels.restore();
        removeChannels.restore();
        sunsubscribeAll.restore();
      }
    });

    it("dispatches uppercase CLUSTER command before cluster is ready", () => {
      const cluster = new Cluster([]);
      cluster.status = "connecting";
      const node = { sendCommand: sinon.spy() };
      const getSampleInstance = sinon
        .stub(cluster["connectionPool"], "getSampleInstance")
        .returns(node as any);
      const command = new Command("CLUSTER", ["SLOTS"]);

      try {
        cluster.sendCommand(command);
        expect(node.sendCommand.calledOnceWith(command)).to.equal(true);
        expect(cluster["offlineQueue"].length).to.equal(0);
      } finally {
        command.resolve([]);
        getSampleInstance.restore();
      }
    });
  });

  describe("offline queue", () => {
    it("replays a settled pipelined command with the rest of its batch", () => {
      const cluster = new Cluster([], {
        commandTimeoutIncludesOfflineQueue: true,
        redisOptions: { commandTimeout: 1000 },
      });
      const stream = { isPipeline: true } as unknown as WriteableStream;
      const node = { slot: 0 };
      const pipelined = new Command("set", ["foo", "bar"]);
      const single = new Command("get", ["foo"]);
      pipelined.promise.catch(() => {});
      single.promise.catch(() => {});
      cluster.sendCommand(pipelined, stream, node);
      cluster.sendCommand(single);

      // Its batch is written once all of its commands are, so a pipelined
      // command is sent even when settled. A single command is skipped.
      pipelined.reject(new Error("settled while queued"));
      single.reject(new Error("settled while queued"));
      const sendCommand = sinon.stub(cluster, "sendCommand");
      cluster["executeOfflineCommands"]();

      expect(sendCommand.callCount).to.eql(1);
      expect(sendCommand.firstCall.args).to.eql([pipelined, stream, node]);
    });

    [
      {
        when: "the option is off",
        options: { redisOptions: { commandTimeout: 1000 } },
      },
      {
        when: "commandTimeout is not set",
        options: { commandTimeoutIncludesOfflineQueue: true },
      },
    ].forEach(({ when, options }) => {
      it(`replays a settled command when ${when}`, () => {
        const cluster = new Cluster([], options);
        const command = new Command("blpop", ["foo", "1"]);
        cluster.sendCommand(command);

        // Like a BLPOP that resolved through its blocking timeout while
        // queued after its node disconnected. Nothing timed out in the
        // queue, so it is resent as with the option off.
        command.resolve(null);
        const sendCommand = sinon.stub(cluster, "sendCommand");
        cluster["executeOfflineCommands"]();

        expect(sendCommand.callCount).to.eql(1);
        expect(sendCommand.firstCall.args[0]).to.equal(command);
      });
    });

    [false, true].forEach((shardedSubscribers) => {
      it(`does not time out queued subscribe and unsubscribe commands ${
        shardedSubscribers ? "with" : "without"
      } shardedSubscribers`, () => {
        const cluster = new Cluster([], {
          shardedSubscribers,
          commandTimeoutIncludesOfflineQueue: true,
          redisOptions: { commandTimeout: 1000 },
        });
        const clock = sinon.useFakeTimers();
        try {
          const queue = (name: string) => {
            const command = new Command(name, ["foo"]);
            command.promise.catch(() => {});
            cluster.sendCommand(command);
            return command;
          };
          const get = queue("get");
          const subscribes = [
            "subscribe",
            "psubscribe",
            "ssubscribe",
            "unsubscribe",
            "punsubscribe",
            "sunsubscribe",
          ].map((name) => queue(name));

          clock.tick(1000);

          expect(get.isSettled).to.eql(true);
          subscribes.forEach((command) => {
            expect(command.isSettled, command.name).to.eql(false);
          });
        } finally {
          clock.restore();
        }
      });
    });
  });

  describe("natMapper", () => {
    it("returns the original nodeKey if no NAT mapping is provided", () => {
      const cluster = new Cluster([]);
      const nodeKey = { host: "127.0.0.1", port: 6379 };
      const result = cluster["natMapper"](nodeKey);

      expect(result).to.eql(nodeKey);
    });

    it("maps external IP to internal IP using NAT mapping object", () => {
      const natMap = { "203.0.113.1:6379": { host: "127.0.0.1", port: 30000 } };
      const cluster = new Cluster([], { natMap });
      const nodeKey = "203.0.113.1:6379";
      const result = cluster["natMapper"](nodeKey);
      expect(result).to.eql({ host: "127.0.0.1", port: 30000 });
    });

    it("maps external IP to internal IP using NAT mapping function", () => {
      const natMap = (key) => {
        if (key === "203.0.113.1:6379") {
          return { host: "127.0.0.1", port: 30000 };
        }
        return null;
      };
      const cluster = new Cluster([], { natMap });
      const nodeKey = "203.0.113.1:6379";
      const result = cluster["natMapper"](nodeKey);
      expect(result).to.eql({ host: "127.0.0.1", port: 30000 });
    });

    it("returns the original nodeKey if NAT mapping is invalid", () => {
      const natMap = { "invalid:key": { host: "127.0.0.1", port: 30000 } };
      const cluster = new Cluster([], { natMap });
      const nodeKey = "203.0.113.1:6379";
      const result = cluster["natMapper"](nodeKey);
      expect(result).to.eql({ host: "203.0.113.1", port: 6379 });
    });
  });
});

describe("nodeKeyToRedisOptions()", () => {
  it("returns correct result", () => {
    expect(nodeKeyToRedisOptions("127.0.0.1:6379")).to.eql({
      port: 6379,
      host: "127.0.0.1",
    });
    expect(nodeKeyToRedisOptions("192.168.1.1:30001")).to.eql({
      port: 30001,
      host: "192.168.1.1",
    });
    expect(nodeKeyToRedisOptions("::0:6379")).to.eql({
      port: 6379,
      host: "::0",
    });
    expect(nodeKeyToRedisOptions("0:0:6379")).to.eql({
      port: 6379,
      host: "0:0",
    });
  });
});
