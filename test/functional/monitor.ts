import Redis from "../../lib/Redis";
import MockServer from "../helpers/mock_server";
import { expect, use } from "chai";
import * as sinon from "sinon";
import { waitForMonitorReady } from "../helpers/util";

use(require("chai-as-promised"));

describe("monitor", () => {
  it("should receive commands", (done) => {
    const redis = new Redis();
    redis.on("ready", () => {
      redis.monitor(async (err, monitor) => {
        if (err) {
          done(err);
          return;
        }
        monitor.on("monitor", function (time, args) {
          // Filter out handshake commands (client, info, select, auth, readonly)
          // and keep-alive commands (ping) - only process the actual 'get' command
          if (args[0] && args[0].toLowerCase() === "get") {
            expect(args[0]).to.match(/get/i);
            expect(args[1]).to.eql("foo");
            redis.disconnect();
            monitor.disconnect();
            done();
          }
        });

        await waitForMonitorReady();
        redis.get("foo");
      });
    });
  });

  it("should reject processing commands", (done) => {
    const redis = new Redis();
    redis.monitor(async (err, monitor) => {
      await waitForMonitorReady();
      monitor.get("foo", function (err) {
        expect(err.message).to.match(/Connection is in monitoring mode/);
        redis.disconnect();
        monitor.disconnect();
        done();
      });
    });
  });

  it("should report being in 'monitor' mode", (done) => {
    const redis = new Redis();
    redis.monitor(async (err, monitor) => {
      await waitForMonitorReady();
      expect(redis.mode).to.equal("normal");
      expect(monitor.mode).to.equal("monitor");
      redis.disconnect();
      monitor.disconnect();
      done();
    });
  });

  it("should continue monitoring after reconnection", (done) => {
    const redis = new Redis();
    redis.monitor((err, monitor) => {
      if (err) {
        done(err);
        return;
      }
      monitor.on("monitor", (_time, args) => {
        if (args[0] === "set" || args[0] === "SET") {
          redis.disconnect();
          monitor.disconnect();
          done();
        }
      });
      monitor.disconnect(true);
      monitor.on("ready", async () => {
        await waitForMonitorReady();
        redis.set("foo", "bar");
      });
    });
  });

  it("should wait for the ready event before monitoring", (done) => {
    const redis = new Redis();
    redis.on("ready", () => {
      // @ts-expect-error
      const readyCheck = sinon.spy(Redis.prototype, "_readyCheck");
      redis.monitor((err, monitor) => {
        expect(readyCheck.callCount).to.eql(1);
        redis.disconnect();
        monitor.disconnect();
        done();
      });
    });
  });

  it("rejects when monitor is disabled", async () => {
    const redis = new Redis();
    await redis.acl("SETUSER", "nomonitor", "reset", "+info", ">123456", "on");

    await expect(
      new Redis({ username: "nomonitor", password: "123456" }).monitor()
    ).to.eventually.be.rejectedWith(/NOPERM/);
  });

  it("closes the monitor connection when monitor is rejected", async () => {
    const redis = new Redis();
    await redis.acl("SETUSER", "nomonitor", "reset", "+info", ">123456", "on");
    const client = new Redis({ username: "nomonitor", password: "123456" });
    const duplicate = sinon.spy(client, "duplicate");

    const monitor = client.monitor();
    const ended = new Promise((resolve) =>
      duplicate.firstCall.returnValue.once("end", resolve)
    );
    await expect(monitor).to.eventually.be.rejectedWith(/NOPERM/);
    await ended;

    client.disconnect();
    redis.disconnect();
  });

  it("keeps monitoring after a connection error once monitor resolves", async () => {
    const redis = new Redis();
    const monitor = await redis.monitor();
    await waitForMonitorReady();

    const next = new Promise((resolve) => {
      monitor.once("ready", () => resolve("ready"));
      monitor.once("end", () => resolve("end"));
    });
    monitor.stream.destroy(new Error("ECONNRESET"));
    expect(await next).to.equal("ready");

    monitor.disconnect();
    redis.disconnect();
  });

  it("handles monitor lines that arrive in the same chunk as the MONITOR +OK", async () => {
    const server = new MockServer(17970, (argv) => {
      const name = String(argv[0]).toLowerCase();
      if (name === "info") return "# Server\r\nredis_version:7.0.0\r\n";
      if (name === "monitor") {
        return MockServer.raw(
          '+OK\r\n+1700000000.000000 [0 127.0.0.1:1234] "get" "foo"\r\n'
        );
      }
      return "OK";
    });
    const redis = new Redis({ port: 17970, monitor: true });
    const errors: Error[] = [];
    redis.on("error", (err) => errors.push(err));

    try {
      const args = await new Promise<unknown[]>((resolve, reject) => {
        redis.once("monitor", (...eventArgs) => resolve(eventArgs));
        redis.once("error", (err) => reject(err));
      });
      expect(args[1]).to.eql(["get", "foo"]);
      expect(errors).to.have.length(0);
    } finally {
      redis.disconnect();
      server.disconnect();
    }
  });
});
