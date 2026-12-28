import rDebug = require("debug");
import * as sinon from "sinon";
import { once } from "node:events";
import MockServer from "../helpers/mock_server";
import { expect } from "chai";
import Command from "../../lib/Command";
import HimportCoordinator, * as HimportCoordinatorModule from "../../lib/himport/HimportCoordinator";
import Redis from "../../lib/Redis";
import { DEFAULT_REDIS_OPTIONS } from "../../lib/redis/RedisOptions";

describe("Redis", () => {
  describe("constructor", () => {
    it("should parse options correctly", () => {
      const stub = sinon
        .stub(Redis.prototype, "connect")
        .returns(Promise.resolve());

      let option;
      try {
        option = getOption();
        expect(option).to.have.property("port", 6379);
        expect(option).to.have.property("host", "localhost");
        expect(option).to.have.property("family", 0);
        expect(option).to.have.property("keepAlive", 30000);
        expect(option).to.have.property("maintNotifications", "auto");
        expect(option).to.have.property("maintEndpointType", "auto");
        expect(option).to.have.property("maintRelaxedCommandTimeout", 10000);
        expect(option).to.have.property("maintRelaxedSocketTimeout", 10000);

        option = getOption({ keepAlive: 1234 });
        expect(option).to.have.property("keepAlive", 1234);

        option = getOption(6380);
        expect(option).to.have.property("port", 6380);
        expect(option).to.have.property("host", "localhost");

        option = getOption("6380");
        expect(option).to.have.property("port", 6380);

        option = getOption(6381, "192.168.1.1");
        expect(option).to.have.property("port", 6381);
        expect(option).to.have.property("host", "192.168.1.1");

        option = getOption(6381, "192.168.1.1", {
          password: "123",
          db: 2,
        });
        expect(option).to.have.property("port", 6381);
        expect(option).to.have.property("host", "192.168.1.1");
        expect(option).to.have.property("password", "123");
        expect(option).to.have.property("db", 2);

        option = getOption("redis://:authpassword@127.0.0.1:6380/4");
        expect(option).to.have.property("port", 6380);
        expect(option).to.have.property("host", "127.0.0.1");
        expect(option).to.have.property("password", "authpassword");
        expect(option).to.have.property("db", 4);

        option = getOption("redis://:1+1@127.0.0.1:6380");
        expect(option).to.have.property("password", "1+1");

        option = getOption(
          `redis://127.0.0.1:6380/?password=${encodeURIComponent("1+1")}`
        );
        expect(option).to.have.property("password", "1+1");

        option = getOption("redis://127.0.0.1/");
        expect(option).to.have.property("db", 0);

        option = getOption("/tmp/redis.sock");
        expect(option).to.have.property("path", "/tmp/redis.sock");

        option = getOption({
          port: 6380,
          host: "192.168.1.1",
        });
        expect(option).to.have.property("port", 6380);
        expect(option).to.have.property("host", "192.168.1.1");

        option = getOption({
          path: "/tmp/redis.sock",
        });
        expect(option).to.have.property("path", "/tmp/redis.sock");

        option = getOption({
          port: "6380",
        });
        expect(option).to.have.property("port", 6380);

        option = getOption({
          showFriendlyErrorStack: true,
        });
        expect(option).to.have.property("showFriendlyErrorStack", true);

        option = getOption(6380, {
          host: "192.168.1.1",
        });
        expect(option).to.have.property("port", 6380);
        expect(option).to.have.property("host", "192.168.1.1");

        option = getOption("6380", {
          host: "192.168.1.1",
        });
        expect(option).to.have.property("port", 6380);

        option = getOption("rediss://host");
        expect(option).to.have.property("tls", true);

        // URL schemes are case-insensitive, and parseURL accepts them as such.
        option = getOption("REDISS://host");
        expect(option).to.have.property("tls", true);

        option = getOption("rediss://example.test", {
          tls: { hostname: "example.test" },
        });
        expect(option.tls).to.deep.equal({ hostname: "example.test" });

        option = getOption("redis://localhost?family=6");
        expect(option).to.have.property("family", 6);
      } catch (err) {
        stub.restore();
        throw err;
      }
      stub.restore();

      function getOption(...args) {
        // @ts-expect-error
        const redis = new Redis(...args);
        return redis.options;
      }
    });

    it("should throw when arguments is invalid", () => {
      expect(() => {
        // @ts-expect-error
        new Redis(() => {});
      }).to.throw(Error);
    });
  });

  describe(".createClient", () => {
    it("should redirect to constructor", () => {
      const redis = Redis.createClient({ name: "pass", lazyConnect: true });
      expect(redis.options).to.have.property("name", "pass");
      expect(redis.options).to.have.property("lazyConnect", true);
    });
  });

  describe("default retryStrategy", () => {
    afterEach(() => {
      sinon.restore();
    });

    it("uses exponential backoff capped at 5000ms", () => {
      const retryStrategy = DEFAULT_REDIS_OPTIONS.retryStrategy;
      expect(retryStrategy).to.be.a("function");
      if (typeof retryStrategy !== "function") {
        throw new Error("Expected the default retryStrategy to be a function");
      }

      sinon.stub(Math, "random").returns(0);

      expect(retryStrategy(1)).to.eql(50);
      expect(retryStrategy(2)).to.eql(100);
      expect(retryStrategy(3)).to.eql(200);
      expect(retryStrategy(6)).to.eql(1600);
      expect(retryStrategy(7)).to.eql(3200);
      expect(retryStrategy(8)).to.eql(5000);
      expect(retryStrategy(20)).to.eql(5000);
    });

    it("adds up to 199ms of random jitter", () => {
      const retryStrategy = DEFAULT_REDIS_OPTIONS.retryStrategy;
      expect(retryStrategy).to.be.a("function");
      if (typeof retryStrategy !== "function") {
        throw new Error("Expected the default retryStrategy to be a function");
      }

      sinon.stub(Math, "random").returns(0.999);

      expect(retryStrategy(1)).to.eql(249);
      expect(retryStrategy(8)).to.eql(5199);
    });
  });

  it("keeps a connectStarted script callable across reconnects without metrics", async () => {
    new MockServer(32132, ([cmd]) => {
      if (cmd === "eval") return 1;
    });
    const redis = new Redis({
      port: 32132,
      lazyConnect: true,
      scripts: { connectStarted: { numberOfKeys: 0, lua: "return 1" } },
    }) as Redis & { connectStarted(): Promise<number> };
    try {
      await redis.connect();
      expect(await redis.connectStarted()).to.equal(1);
      redis.disconnect();
      await once(redis, "end");
      await redis.connect();
      expect(await redis.connectStarted()).to.equal(1);
    } finally {
      redis.disconnect();
    }
  });

  describe("#end", () => {
    it("should redirect to #disconnect", (done) => {
      const redis = new Redis({ lazyConnect: true });
      const stub = sinon.stub(redis, "disconnect").callsFake(() => {
        stub.restore();
        done();
      });
      redis.end();
    });
  });

  describe("#sendCommand", () => {
    it("bypasses HIMPORT interception when no coordinator is attached", () => {
      const intercept = sinon.spy(
        HimportCoordinatorModule,
        "interceptHimportCommand"
      );
      const redis = new Redis({ lazyConnect: true });
      const connect = sinon.stub(redis, "connect").resolves();
      const command = new Command("get", ["key"]);
      redis.condition = {
        select: 0,
        subscriber: false,
        protocol: 2,
        replyMapping: "legacy",
        handshake: false,
      };

      try {
        redis.sendCommand(command);
        expect(intercept.called).to.equal(false);
      } finally {
        command.resolve(Buffer.from("value"));
        connect.restore();
        intercept.restore();
      }
    });

    it("enables HIMPORT interception when a coordinator is attached externally", () => {
      const intercept = sinon.spy(
        HimportCoordinatorModule,
        "interceptHimportCommand"
      );
      const redis = new Redis({ lazyConnect: true });
      const connect = sinon.stub(redis, "connect").resolves();
      const coordinator = new HimportCoordinator([
        { name: "fieldset", fields: ["field"] },
      ]);
      const first = new Command("get", ["key"]);
      const second = new Command("get", ["key"]);
      redis.condition = {
        select: 0,
        subscriber: false,
        protocol: 2,
        replyMapping: "legacy",
        handshake: false,
      };

      try {
        HimportCoordinatorModule.bindHimportCoordinator(
          redis,
          coordinator,
          "master"
        );
        redis.sendCommand(first);
        expect(intercept.callCount).to.equal(1);

        HimportCoordinatorModule.unbindHimportCoordinator(redis);
        redis.sendCommand(second);
        expect(intercept.callCount).to.equal(1);
      } finally {
        first.resolve(Buffer.from("value"));
        second.resolve(Buffer.from("value"));
        HimportCoordinatorModule.unbindHimportCoordinator(redis);
        connect.restore();
        intercept.restore();
      }
    });
  });

  describe("debug log of sent commands", () => {
    let logs: string[];
    let originalLog: typeof rDebug.log;
    let originalNamespaces: string;

    beforeEach(() => {
      logs = [];
      originalLog = rDebug.log;
      rDebug.log = (...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      };
      // enable() also writes process.env.DEBUG, so keep the previous namespaces
      originalNamespaces = rDebug.disable();
      rDebug.enable("ioredis:redis");
    });

    afterEach(() => {
      rDebug.log = originalLog;
      rDebug.enable(originalNamespaces);
    });

    const sendCommands = (redis: Redis) => {
      const commands = [
        new Command("auth", ["app", "auth-secret"]),
        new Command("hello", ["3", "AUTH", "app", "hello-secret"]),
        new Command("config", ["SET", "requirepass", "config-secret"]),
        new Command("get", ["visible-key"]),
      ];
      commands.forEach((command) => {
        command.promise.catch(() => {});
        redis.sendCommand(command);
      });
    };

    const expectRedacted = () => {
      const output = logs.join("\n");
      expect(output).to.not.match(/auth-secret|hello-secret|config-secret/);
      expect(output).to.include("[REDACTED]");
      expect(output).to.include("visible-key");
    };

    it("redacts credentials of queued commands", () => {
      const redis = new Redis({ lazyConnect: true });
      const connect = sinon.stub(redis, "connect").resolves();
      redis.condition = {
        select: 0,
        subscriber: false,
        protocol: 2,
        replyMapping: "legacy",
        handshake: false,
        watching: false,
      };

      try {
        sendCommands(redis);
        expect(logs.some((line) => line.includes("queue command"))).to.equal(
          true
        );
        expectRedacted();
      } finally {
        connect.restore();
      }
    });

    it("redacts credentials of written commands", () => {
      const redis = new Redis({ lazyConnect: true });
      const connect = sinon.stub(redis, "connect").resolves();
      redis.status = "ready";
      redis.condition = {
        select: 0,
        subscriber: false,
        protocol: 2,
        replyMapping: "legacy",
        handshake: false,
        watching: false,
      };
      // @ts-expect-error a stand-in for the socket
      redis.stream = { writable: true, write: sinon.spy() };

      try {
        sendCommands(redis);
        expect(logs.some((line) => line.includes("write command"))).to.equal(
          true
        );
        expectRedacted();
      } finally {
        connect.restore();
      }
    });
  });

  describe("#flushQueue", () => {
    it("should flush all queues by default", () => {
      const flushQueue = Redis.prototype.flushQueue;
      const redis = {
        offlineQueue: [{ command: { reject: () => {} } }],
        commandQueue: [{ command: { reject: () => {} } }],
      };
      const offline = sinon.mock(redis.offlineQueue[0].command);
      const command = sinon.mock(redis.commandQueue[0].command);
      offline.expects("reject").once();
      command.expects("reject").once();
      flushQueue.call(redis);
      offline.verify();
      command.verify();
    });

    it("should be able to ignore a queue", () => {
      const flushQueue = Redis.prototype.flushQueue;
      const redis = {
        offlineQueue: [{ command: { reject: () => {} } }],
        commandQueue: [{ command: { reject: () => {} } }],
      };
      const offline = sinon.mock(redis.offlineQueue[0].command);
      const command = sinon.mock(redis.commandQueue[0].command);
      offline.expects("reject").once();
      command.expects("reject").never();
      flushQueue.call(redis, new Error(), { commandQueue: false });
      offline.verify();
      command.verify();
    });
  });

  describe("#handleReconnection", () => {
    it("emits an error when the db-restoring select fails on reconnectOnError", async () => {
      const redis = new Redis({ lazyConnect: true, reconnectOnError: () => 2 });
      const selectError = new Error("ERR DB index is out of range");
      sinon.stub(redis, "disconnect");
      sinon.stub(redis, "sendCommand");
      sinon.stub(redis, "select").rejects(selectError);
      const emitted = new Promise((resolve) => redis.once("error", resolve));

      redis.handleReconnection(new Error("READONLY"), {
        command: new Command("get", ["foo"]),
        select: 2,
      });

      expect(await emitted).to.equal(selectError);
    });
  });
});
