import * as sinon from "sinon";
import Redis from "../../lib/Redis";
import { expect } from "chai";

describe("spub/ssub", function () {
  it("should invoke the callback when subscribe successfully", (done) => {
    const redis = new Redis();
    let pending = 1;
    redis.ssubscribe("foo", "bar", function (err, count) {
      expect(count).to.eql(2);
      pending -= 1;
    });
    redis.ssubscribe("foo", "zoo", function (err, count) {
      expect(count).to.eql(3);
      expect(pending).to.eql(0);
      redis.disconnect();
      done();
    });
  });

  describe("RESP2 subscriber mode", () => {
    it("should reject when issue a command in the subscriber mode", (done) => {
      const redis = new Redis({ protocol: 2 });
      redis.ssubscribe("foo", function () {
        redis.set("foo", "bar", function (err) {
          expect(err).to.be.instanceOf(Error);
          expect(err?.message).to.match(/subscriber mode/);
          redis.disconnect();
          done();
        });
      });
    });

    it("should report being in 'subscriber' mode when subscribed", (done) => {
      const redis = new Redis({ protocol: 2 });
      redis.ssubscribe("foo", function () {
        expect(redis.mode).to.equal("subscriber");
        redis.disconnect();
        done();
      });
    });
  });

  it("should exit subscriber mode using sunsubscribe", (done) => {
    const redis = new Redis();
    redis.ssubscribe("foo", "bar", function () {
      redis.sunsubscribe("foo", "bar", function (err, count) {
        expect(count).to.eql(0);
        redis.set("foo", "bar", function (err) {
          expect(err).to.eql(null);

          redis.ssubscribe("zoo", "foo", function () {
            redis.sunsubscribe(function (err, count) {
              expect(count).to.eql(0);
              redis.set("foo", "bar", function (err) {
                expect(err).to.eql(null);
                redis.disconnect();
                done();
              });
            });
          });
        });
      });
    });
  });

  it("should report being in 'normal' mode after sunsubscribing", (done) => {
    const redis = new Redis();
    redis.ssubscribe("foo", "bar", function () {
      redis.sunsubscribe("foo", "bar", function (err, count) {
        expect(redis.mode).to.equal("normal");
        redis.disconnect();
        done();
      });
    });
  });

  it("should receive messages when subscribe a shard channel", (done) => {
    const redis = new Redis();
    const pub = new Redis();
    let pending = 2;
    redis.ssubscribe("foo", function () {
      pub.spublish("foo", "bar");
    });
    redis.on("smessage", function (channel, message) {
      expect(channel).to.eql("foo");
      expect(message).to.eql("bar");
      if (!--pending) {
        pub.disconnect();
        redis.disconnect();
        done();
      }
    });
    redis.on("smessageBuffer", function (channel, message) {
      expect(channel).to.be.instanceof(Buffer);
      expect(channel.toString()).to.eql("foo");
      expect(message).to.be.instanceof(Buffer);
      expect(message.toString()).to.eql("bar");
      if (!--pending) {
        pub.disconnect();
        redis.disconnect();
        done();
      }
    });
  });

  it("should be able to send quit command in the subscriber mode", (done) => {
    const redis = new Redis();
    let pending = 1;
    redis.ssubscribe("foo", function () {
      redis.quit(function () {
        pending -= 1;
      });
    });
    redis.on("end", function () {
      expect(pending).to.eql(0);
      redis.disconnect();
      done();
    });
  });

  it("should restore subscription after reconnecting(ssubscribe)", (done) => {
    // It defaults to port: 6379, host: 127.0.0.1
    const redis = new Redis();
    const pub = new Redis();
    redis.ssubscribe("foo", "bar", function () {
      redis.on("ready", function () {
        // Execute a random command to make sure that `subscribe`
        // is sent
        redis.ping(function () {
          let pending = 2;
          redis.on("smessage", function (channel, message) {
            if (!--pending) {
              redis.disconnect();
              pub.disconnect();
              done();
            }
          });
          pub.spublish("foo", "hi1");
          pub.spublish("bar", "hi2");
        });
      });
      redis.disconnect(true);
    });
  });

  // This ensures we don't get CROSSSLOT exceptions
  it("should call ssubscribe individually for each channel during auto-resubscription", async () => {
    const subscriber = new Redis({ autoResubscribe: true });

    await subscriber.ping();

    // Await each subscription so all 3 channels are registered on the server
    // before we stub and disconnect; without this, disconnect can fire before
    // subscriptions complete, leaving the auto-resubscribe list incomplete.
    await subscriber.ssubscribe("shard1");
    await subscriber.ssubscribe("shard2");
    await subscriber.ssubscribe("shard3");

    const sendCommand = sinon.spy(Redis.prototype, "sendCommand");

    subscriber.disconnect(true);

    // Auto-resubscribe iterates channels synchronously before "ready" emits
    // (see lib/redis/event_handler.ts), so by the time we observe "ready",
    // all ssubscribe commands are already recorded on the spy. No wait needed.
    await new Promise<void>((resolve) => {
      subscriber.once("ready", resolve);
    });

    const resubscribed = sendCommand
      .getCalls()
      .map((call) => call.args[0])
      .filter((command) => command.name === "ssubscribe")
      .map((command) => command.args);
    expect(resubscribed).to.deep.equal([["shard1"], ["shard2"], ["shard3"]]);

    sendCommand.restore();
    subscriber.disconnect();
  });
});
