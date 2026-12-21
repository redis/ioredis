import { Socket } from "net";
import * as v8 from "v8";
import * as vm from "vm";

import Redis from "../../lib/Redis";
import SentinelConnector from "../../lib/connectors/SentinelConnector";
import type { RedisOptions } from "../../lib/redis/RedisOptions";
import MockServer, {
  MockServerProtocol,
  pubSubReply,
} from "../helpers/mock_server";
import { once } from "events";
import { expect } from "chai";
import * as sinon from "sinon";

const SWITCH_MASTER_MESSAGE = "master 127.0.0.1 17380 127.0.0.1 17381";

function triggerParseError(socket: Socket) {
  // Valid first characters: '$', '+', '*', ':', '-'
  // To trigger an error, we need to write a different character
  socket.write("A");
}

function sentinelMessage(protocol: MockServerProtocol) {
  return pubSubReply(
    protocol,
    "message",
    "+switch-master",
    SWITCH_MASTER_MESSAGE
  );
}

function resp3MapFrame(entries: Record<string, string>) {
  let data = `%${Object.keys(entries).length}\r\n`;
  for (const [key, value] of Object.entries(entries)) {
    data += `$${Buffer.byteLength(key)}\r\n${key}\r\n`;
    data += `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
  }
  return data;
}

function resp3ArrayFrame(...items: string[]) {
  return MockServer.raw(`*${items.length}\r\n${items.join("")}`);
}

describe("sentinel", () => {
  describe("connect", () => {
    it("should connect to sentinel successfully", (done) => {
      const sentinel = new MockServer(27379);
      sentinel.once("connect", () => {
        redis.disconnect();
        sentinel.disconnect(done);
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
      });
    });

    it("should default to the default sentinel port", (done) => {
      const sentinel = new MockServer(26379);
      sentinel.once("connect", () => {
        redis.disconnect();
        sentinel.disconnect(done);
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1" }],
        name: "master",
      });
    });

    it("should try to connect to all sentinel", (done) => {
      const sentinel = new MockServer(27380);
      sentinel.once("connect", () => {
        redis.disconnect();
        sentinel.disconnect(done);
      });

      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        name: "master",
      });
    });

    it("should skip an unresponsive sentinel", async () => {
      const sentinel1 = new MockServer(27379, (_argv, _socket, flags) => {
        flags.hang = true;
      });

      const sentinel2 = new MockServer(27380, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        }
      });

      const master = new MockServer(17380);
      const clock = sinon.useFakeTimers();

      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        name: "master",
        sentinelCommandTimeout: 1000,
      });

      clock.tick(1000);
      clock.restore();
      await once(master, "connect");

      redis.disconnect();
      await Promise.all([
        sentinel1.disconnectPromise(),
        sentinel2.disconnectPromise(),
        master.disconnectPromise(),
      ]);
    });

    it("should call sentinelRetryStrategy when all sentinels are unreachable", (done) => {
      let t = 0;
      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        sentinelRetryStrategy: function (times) {
          expect(times).to.eql(++t);
          const sentinel = new MockServer(27380);
          sentinel.once("connect", () => {
            redis.disconnect();
            sentinel.disconnect(done);
          });
          return 0;
        },
        name: "master",
      });
    });

    it("should not accumulate pending promises while all sentinels stay unreachable", async function () {
      if (typeof v8.queryObjects !== "function") {
        this.skip();
      }
      this.timeout(30000);
      v8.setFlagsFromString("--expose-gc");
      const gc = vm.runInNewContext("gc") as () => void;
      const countPromises = () => {
        gc();
        return v8.queryObjects(Promise, { format: "count" });
      };

      const warmup = 1100;
      const retries = 2100;
      let times = 0;
      let before = 0;
      let after = 0;
      const connector = new SentinelConnector({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        sentinelRetryStrategy(attempt) {
          times = attempt;
          if (attempt === warmup) {
            before = countPromises();
          } else if (attempt === retries) {
            after = countPromises();
            return null;
          }
          return 0;
        },
      });

      let error: Error | undefined;
      try {
        await connector.connect(() => {});
      } catch (err) {
        error = err;
      }

      expect(error?.message).to.match(/are unreachable/);
      expect(times).to.equal(retries);
      // Recursing on every retry kept several promises alive per attempt.
      expect(after - before).to.be.lessThan(500);
    });

    it("should raise error when all sentinel are unreachable and retry is disabled", (done) => {
      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        sentinelRetryStrategy: null,
        name: "master",
      });

      redis.get("foo", (error) => {
        finish();
        expect(error.message).to.match(/are unreachable/);
      });

      redis.on("error", (error) => {
        expect(error.message).to.match(/are unreachable/);
        finish();
      });

      redis.on("end", () => {
        finish();
      });

      let pending = 3;
      function finish() {
        if (!--pending) {
          redis.disconnect();
          done();
        }
      }
    });

    it("should close the connection to the sentinel when resolving unsuccessfully", (done) => {
      const sentinel = new MockServer(27379); // Does not respond properly to get-master-addr-by-name
      sentinel.once("disconnect", () => {
        redis.disconnect();
        sentinel.disconnect(done);
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
      });
    });

    it("should add additionally discovered sentinels when resolving successfully", (done) => {
      const sentinels = [{ host: "127.0.0.1", port: 27379 }];
      let cloned;

      sinon.stub(sentinels, "slice").callsFake((start, end) => {
        cloned = [].slice.call(sentinels, start, end);
        return cloned;
      });

      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        } else if (argv[0] === "sentinel" && argv[1] === "sentinels") {
          return [
            ["ip", "127.0.0.1", "port", "27379"],
            ["ip", "127.0.0.1", "port", "27380"],
          ];
        }
      });
      const master = new MockServer(17380);

      const redis = new Redis({
        sentinels: sentinels,
        name: "master",
      });

      redis.on("ready", () => {
        redis.disconnect();
        master.disconnect(() => {
          expect(cloned.length).to.eql(2);
          sentinel.disconnect(done);
        });
      });
    });

    it('should keep sentinel discovery compatible with replyMapping "resp3"', (done) => {
      const sentinels = [{ host: "127.0.0.1", port: 27379 }];
      let cloned;

      sinon.stub(sentinels, "slice").callsFake((start, end) => {
        cloned = [].slice.call(sentinels, start, end);
        return cloned;
      });

      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        } else if (argv[0] === "sentinel" && argv[1] === "sentinels") {
          return resp3ArrayFrame(
            resp3MapFrame({ ip: "127.0.0.1", port: "27379" }),
            resp3MapFrame({ ip: "127.0.0.1", port: "27380" })
          );
        }
      });
      const master = new MockServer(17380);

      const redis = new Redis({
        sentinels,
        name: "master",
        protocol: 3,
        replyMapping: "resp3",
      });

      redis.on("ready", () => {
        redis.disconnect();
        master.disconnect(() => {
          expect(cloned.length).to.eql(2);
          sentinel.disconnect(done);
        });
      });
    });

    it("should skip additionally discovered sentinels even if they are resolved successfully", (done) => {
      const sentinels = [{ host: "127.0.0.1", port: 27379 }];

      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        } else if (argv[0] === "sentinel" && argv[1] === "sentinels") {
          return [
            ["ip", "127.0.0.1", "port", "27379"],
            ["ip", "127.0.0.1", "port", "27380"],
          ];
        }
      });
      const master = new MockServer(17380);

      const redis = new Redis({
        sentinels: sentinels,
        updateSentinels: false,
        name: "master",
      });

      redis.on("ready", () => {
        redis.disconnect();
        master.disconnect(() => {
          expect(sentinels.length).to.eql(1);
          expect(sentinels[0].port).to.eql(27379);
          sentinel.disconnect(done);
        });
      });
    });

    it("should connect to sentinel with authentication successfully", (done) => {
      let authed = false;
      var redisServer = new MockServer(17380, (argv) => {
        if (argv[0] === "auth" && argv[1] === "pass") {
          authed = true;
        } else if (argv[0] === "get" && argv[1] === "foo") {
          expect(authed).to.eql(true);
          redisServer.disconnect();
          done();
        }
      });
      var sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          sentinel.disconnect(done);
          return ["127.0.0.1", "17380"];
        }
      });

      const redis = new Redis({
        sentinelPassword: "pass",
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
      });
      redis.get("foo").catch(() => {});
    });
  });

  describe("master", () => {
    it("should connect to the master successfully", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        }
      });
      const master = new MockServer(17380);
      master.on("connect", () => {
        redis.disconnect();
        sentinel.disconnect(() => {
          master.disconnect(done);
        });
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
      });
    });

    it("should report the resolved master address in tracing contexts", async () => {
      const dc = await import("node:diagnostics_channel");
      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        }
      });
      const master = new MockServer(17380, (argv) => {
        if (argv[0] === "ping") {
          return MockServer.raw("+PONG\r\n");
        }
      });

      const contexts: any[] = [];
      const onStart = (ctx: any) => contexts.push(ctx);
      dc.subscribe("tracing:ioredis:command:start", onStart);
      dc.subscribe("tracing:ioredis:connect:asyncEnd", onStart);

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        enableReadyCheck: false,
      });

      try {
        await redis.ping();
        const pingContexts = contexts.filter((ctx) => ctx.command === "ping");
        expect(pingContexts.length).to.be.greaterThan(0);
        for (const ctx of pingContexts) {
          expect(ctx.serverAddress).to.eql("127.0.0.1");
          expect(ctx.serverPort).to.eql(17380);
        }
        // The connection to the sentinel itself reports the sentinel
        // address; the main connection must report the resolved master.
        const connectContexts = contexts.filter(
          (ctx) => ctx.connectionEpoch !== undefined
        );
        expect(
          connectContexts.some(
            (ctx) =>
              ctx.serverAddress === "127.0.0.1" && ctx.serverPort === 17380
          )
        ).to.eql(true);
      } finally {
        dc.unsubscribe("tracing:ioredis:command:start", onStart);
        dc.unsubscribe("tracing:ioredis:connect:asyncEnd", onStart);
        redis.disconnect();
        await Promise.all([
          sentinel.disconnectPromise(),
          master.disconnectPromise(),
        ]);
      }
    });

    it("should reject when sentinel is rejected", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return new Error("just rejected");
        }
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        sentinelRetryStrategy: null,
        lazyConnect: true,
      });

      redis
        .connect()
        .then(() => {
          throw new Error("Expect `connect` to be thrown");
        })
        .catch(function (err) {
          expect(err.message).to.eql(
            "All sentinels are unreachable and retry is disabled. Last error: just rejected"
          );
          redis.disconnect();
          sentinel.disconnect(done);
        });
    });

    it("should connect to the next sentinel if getting master failed", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return null;
        }
      });

      const sentinel2 = new MockServer(27380);
      sentinel2.on("connect", () => {
        redis.disconnect();
        sentinel.disconnect(() => {
          sentinel2.disconnect(done);
        });
      });

      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        name: "master",
      });
    });

    it("should connect to the next sentinel if the role is wrong", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "get-master-addr-by-name" &&
          argv[2] === "master"
        ) {
          return ["127.0.0.1", "17380"];
        }
      });

      const sentinel2 = new MockServer(27380);
      sentinel.on("connect", () => {
        redis.disconnect();
        sentinel.disconnect(() => {
          sentinel2.disconnect(done);
        });
      });

      new MockServer(17380, (argv) => {
        if (argv[0] === "info") {
          return "role:slave";
        }
      });

      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        name: "master",
      });
    });
  });

  describe("slave", () => {
    it("should connect to the slave successfully", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "slaves" &&
          argv[2] === "master"
        ) {
          return [["ip", "127.0.0.1", "port", "17381", "flags", "slave"]];
        }
      });
      const slave = new MockServer(17381);
      slave.on("connect", () => {
        redis.disconnect();
        sentinel.disconnect(() => {
          slave.disconnect(done);
        });
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        role: "slave",
        preferredSlaves: [{ ip: "127.0.0.1", port: "17381", prio: 10 }],
      });
    });

    it("should connect to the slave successfully based on preferred slave priority", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "slaves" &&
          argv[2] === "master"
        ) {
          return [
            ["ip", "127.0.0.1", "port", "44444", "flags", "slave"],
            ["ip", "127.0.0.1", "port", "17381", "flags", "slave"],
            ["ip", "127.0.0.1", "port", "55555", "flags", "slave"],
          ];
        }
      });
      const slave = new MockServer(17381);
      slave.on("connect", () => {
        redis.disconnect();
        sentinel.disconnect(() => {
          slave.disconnect(done);
        });
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        role: "slave",
        // for code coverage (sorting, etc), use multiple valid values that resolve to prio 1
        preferredSlaves: [
          { ip: "127.0.0.1", port: "11111", prio: 100 },
          { ip: "127.0.0.1", port: "17381", prio: 1 },
          { ip: "127.0.0.1", port: "22222", prio: 100 },
          { ip: "127.0.0.1", port: "17381" },
          { ip: "127.0.0.1", port: "17381" },
        ],
      });
    });

    it("should preserve zero preferred slave priority without mutating options", async () => {
      const preferredSlaves = [
        { ip: "127.0.0.1", port: "17382" },
        { ip: "127.0.0.1", port: "17383", prio: 0 },
      ];
      const originalPreferredSlaves = preferredSlaves.map((slave) => ({
        ...slave,
      }));

      const sentinel = new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "slaves" &&
          argv[2] === "master"
        ) {
          return [
            ["ip", "127.0.0.1", "port", "17382", "flags", "slave"],
            ["ip", "127.0.0.1", "port", "17383", "flags", "slave"],
          ];
        }
      });
      const defaultPrioritySlave = new MockServer(17382);
      const zeroPrioritySlave = new MockServer(17383);

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        role: "slave",
        preferredSlaves,
      });

      try {
        const selectedPort = await Promise.race([
          once(defaultPrioritySlave, "connect").then(() => "17382"),
          once(zeroPrioritySlave, "connect").then(() => "17383"),
        ]);

        expect(selectedPort).to.eql("17383");
        expect(preferredSlaves).to.deep.equal(originalPreferredSlaves);
      } finally {
        redis.disconnect();
        await Promise.all([
          sentinel.disconnectPromise(),
          defaultPrioritySlave.disconnectPromise(),
          zeroPrioritySlave.disconnectPromise(),
        ]);
      }
    });

    it("should connect to the slave successfully based on preferred slave filter function", (done) => {
      new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "slaves" &&
          argv[2] === "master"
        ) {
          return [["ip", "127.0.0.1", "port", "17381", "flags", "slave"]];
        }
      });
      // only one running slave, which we will prefer
      const slave = new MockServer(17381);
      slave.on("connect", () => {
        redis.disconnect();
        done();
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
        role: "slave",
        preferredSlaves(slaves) {
          for (let i = 0; i < slaves.length; i++) {
            const slave = slaves[i];
            if (slave.ip == "127.0.0.1" && slave.port == "17381") {
              return slave;
            }
          }
          return null;
        },
      });
    });

    it("should connect to the next sentinel if getting slave failed", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "slaves" &&
          argv[2] === "master"
        ) {
          return [];
        }
      });

      const sentinel2 = new MockServer(27380);
      sentinel2.on("connect", () => {
        redis.disconnect();
        sentinel.disconnect(() => {
          sentinel2.disconnect(done);
        });
      });

      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        name: "master",
        role: "slave",
      });
    });

    it("should connect to the next sentinel if the role is wrong", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (
          argv[0] === "sentinel" &&
          argv[1] === "slaves" &&
          argv[2] === "master"
        ) {
          return [["ip", "127.0.0.1", "port", "17381", "flags", "slave"]];
        }
      });

      const sentinel2 = new MockServer(27380);
      sentinel2.on("connect", function (c) {
        redis.disconnect();
        sentinel.disconnect(() => {
          slave.disconnect(() => {
            sentinel2.disconnect(done);
          });
        });
      });

      var slave = new MockServer(17381, (argv) => {
        if (argv[0] === "info") {
          return "role:master";
        }
      });

      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 27379 },
          { host: "127.0.0.1", port: 27380 },
        ],
        name: "master",
        role: "slave",
      });
    });
  });

  describe("slave-master", () => {
    for (const failoverDetector of [false, true]) {
      const detector = failoverDetector ? "with" : "without";
      it(
        "tries the next sentinel after an unreachable slave " +
          detector +
          " the failover detector",
        async () => {
          const slaveLookups = [0, 0];
          let masterLookups = 0;
          [28379, 28380].forEach((port, index) => {
            new MockServer(port, (argv) => {
              if (argv[0] === "subscribe") {
                return pubSubReply(2, "subscribe", "+switch-master");
              }
              if (argv[0] === "sentinel" && argv[1] === "slaves") {
                slaveLookups[index]++;
                return (index === 0 ? [18383] : [18381, 18382]).map(
                  (slavePort) => [
                    "ip",
                    "127.0.0.1",
                    "port",
                    String(slavePort),
                    "flags",
                    "slave",
                  ]
                );
              }
              if (
                argv[0] === "sentinel" &&
                argv[1] === "get-master-addr-by-name"
              ) {
                masterLookups++;
                return ["127.0.0.1", "18380"];
              }
            });
          });
          [18381, 18382].forEach((port) => {
            new MockServer(port, (argv) => {
              if (argv[0] === "info") return "role:slave";
              if (argv[0] === "get") return String(port);
            });
          });
          const redis = new Redis({
            sentinels: [
              { host: "127.0.0.1", port: 28379 },
              { host: "127.0.0.1", port: 28380 },
            ],
            name: "master",
            role: "slave-master",
            preferredSlaves: [{ ip: "127.0.0.1", port: "18382" }],
            failoverDetector,
            lazyConnect: true,
            retryStrategy: (times) => (times === 1 ? 0 : null),
          });
          const subscribed = failoverDetector
            ? new Promise<void>((resolve) =>
                redis.once("failoverSubscribed", resolve)
              )
            : Promise.resolve();

          try {
            expect(await redis.get("foo")).to.equal("18382");
            await subscribed;
            expect(slaveLookups).to.deep.equal([1, 1]);
            expect(masterLookups).to.equal(0);
          } finally {
            redis.disconnect();
          }
        }
      );

      it(
        "tries the next sentinel after an unreachable fallback master " +
          detector +
          " the failover detector",
        async () => {
          const slaveLookups: number[] = [];
          const masterLookups = [0, 0];
          [28379, 28380].forEach((port, index) => {
            new MockServer(port, (argv) => {
              if (argv[0] === "subscribe") {
                return pubSubReply(2, "subscribe", "+switch-master");
              }
              if (argv[0] === "sentinel" && argv[1] === "slaves") {
                slaveLookups.push(index);
                return [];
              }
              if (
                argv[0] === "sentinel" &&
                argv[1] === "get-master-addr-by-name"
              ) {
                masterLookups[index]++;
                return ["127.0.0.1", index === 0 ? "18383" : "18380"];
              }
            });
          });
          new MockServer(18380, (argv) => {
            if (argv[0] === "info") return "role:master";
            if (argv[0] === "get") return "master";
          });
          const redis = new Redis({
            sentinels: [
              { host: "127.0.0.1", port: 28379 },
              { host: "127.0.0.1", port: 28380 },
            ],
            name: "master",
            role: "slave-master",
            failoverDetector,
            lazyConnect: true,
            retryStrategy: (times) => (times === 1 ? 0 : null),
          });
          const subscribed = failoverDetector
            ? new Promise<void>((resolve) =>
                redis.once("failoverSubscribed", resolve)
              )
            : Promise.resolve();

          try {
            expect(await redis.get("foo")).to.equal("master");
            await subscribed;
            expect(slaveLookups).to.deep.equal([0, 1, 1, 0]);
            expect(masterLookups).to.deep.equal([1, 1]);
          } finally {
            redis.disconnect();
          }
        }
      );
    }

    it("does not fall back when a later sentinel reports an unreachable eligible slave", async () => {
      const slaveLookups: number[] = [];
      let masterLookups = 0;
      [28379, 28380].forEach((port, index) => {
        new MockServer(port, (argv) => {
          if (argv[0] === "sentinel" && argv[1] === "slaves") {
            slaveLookups.push(index);
            return index === 0
              ? [["ip", "127.0.0.1", "port", "18383", "flags", "slave"]]
              : [];
          }
          if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
            masterLookups++;
            return ["127.0.0.1", "18380"];
          }
        });
      });
      new MockServer(18380, (argv) => {
        if (argv[0] === "info") return "role:master";
        if (argv[0] === "get") return "master";
      });
      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 28379 },
          { host: "127.0.0.1", port: 28380 },
        ],
        name: "master",
        role: "slave-master",
        lazyConnect: true,
        retryStrategy: (times) => (times === 1 ? 0 : null),
      });

      try {
        const error = await redis.get("foo").then(
          () => null,
          (err) => err
        );
        expect(error).to.be.an.instanceOf(Error);
        expect(slaveLookups).to.deep.equal([0, 1, 0]);
        expect(masterLookups).to.equal(0);
      } finally {
        redis.disconnect();
      }
    });

    it("falls back to the master and prefers a slave again on reconnect", async () => {
      let slaveFlags = "slave,s_down,disconnected";
      new MockServer(28379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "slaves") {
          return [["ip", "127.0.0.1", "port", "18381", "flags", slaveFlags]];
        }
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "18380"];
        }
      });
      new MockServer(28380, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "slaves") return [];
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "18380"];
        }
      });
      const master = new MockServer(18380, (argv) => {
        if (argv[0] === "info") return "role:master";
        if (argv[0] === "get") return "master";
      });
      new MockServer(18381, (argv) => {
        if (argv[0] === "info") return "role:slave";
        if (argv[0] === "get") return "slave";
      });
      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 28379 },
          { host: "127.0.0.1", port: 28380 },
        ],
        name: "master",
        role: "slave-master",
        lazyConnect: true,
        retryStrategy: () => 10,
      });

      try {
        await redis.connect();
        expect(await redis.get("foo")).to.equal("master");
        slaveFlags = "slave";
        expect(await redis.get("foo")).to.equal("master");

        const ready = new Promise<void>((resolve) =>
          redis.once("ready", resolve)
        );
        master.getAllClients().forEach((client) => client.destroy());
        await ready;

        expect(await redis.get("foo")).to.equal("slave");
        expect(redis.options.role).to.equal("slave-master");
      } finally {
        redis.disconnect();
      }
    });

    it("rejects a fallback master that reports a slave role", async () => {
      new MockServer(28379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "slaves") return [];
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "18380"];
        }
      });
      new MockServer(18380, (argv) => {
        if (argv[0] === "info") return "role:slave";
      });
      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 28379 }],
        name: "master",
        role: "slave-master",
        lazyConnect: true,
        retryStrategy: null,
      });

      try {
        const error = await redis.connect().then(
          () => null,
          (err) => err
        );
        expect(error).to.be.an.instanceOf(Error);
        expect(error.message).to.equal("Connection is closed.");
      } finally {
        redis.disconnect();
      }
    });

    for (const reply of [
      new Error("NOPERM slave discovery denied"),
      "invalid",
    ]) {
      const failure = reply instanceof Error ? "an error" : "an invalid reply";
      it(`tries the next sentinel when slave discovery returns ${failure}`, async () => {
        let masterLookups = 0;
        new MockServer(28379, (argv) => {
          if (argv[0] === "sentinel" && argv[1] === "slaves") {
            return reply;
          }
          if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
            masterLookups++;
            return ["127.0.0.1", "18380"];
          }
        });
        new MockServer(28380, (argv) => {
          if (argv[0] === "sentinel" && argv[1] === "slaves") {
            return [["ip", "127.0.0.1", "port", "18381", "flags", "slave"]];
          }
        });
        new MockServer(18380, (argv) => {
          if (argv[0] === "info") return "role:master";
          if (argv[0] === "get") return "master";
        });
        new MockServer(18381, (argv) => {
          if (argv[0] === "info") return "role:slave";
          if (argv[0] === "get") return "slave";
        });
        const redis = new Redis({
          sentinels: [
            { host: "127.0.0.1", port: 28379 },
            { host: "127.0.0.1", port: 28380 },
          ],
          name: "master",
          role: "slave-master",
          lazyConnect: true,
          retryStrategy: null,
        });

        try {
          await redis.connect();
          expect(await redis.get("foo")).to.equal("slave");
          expect(masterLookups).to.equal(0);
        } finally {
          redis.disconnect();
        }
      });
    }

    it("searches for a slave again after a failed master fallback", async () => {
      let failedSentinelMasterLookups = 0;
      let slaveLookups = 0;
      let masterLookups = 0;
      const retries: number[] = [];
      new MockServer(28379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "slaves") {
          return new Error("ERR slave discovery failed");
        }
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          failedSentinelMasterLookups++;
          return null;
        }
      });
      new MockServer(28380, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "slaves") {
          return ++slaveLookups === 1
            ? []
            : [["ip", "127.0.0.1", "port", "18381", "flags", "slave"]];
        }
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          masterLookups++;
          return null;
        }
      });
      new MockServer(18381, (argv) => {
        if (argv[0] === "info") return "role:slave";
        if (argv[0] === "get") return "slave";
      });
      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 28379 },
          { host: "127.0.0.1", port: 28380 },
        ],
        name: "master",
        role: "slave-master",
        sentinelRetryStrategy(times) {
          retries.push(times);
          return times === 1 ? 0 : null;
        },
        lazyConnect: true,
        retryStrategy: null,
      });

      try {
        await redis.connect();
        expect(await redis.get("foo")).to.equal("slave");
        expect(slaveLookups).to.equal(2);
        expect(masterLookups).to.equal(1);
        expect(failedSentinelMasterLookups).to.equal(0);
        expect(retries).to.deep.equal([1]);
      } finally {
        redis.disconnect();
      }
    });

    it("does not reuse an earlier attempt's empty slave reply for fallback", async () => {
      let slaveLookups = 0;
      let masterLookups = 0;
      new MockServer(28379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "slaves") {
          return ++slaveLookups === 1
            ? []
            : new Error("ERR slave discovery failed");
        }
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          masterLookups++;
          return null;
        }
      });
      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 28379 }],
        name: "master",
        role: "slave-master",
        sentinelRetryStrategy: (times) => (times === 1 ? 0 : null),
        lazyConnect: true,
        retryStrategy: null,
      });

      try {
        const error = await redis.connect().then(
          () => null,
          (err) => err
        );
        expect(error).to.be.an.instanceOf(Error);
        expect(error.message).to.include("retry is disabled");
        expect(slaveLookups).to.equal(2);
        expect(masterLookups).to.equal(1);
      } finally {
        redis.disconnect();
      }
    });

    it("does not look up the master when no sentinel returns a valid slave reply", async () => {
      let masterLookups = 0;
      for (const port of [28379, 28380]) {
        new MockServer(port, (argv) => {
          if (argv[0] === "sentinel" && argv[1] === "slaves") {
            return port === 28379
              ? "invalid"
              : new Error("NOPERM slave discovery denied");
          }
          if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
            masterLookups++;
            return ["127.0.0.1", "18380"];
          }
        });
      }
      const redis = new Redis({
        sentinels: [
          { host: "127.0.0.1", port: 28379 },
          { host: "127.0.0.1", port: 28380 },
        ],
        name: "master",
        role: "slave-master",
        lazyConnect: true,
        retryStrategy: null,
        sentinelRetryStrategy: null,
      });

      try {
        const error = await redis.connect().then(
          () => null,
          (err) => err
        );
        expect(error).to.be.an.instanceOf(Error);
        expect(error.message).to.include("All sentinels are unreachable");
        expect(masterLookups).to.equal(0);
      } finally {
        redis.disconnect();
      }
    });
  });

  describe("retry order", () => {
    for (const role of ["master", "slave"] as const) {
      describe(role, () => {
        function discoveryReply(nodePort: number) {
          return role === "master"
            ? ["127.0.0.1", String(nodePort)]
            : [["ip", "127.0.0.1", "port", String(nodePort), "flags", "slave"]];
        }

        function createSentinel(
          port: number,
          nodePort: number,
          lookups: number[]
        ) {
          return new MockServer(port, (argv) => {
            if (argv[0] === "sentinel") {
              if (argv[1] === "sentinels") return [];
              const command =
                role === "master" ? "get-master-addr-by-name" : "slaves";
              if (argv[1] === command) {
                lookups.push(port);
                return discoveryReply(nodePort);
              }
            }
            if (argv[0] === "subscribe") {
              return pubSubReply(3, "subscribe", "+switch-master");
            }
          });
        }

        function createClient(
          ports: number[],
          failoverDetector: boolean,
          options: Partial<RedisOptions> = {}
        ) {
          return new Redis({
            sentinels: ports.map((port) => ({ host: "127.0.0.1", port })),
            name: "master",
            role,
            failoverDetector,
            lazyConnect: true,
            retryStrategy: (times) => (times <= 3 ? 0 : null),
            sentinelRetryStrategy: null,
            ...options,
          });
        }

        it("tries the next sentinel after the node closes before ready", async () => {
          const lookups: number[] = [];
          createSentinel(28379, 18380, lookups);
          createSentinel(28380, 18381, lookups);
          new MockServer(18380, (argv, socket, flags) => {
            if (argv[0] === "info") {
              flags.hang = true;
              socket.destroy();
            }
          });
          new MockServer(18381, (argv) => {
            if (argv[0] === "info") return "role:" + role;
            if (argv[0] === "get") return "healthy";
          });
          const redis = createClient([28379, 28380], true);

          try {
            expect(await redis.get("foo")).to.equal("healthy");
            expect(lookups).to.deep.equal([28379, 28380]);
          } finally {
            redis.disconnect();
          }
        });

        it("removes pending ready listeners after authentication closes the connection", async () => {
          const lookups: number[] = [];
          createSentinel(28379, 18380, lookups);
          let authAttempts = 0;
          new MockServer(18380, (argv, socket, flags) => {
            if (argv[0] === "hello" && argv.includes("AUTH")) {
              authAttempts++;
              flags.hang = true;
              socket.destroy();
            }
          });
          const redis = createClient([28379], true, {
            password: "secret",
            enableReadyCheck: false,
          });

          try {
            const ended = once(redis, "end");
            const pending = redis.get("foo").catch((err) => err);
            await ended;
            expect(await pending).to.be.an.instanceOf(Error);
            expect(authAttempts).to.equal(4);
            expect(redis.listenerCount("ready")).to.equal(0);
          } finally {
            redis.disconnect();
          }
        });

        it("wraps after a ready connection from the last sentinel closes without the detector", async () => {
          const lookups: number[] = [];
          const first = createSentinel(28379, 18380, lookups);
          first.handler = (argv) => {
            if (argv[0] === "sentinel") {
              if (argv[1] === "sentinels") return [];
              lookups.push(28379);
              return lookups.length === 1
                ? new Error("ERR discovery failed")
                : discoveryReply(18380);
            }
          };
          createSentinel(28380, 18380, lookups);
          const node = new MockServer(18380, (argv) => {
            if (argv[0] === "info") return "role:" + role;
            if (argv[0] === "get") return "healthy";
          });
          const redis = createClient([28379, 28380], false);
          const errors: string[] = [];
          redis.on("error", (err) => errors.push(err.message));

          try {
            expect(await redis.get("foo")).to.equal("healthy");
            const ready = once(redis, "ready");
            node.getAllClients().forEach((socket) => socket.destroy());
            await ready;
            expect(await redis.get("foo")).to.equal("healthy");
            expect(lookups).to.deep.equal([28379, 28380, 28379]);
            expect(errors).to.deep.equal([]);
          } finally {
            redis.disconnect();
          }
        });

        for (const failoverDetector of [false, true]) {
          const detector = failoverDetector ? "with" : "without";
          it(`does not skip a sentinel after a wrong role ${detector} the detector`, async () => {
            const lookups: number[] = [];
            [28379, 28380, 28381, 28382].forEach((port, index) => {
              createSentinel(port, index % 2 === 0 ? 18380 : 18381, lookups);
            });
            new MockServer(18380, (argv) => {
              if (argv[0] === "info") {
                return "role:" + (role === "master" ? "slave" : "master");
              }
            });
            new MockServer(18381, (argv) => {
              if (argv[0] === "info") return "role:" + role;
              if (argv[0] === "get") return "healthy";
            });
            const redis = createClient(
              [28379, 28380, 28381, 28382],
              failoverDetector
            );

            try {
              expect(await redis.get("foo")).to.equal("healthy");
              expect(lookups).to.deep.equal([28379, 28380]);
            } finally {
              redis.disconnect();
            }
          });

          const retry = failoverDetector
            ? "reuses the resolving sentinel"
            : "tries the following sentinel";
          for (const customConnector of failoverDetector
            ? [false, true]
            : [false]) {
            const setup = customConnector
              ? " with an explicit connector and ready checks disabled"
              : "";
            it(`${retry} after a ready connection closes${setup}`, async () => {
              const lookups: number[] = [];
              const unavailable = createSentinel(28379, 18380, lookups);
              unavailable.handler = (argv) => {
                if (argv[0] === "sentinel") {
                  if (argv[1] === "sentinels") return [];
                  lookups.push(28379);
                  return new Error("ERR discovery failed");
                }
                if (argv[0] === "subscribe") {
                  return pubSubReply(3, "subscribe", "+switch-master");
                }
              };
              createSentinel(28380, 18381, lookups);
              createSentinel(28381, 18381, lookups);
              const node = new MockServer(18381, (argv) => {
                if (argv[0] === "info") return "role:" + role;
                if (argv[0] === "get") return "healthy";
              });
              const redis = createClient(
                [28379, 28380, 28381],
                failoverDetector,
                {
                  Connector: customConnector ? SentinelConnector : undefined,
                  enableReadyCheck: !customConnector,
                }
              );

              try {
                expect(await redis.get("foo")).to.equal("healthy");
                const ready = once(redis, "ready");
                node.getAllClients().forEach((socket) => socket.destroy());
                await ready;
                expect(await redis.get("foo")).to.equal("healthy");
                expect(lookups).to.deep.equal([
                  28379,
                  28380,
                  failoverDetector ? 28380 : 28381,
                ]);
              } finally {
                redis.disconnect();
              }
            });
          }
          for (const onlySentinel of [false, true]) {
            const position = onlySentinel ? "only" : "last";
            it(`wraps after the ${position} sentinel resolved a node that closed before ready ${detector} the detector`, async () => {
              const lookups: number[] = [];
              let attempts = 0;
              createSentinel(28379, 18380, lookups);
              if (!onlySentinel) {
                const first = createSentinel(28378, 18380, lookups);
                first.handler = (argv) => {
                  if (argv[0] === "sentinel") {
                    if (argv[1] === "sentinels") return [];
                    lookups.push(28378);
                    if (attempts === 0)
                      return new Error("ERR discovery failed");
                    return discoveryReply(18380);
                  }
                };
              }
              new MockServer(18380, (argv, socket, flags) => {
                if (argv[0] === "info") {
                  if (++attempts === 1) {
                    flags.hang = true;
                    socket.destroy();
                    return;
                  }
                  return "role:" + role;
                }
                if (argv[0] === "get") return "healthy";
              });
              const redis = createClient(
                onlySentinel ? [28379] : [28378, 28379],
                failoverDetector
              );
              const errors: string[] = [];
              redis.on("error", (err) => errors.push(err.message));

              try {
                expect(await redis.get("foo")).to.equal("healthy");
                expect(lookups).to.deep.equal(
                  onlySentinel ? [28379, 28379] : [28378, 28379, 28378]
                );
                expect(errors).to.deep.equal([]);
              } finally {
                redis.disconnect();
              }
            });
          }
        }
      });
    }
  });

  describe("failover", () => {
    it("should switch to new master automatically without any commands being lost", (done) => {
      const sentinel = new MockServer(27379, (argv) => {
        if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
          return ["127.0.0.1", "17380"];
        }
      });
      const master = new MockServer(17380);
      master.on("connect", function (c: Socket) {
        c.destroy();
        master.disconnect();
        redis.get("foo", function (err, res) {
          expect(res).to.eql("bar");
          redis.disconnect();
          newMaster.disconnect(() => {
            sentinel.disconnect(done);
          });
        });
        var newMaster = new MockServer(17381, (argv) => {
          if (argv[0] === "get" && argv[1] === "foo") {
            return "bar";
          }
        });
        sentinel.handler = function (argv) {
          if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
            return ["127.0.0.1", "17381"];
          }
        };
      });

      const redis = new Redis({
        sentinels: [{ host: "127.0.0.1", port: 27379 }],
        name: "master",
      });
    });

    describe("failoverDetector", () => {
      ([2, 3] as const).forEach((protocol) => {
        it(`should close sentinel subscriptions after quit - RESP ${protocol}`, async () => {
          const sentinels = [27379, 27380].map(
            (port) =>
              new MockServer(port, (argv) => {
                if (
                  argv[0] === "sentinel" &&
                  argv[1] === "get-master-addr-by-name"
                ) {
                  return ["127.0.0.1", "17380"];
                }
                if (argv[0] === "subscribe") {
                  return pubSubReply(protocol, "subscribe", "+switch-master");
                }
              })
          );
          const master = new MockServer(17380, (argv, socket, flags) => {
            if (argv[0] === "get") {
              return "bar";
            }
            if (argv[0] === "quit") {
              // Redis acknowledges QUIT and then closes the connection.
              flags.hang = true;
              socket.end("+OK\r\n");
            }
          });
          const redis = new Redis({
            sentinels: [27379, 27380].map((port) => ({
              host: "127.0.0.1",
              port,
            })),
            failoverDetector: true,
            name: "master",
            protocol,
          });

          try {
            await Promise.all([
              once(redis, "ready"),
              once(redis, "failoverSubscribed"),
            ]);
            const subscriptions = sentinels.flatMap((sentinel) =>
              sentinel.getAllClients()
            );
            expect(subscriptions).to.have.length(2);
            const closed = subscriptions.map((socket) => once(socket, "end"));
            const ended = once(redis, "end");
            const pending = redis.get("foo");
            const quit = redis.quit();

            expect(await pending).to.equal("bar");
            expect(await quit).to.equal("OK");
            await ended;

            let timeout: ReturnType<typeof setTimeout>;
            try {
              const allClosed = await Promise.race([
                Promise.all(closed).then(() => true),
                new Promise<boolean>((resolve) => {
                  timeout = setTimeout(() => resolve(false), 1000);
                }),
              ]);
              expect(
                allClosed,
                "Sentinel subscriptions remain open after quit"
              ).to.equal(true);
              for (const sentinel of sentinels) {
                expect(sentinel.getAllClients()).to.have.length(0);
              }
            } finally {
              clearTimeout(timeout);
            }
          } finally {
            redis.disconnect();
            await Promise.all([
              master.disconnectPromise(),
              ...sentinels.map((sentinel) => sentinel.disconnectPromise()),
            ]);
          }
        });
      });

      ([2, 3] as const).forEach((protocol) => {
        it(`should close pending sentinel subscriptions after quit - RESP ${protocol}`, async () => {
          let subscribed: () => void;
          const subscribing = new Promise<void>((resolve) => {
            subscribed = resolve;
          });
          let subscription: Socket;
          const sentinel = new MockServer(27379, (argv, socket, flags) => {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17380"];
            }
            if (argv[0] === "subscribe") {
              // Keep subscribe() pending while the main connection shuts down.
              flags.hang = true;
              subscription = socket;
              subscribed();
            }
          });
          const master = new MockServer(17380, (argv, socket, flags) => {
            if (argv[0] === "quit") {
              flags.hang = true;
              socket.end("+OK\r\n");
            }
          });
          const redis = new Redis({
            sentinels: [{ host: "127.0.0.1", port: 27379 }],
            failoverDetector: true,
            name: "master",
            protocol,
          });

          try {
            await Promise.all([once(redis, "ready"), subscribing]);
            const closed = once(subscription, "end");
            const ended = once(redis, "end");
            expect(await redis.quit()).to.equal("OK");
            await ended;

            let timeout: ReturnType<typeof setTimeout>;
            try {
              const allClosed = await Promise.race([
                closed.then(() => true),
                new Promise<boolean>((resolve) => {
                  timeout = setTimeout(() => resolve(false), 1000);
                }),
              ]);
              expect(
                allClosed,
                "Pending Sentinel subscription remains open"
              ).to.equal(true);
              expect(sentinel.getAllClients()).to.have.length(0);
            } finally {
              clearTimeout(timeout);
            }
          } finally {
            redis.disconnect();
            await Promise.all([
              master.disconnectPromise(),
              sentinel.disconnectPromise(),
            ]);
          }
        });

        it(`should connect to new master after +switch-master - RESP ${protocol}`, async () => {
          const sentinel = new MockServer(27379, (argv) => {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17380"];
            }
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });
          const master = new MockServer(17380);
          const newMaster = new MockServer(17381);

          const redis = new Redis({
            sentinels: [{ host: "127.0.0.1", port: 27379 }],
            failoverDetector: true,
            name: "master",
            protocol,
          });

          await Promise.all([
            once(master, "connect"),
            once(redis, "failoverSubscribed"),
          ]);

          sentinel.handler = function (argv) {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17381"];
            }
          };

          sentinel.broadcast(sentinelMessage(protocol));

          await Promise.all([
            once(redis, "close"), // Wait until disconnects from old master
            once(master, "disconnect"),
            once(newMaster, "connect"),
          ]);

          redis.disconnect(); // Disconnect from new master

          await Promise.all([
            sentinel.disconnectPromise(),
            master.disconnectPromise(),
            newMaster.disconnectPromise(),
          ]);
        });
      });

      ([2, 3] as const).forEach((protocol) => {
        it(`should rediscover the master when +switch-master arrives during discovery after the master closed the connection - RESP ${protocol}`, async () => {
          const subscriptions = new Set<Socket>();
          let announceDuringDiscovery = false;
          const sentinel = new MockServer(27379, (argv, socket, flags) => {
            if (argv[0] === "subscribe") {
              subscriptions.add(socket);
              socket.once("close", () => subscriptions.delete(socket));
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              if (!announceDuringDiscovery) {
                return ["127.0.0.1", "17380"];
              }
              announceDuringDiscovery = false;
              // Another Sentinel's +switch-master reaches the open
              // subscriptions while this Sentinel is still answering.
              for (const subscription of subscriptions) {
                sentinel.write(subscription, sentinelMessage(protocol));
              }
              flags.hang = true;
              setTimeout(
                () => sentinel.write(socket, ["127.0.0.1", "17380"]),
                50
              );
            }
          });
          const master = new MockServer(17380);
          const redis = new Redis({
            sentinels: [{ host: "127.0.0.1", port: 27379 }],
            failoverDetector: true,
            name: "master",
            protocol,
          });

          try {
            await Promise.all([
              once(redis, "ready"),
              once(redis, "failoverSubscribed"),
            ]);

            announceDuringDiscovery = true;
            const outcome = new Promise((resolve) => {
              redis.once("ready", () => resolve("ready"));
              redis.once("end", () => resolve("end"));
            });
            // The server closes the connection, as a demoted master's
            // CLIENT KILL or a network drop does; ioredis reconnects itself.
            master.getAllClients().forEach((client) => client.destroy());

            expect(await outcome).to.equal("ready");
          } finally {
            redis.disconnect();
            await Promise.all([
              sentinel.disconnectPromise(),
              master.disconnectPromise(),
            ]);
          }
        });
      });

      ([2, 3] as const).forEach((protocol) => {
        it(`should detect failover from secondary sentinel - RESP ${protocol}`, async () => {
          const sentinel1 = new MockServer(27379, (argv) => {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17380"];
            }
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });
          const sentinel2 = new MockServer(27380, (argv) => {
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });
          const master = new MockServer(17380);
          const newMaster = new MockServer(17381);

          const redis = new Redis({
            sentinels: [
              { host: "127.0.0.1", port: 27379 },
              { host: "127.0.0.1", port: 27380 },
            ],
            name: "master",
            failoverDetector: true,
            protocol,
          });

          await Promise.all([
            once(master, "connect"),
            once(redis, "failoverSubscribed"),
          ]);

          // In this test, only the first sentinel is used to resolve the master
          sentinel1.handler = function (argv) {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17381"];
            }
          };

          // But only the second sentinel broadcasts +switch-master
          sentinel2.broadcast(sentinelMessage(protocol));

          await Promise.all([
            once(redis, "close"), // Wait until disconnects from old master
            once(master, "disconnect"),
            once(newMaster, "connect"),
          ]);

          redis.disconnect(); // Disconnect from new master

          await Promise.all([
            sentinel1.disconnectPromise(),
            sentinel2.disconnectPromise(),
            master.disconnectPromise(),
            newMaster.disconnectPromise(),
          ]);
        });
      });

      ([2, 3] as const).forEach((protocol) => {
        it(`should detect failover when some sentinels fail - RESP ${protocol}`, async () => {
          // Will disconnect before failover
          const sentinel1 = new MockServer(27379, (argv) => {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17380"];
            }
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });

          // Will emit an error before failover
          let sentinel2Socket: Socket | null = null;
          const sentinel2 = new MockServer(27380, (argv, socket) => {
            sentinel2Socket = socket;
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });

          // Fails to subscribe
          const sentinel3 = new MockServer(27381, (argv, socket, flags) => {
            if (argv[0] === "subscribe") {
              triggerParseError(socket);
            }
          });

          // The only sentinel that can successfully publish the failover message
          const sentinel4 = new MockServer(27382, (argv) => {
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });

          const master = new MockServer(17380);
          const newMaster = new MockServer(17381);

          const redis = new Redis({
            sentinels: [
              { host: "127.0.0.1", port: 27379 },
              { host: "127.0.0.1", port: 27380 },
              { host: "127.0.0.1", port: 27381 },
              { host: "127.0.0.1", port: 27382 },
            ],
            name: "master",
            failoverDetector: true,
            protocol,
          });

          await Promise.all([
            once(master, "connect"),

            // Must resolve even though subscribing to sentinel3 fails
            once(redis, "failoverSubscribed"),
          ]);

          // Fail sentinels 1 and 2
          await sentinel1.disconnectPromise();
          triggerParseError(sentinel2Socket);

          sentinel4.handler = function (argv) {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17381"];
            }
          };

          sentinel4.broadcast(sentinelMessage(protocol));

          await Promise.all([
            once(redis, "close"), // Wait until disconnects from old master
            once(master, "disconnect"),
            once(newMaster, "connect"),
          ]);

          redis.disconnect(); // Disconnect from new master

          await Promise.all([
            // sentinel1 is already disconnected
            sentinel2.disconnectPromise(),
            sentinel3.disconnectPromise(),
            sentinel4.disconnectPromise(),
            master.disconnectPromise(),
            newMaster.disconnectPromise(),
          ]);
        });
      });

      it("should handle errors from failover sentinels", async () => {
        new MockServer(27379, (argv) => {
          if (argv[0] === "sentinel" && argv[1] === "get-master-addr-by-name") {
            return ["127.0.0.1", "17380"];
          }
        });
        new MockServer(17380);
        const consoleError = sinon.stub(console, "error");
        const redis = new Redis({
          sentinels: [
            { host: "127.0.0.1", port: 27379 },
            { host: "127.0.0.1", port: 27380 }, // Nothing listens here
          ],
          name: "master",
          failoverDetector: true,
        });
        await once(redis, "sentinelReconnecting");
        redis.disconnect();
        expect(
          consoleError.calledWith("[ioredis] Unhandled error event:")
        ).to.equal(false);
      });

      ([2, 3] as const).forEach((protocol) => {
        it(`should detect failover after sentinel disconnects and reconnects - RESP ${protocol}`, async () => {
          const sentinel = new MockServer(27379, (argv) => {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17380"];
            }
            if (argv[0] === "subscribe") {
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          });

          const master = new MockServer(17380);
          const newMaster = new MockServer(17381);

          const redis = new Redis({
            sentinels: [{ host: "127.0.0.1", port: 27379 }],
            name: "master",
            sentinelReconnectStrategy: () => 1000,
            failoverDetector: true,
            protocol,
          });

          await Promise.all([
            once(master, "connect"),
            once(redis, "failoverSubscribed"),
          ]);

          await sentinel.disconnectPromise();

          sentinel.handler = function (argv) {
            if (
              argv[0] === "sentinel" &&
              argv[1] === "get-master-addr-by-name"
            ) {
              return ["127.0.0.1", "17381"];
            }
            if (argv[0] === "subscribe") {
              sentinel.emit("test:resubscribed"); // Custom event only used in tests
              return pubSubReply(protocol, "subscribe", "+switch-master");
            }
          };

          sentinel.connect();

          const clock = sinon.useFakeTimers();
          await once(redis, "sentinelReconnecting"); // Wait for the timeout to be set
          clock.tick(1000);
          clock.restore();
          await once(sentinel, "test:resubscribed");

          sentinel.broadcast(sentinelMessage(protocol));

          await Promise.all([
            once(redis, "close"), // Wait until disconnects from old master
            once(master, "disconnect"),
            once(newMaster, "connect"),
          ]);

          redis.disconnect(); // Disconnect from new master

          await Promise.all([
            sentinel.disconnectPromise(),
            master.disconnectPromise(),
            newMaster.disconnectPromise(),
          ]);
        });
      });
    });
  });
});
