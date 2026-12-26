import Redis from "../../lib/Redis";
import { noop } from "../../lib/utils";
import * as sinon from "sinon";
import { expect } from "chai";
import MockServer from "../helpers/mock_server";

const stubInfo = (
  redis: Redis,
  response: [Error | null, string | undefined]
) => {
  sinon.stub(redis, "info").callsFake((section, callback) => {
    const cb = typeof section === "function" ? section : callback;
    const [error, info] = response;
    cb(error, info);
    return error ? Promise.reject(error) : Promise.resolve(info);
  });
};

describe("ready_check", () => {
  it("should retry when redis is not ready", (done) => {
    const redis = new Redis({ lazyConnect: true });

    stubInfo(redis, [null, "loading:1\r\nloading_eta_seconds:7"]);

    // @ts-expect-error
    sinon.stub(global, "setTimeout").callsFake((_body, ms) => {
      if (ms === 7000) {
        done();
      }
    });
    redis.connect().catch(noop);
  });

  it("should reconnect when info return a error", (done) => {
    const redis = new Redis({
      lazyConnect: true,
      retryStrategy: () => {
        done();
        return;
      },
    });

    stubInfo(redis, [new Error("info error"), undefined]);

    redis.connect().catch(noop);
  });

  it("warns for NOPERM error", async () => {
    const redis = new Redis({
      lazyConnect: true,
    });

    const warn = sinon.stub(console, "warn");
    stubInfo(redis, [
      new Error(
        "NOPERM this user has no permissions to run the 'info' command"
      ),
      undefined,
    ]);

    await redis.connect();
    expect(warn.calledOnce).to.eql(true);
  });

  it("should clear the loading retry timer when disconnected", async () => {
    const port = 30123;
    const server = new MockServer(port);
    const redis = new Redis({
      port,
      protocol: 2,
      disableClientInfo: true,
      maxLoadingRetryTime: 50,
    });
    let infoCalls = 0;
    let resolveInfo: (() => void) | undefined;
    const firstInfo = new Promise<void>((resolve) => {
      resolveInfo = resolve;
    });

    sinon.stub(redis, "info").callsFake((section, callback) => {
      const cb = typeof section === "function" ? section : callback;
      infoCalls += 1;
      cb(null, "loading:1\r\nloading_eta_seconds:1");
      resolveInfo?.();
      resolveInfo = undefined;
      return Promise.resolve("loading:1\r\nloading_eta_seconds:1");
    });

    const clock = sinon.useFakeTimers();
    try {
      const connection = redis.connect().catch(noop);
      await firstInfo;
      expect(clock.countTimers()).to.eql(1);

      const ended = new Promise<void>((resolve) => redis.once("end", resolve));
      redis.disconnect();
      await ended;
      expect(clock.countTimers()).to.eql(0);

      clock.tick(120);
      expect(infoCalls).to.eql(1);
      expect(redis.status).to.eql("end");
      connection.catch(noop);
    } finally {
      clock.restore();
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("should clear the loading retry timer when the connection closes", async () => {
    const port = 30124;
    const server = new MockServer(port);
    const redis = new Redis({
      port,
      protocol: 2,
      disableClientInfo: true,
      maxLoadingRetryTime: 50,
      retryStrategy: () => {},
    });
    let infoCalls = 0;
    let resolveInfo: (() => void) | undefined;
    const firstInfo = new Promise<void>((resolve) => {
      resolveInfo = resolve;
    });

    sinon.stub(redis, "info").callsFake((section, callback) => {
      const cb = typeof section === "function" ? section : callback;
      infoCalls += 1;
      cb(null, "loading:1\r\nloading_eta_seconds:1");
      resolveInfo?.();
      resolveInfo = undefined;
      return Promise.resolve("loading:1\r\nloading_eta_seconds:1");
    });

    const clock = sinon.useFakeTimers();
    try {
      redis.connect().catch(noop);
      await firstInfo;
      expect(clock.countTimers()).to.eql(1);

      const ended = new Promise<void>((resolve) => redis.once("end", resolve));
      redis.stream.destroy();
      await ended;
      expect(clock.countTimers()).to.eql(0);

      clock.tick(120);
      expect(infoCalls).to.eql(1);
      expect(redis.status).to.eql("end");
    } finally {
      clock.restore();
      redis.disconnect();
      await server.disconnectPromise();
    }
  });
});
