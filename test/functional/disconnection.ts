import { once } from "events";
import Redis from "../../lib/Redis";
import StandaloneConnector from "../../lib/connectors/StandaloneConnector";
import * as sinon from "sinon";
import { expect, use } from "chai";
import MockServer from "../helpers/mock_server";

use(require("chai-as-promised"));

describe("disconnection", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("should clear all timers on disconnect", (done) => {
    const server = new MockServer(30000);

    const setIntervalCalls = sinon.spy(global, "setInterval");
    const clearIntervalCalls = sinon.spy(global, "clearInterval");

    const redis = new Redis({});
    redis.on("connect", () => {
      redis.disconnect();
    });

    redis.on("end", () => {
      expect(setIntervalCalls.callCount).to.equal(clearIntervalCalls.callCount);
      server.disconnect();
      done();
    });
  });

  ["disconnect", "quit"].forEach((method) => {
    it(`should end when ${method}() is called while reconnecting`, async () => {
      const server = new MockServer(30001);
      const redis = new Redis({ port: 30001, retryStrategy: () => 1000 });
      await new Promise((resolve) => redis.once("ready", resolve));

      server.disconnect();
      await new Promise((resolve) => redis.once("reconnecting", resolve));
      await redis[method]();
      await new Promise((resolve) => setImmediate(resolve));

      expect(redis.status).to.equal("end");
      await expect(redis.get("foo")).to.be.rejectedWith(
        "Connection is closed."
      );
    });
  });

  describe("a command in flight when the connection drops and the reconnect fails", () => {
    let down: boolean;
    let received: number;

    // The first INCR takes the server down. It still accepts connections then, but
    // closes them during the handshake, like a proxy in front of a dead Redis.
    beforeEach(() => {
      down = false;
      received = 0;
      new MockServer(30001, ([command], socket, flags) => {
        if (command === "incr" && ++received === 1) {
          down = true;
        }
        if (down) {
          flags.hang = true;
          socket.destroy();
        }
      });
    });

    const failedReconnect = async (redis: Redis) => {
      await once(redis, "connect");
      await once(redis, "reconnecting");
    };

    ["disconnect", "quit"].forEach((method) => {
      it(`should be rejected by ${method}()`, async () => {
        const redis = new Redis({ port: 30001, retryStrategy: () => 1 });
        await once(redis, "ready");
        const rejected = expect(redis.incr("foo")).to.be.rejectedWith(
          "Connection is closed."
        );
        await failedReconnect(redis);
        await redis[method]();
        await rejected;
      });
    });

    it("should be rejected when retryStrategy gives up", async () => {
      const redis = new Redis({
        port: 30001,
        retryStrategy: (times) => (times > 1 ? null : 1),
      });
      await once(redis, "ready");
      await expect(redis.incr("foo")).to.be.rejectedWith(
        "Connection is closed."
      );
      expect(redis.status).to.equal("end");
    });

    it("should be rejected when the connector gives up", async () => {
      let attempts = 0;
      const redis = new Redis({
        port: 30001,
        retryStrategy: () => 1,
        Connector: class extends StandaloneConnector {
          connect(...args: Parameters<StandaloneConnector["connect"]>) {
            return ++attempts > 2
              ? Promise.reject(new Error("No address"))
              : super.connect(...args);
          }
        },
      });
      redis.on("error", () => {});
      await once(redis, "ready");
      await expect(redis.incr("foo")).to.be.rejectedWith("No address");
      expect(redis.status).to.equal("end");
    });

    it("should not be sent by a connect() after disconnect()", async () => {
      const redis = new Redis({ port: 30001, retryStrategy: () => 1 });
      await once(redis, "ready");
      redis.incr("foo").catch(() => {});
      await failedReconnect(redis);
      redis.disconnect();

      down = false;
      await redis.connect();
      await redis.ping();
      expect(received).to.equal(1);
      redis.disconnect();
    });
  });

  it("should clear all timers on server exits", (done) => {
    const server = new MockServer(30000);

    const setIntervalCalls = sinon.spy(global, "setInterval");
    const clearIntervalCalls = sinon.spy(global, "clearInterval");

    const redis = new Redis({
      port: 30000,
      retryStrategy: null,
    });
    redis.on("end", () => {
      expect(setIntervalCalls.callCount).to.equal(clearIntervalCalls.callCount);
      done();
    });

    server.disconnect();
  });
});
