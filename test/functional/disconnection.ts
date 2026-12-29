import Redis from "../../lib/Redis";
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

  describe("when the connection closes during the handshake", () => {
    it("should reject the commands sent by the user", async () => {
      new MockServer(30001, (argv, socket, flags) => {
        if (argv[0] === "client" && argv[1] === "ID") {
          flags.hang = true;
          socket.destroy();
        }
      });
      const redis = new Redis({ port: 30001, retryStrategy: () => 1 });
      await new Promise((resolve) => redis.once("connect", resolve));

      await expect(redis.client("ID")).to.be.rejectedWith(
        "Command aborted due to connection close"
      );
      await redis.set("foo", "bar");
      redis.disconnect();
    });

    [2, 3].forEach((protocol: 2 | 3) => {
      it(`should not emit an error for the interrupted handshake (RESP${protocol})`, async () => {
        let selects = 0;
        new MockServer(30001, (argv, socket, flags) => {
          if (argv[0] === "select" && ++selects === 1) {
            flags.hang = true;
            socket.end();
          }
        });
        const redis = new Redis({
          port: 30001,
          db: 1,
          protocol,
          retryStrategy: () => 1,
        });
        const onError = sinon.spy();
        redis.on("error", onError);
        await new Promise((resolve) => redis.once("ready", resolve));
        redis.disconnect();

        expect(selects).to.equal(2);
        expect(onError.args).to.eql([]);
      });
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
