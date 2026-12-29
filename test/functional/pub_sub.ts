import Redis from "../../lib/Redis";
import { expect } from "chai";
import { isReCluster } from "../helpers/re-config";

describe("pub/sub", function () {
  it("should invoke the callback when subscribe successfully", (done) => {
    const redis = new Redis();
    let pending = 1;
    redis.subscribe("foo", "bar", function (err, count) {
      expect(count).to.eql(2);
      pending -= 1;
    });
    redis.subscribe("foo", "zoo", function (err, count) {
      expect(count).to.eql(3);
      expect(pending).to.eql(0);
      redis.disconnect();
      done();
    });
  });

  describe("RESP2 subscriber mode", () => {
    it("should reject when issue a command in the subscriber mode", (done) => {
      const redis = new Redis({ protocol: 2 });
      redis.subscribe("foo", function () {
        redis.set("foo", "bar", function (err) {
          expect(err).to.be.instanceOf(Error);
          expect(err.message).to.match(/subscriber mode/);
          redis.disconnect();
          done();
        });
      });
    });

    it("should not lose replies when a pipeline mixes subscriber commands with others", async () => {
      const redis = new Redis({ protocol: 2 });
      await redis.subscribe("foo");

      const [get, ping, reset] = await redis
        .pipeline()
        .get("foo")
        .ping("a")
        .reset()
        .exec();
      expect(get[0].message).to.match(/^Connection in subscriber mode/);
      expect(ping).to.eql([null, ["pong", "a"]]);
      expect(reset[0].message).to.match(/^Connection in subscriber mode/);

      expect(await redis.ping("b")).to.eql(["pong", "b"]);
      expect(await redis.unsubscribe("foo")).to.eql(0);
      redis.disconnect();
    });

    it("should not run a part of a transaction", async () => {
      const redis = new Redis({ protocol: 2 });
      await redis.subscribe("foo");

      const error = await redis
        .multi()
        .unsubscribe("foo")
        .exec()
        .catch((err) => err);
      expect(error.message).to.match(/^Connection in subscriber mode/);

      expect(await redis.ping("a")).to.eql(["pong", "a"]);
      expect(await redis.subscribe("bar")).to.eql(2);
      redis.disconnect();
    });

    it("should not lose replies when an auto pipeline mixes subscriber commands with others", async () => {
      const redis = new Redis({ protocol: 2, enableAutoPipelining: true });
      await redis.subscribe("foo");

      const [ping, get] = await Promise.allSettled([
        redis.ping("a"),
        redis.get("foo"),
      ]);
      expect(ping).to.eql({ status: "fulfilled", value: ["pong", "a"] });
      expect(get.status).to.eql("rejected");

      expect(await redis.ping("b")).to.eql(["pong", "b"]);
      expect(await redis.unsubscribe("foo")).to.eql(0);
      redis.disconnect();
    });

    it("should report being in 'subscriber' mode when subscribed", (done) => {
      const redis = new Redis({ protocol: 2 });
      redis.subscribe("foo", function () {
        expect(redis.mode).to.equal("subscriber");
        redis.disconnect();
        done();
      });
    });

    it("should not error and reach ready when subscribing during connection setup (#2037)", (done) => {
      const redis = new Redis({ protocol: 2 });
      redis.on("error", (err) => {
        done(err);
      });

      let isReady = false;
      redis.psubscribe("pattern#*", () => {});
      redis.subscribe("foo", "bar", (err) => {
        expect(err).to.be.null;
        expect(isReady).to.be.true;
        expect(redis.mode).to.equal("subscriber");
        redis.disconnect();
        done();
      });

      redis.on("ready", () => {
        isReady = true;
      });
    });

    it("should not error and reach ready when subscribing on connect event (#2037)", (done) => {
      const redis = new Redis({ protocol: 2 });
      redis.on("error", (err) => {
        done(err);
      });

      let isReady = false;
      redis.on("connect", () => {
        redis.subscribe("foo", (err) => {
          expect(err).to.be.null;
          expect(isReady).to.be.true;
          expect(redis.mode).to.equal("subscriber");
          redis.disconnect();
          done();
        });
      });

      redis.on("ready", () => {
        isReady = true;
      });
    });
  });

  describe("RESP3 subscriber mode", function () {
    it("allows commands while subscribed", async () => {
      const redis = new Redis({ protocol: 3 });
      const key = `resp3:subscribed:${Date.now()}`;
      const channel = `resp3:channel:${Date.now()}`;

      try {
        expect(await redis.subscribe(channel)).to.equal(1);
        expect(redis.mode).to.equal("normal");
        expect(await redis.set(key, "value")).to.equal("OK");
        expect(await redis.get(key)).to.equal("value");
        expect(await redis.del(key)).to.equal(1);
      } finally {
        redis.disconnect();
      }
    });

    it("routes replies that look like pub/sub messages to commands while subscribed", async () => {
      const redis = new Redis({ protocol: 3 });
      const key = `resp3:subscribed:routing:${Date.now()}`;
      const channel = `resp3:channel:${Date.now()}`;

      let messageEvents = 0;
      redis.on("message", () => {
        messageEvents += 1;
      });

      try {
        expect(await redis.subscribe(channel)).to.equal(1);
        await redis.rpush(key, "message", "a", "b");
        expect(await redis.lrange(key, 0, -1)).to.eql(["message", "a", "b"]);
        expect(messageEvents).to.equal(0);
      } finally {
        redis.disconnect();
      }
    });
  });

  it("should exit subscriber mode using unsubscribe", (done) => {
    const redis = new Redis();
    redis.subscribe("foo", "bar", function () {
      redis.unsubscribe("foo", "bar", function (err, count) {
        expect(count).to.eql(0);
        redis.set("foo", "bar", function (err) {
          expect(err).to.eql(null);

          redis.subscribe("zoo", "foo", function () {
            redis.unsubscribe(function (err, count) {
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

  it("should report being in 'normal' mode after unsubscribing", (done) => {
    const redis = new Redis();
    redis.subscribe("foo", "bar", function () {
      redis.unsubscribe("foo", "bar", function (err, count) {
        expect(redis.mode).to.equal("normal");
        redis.disconnect();
        done();
      });
    });
  });

  it("should receive messages when subscribe a channel", (done) => {
    const redis = new Redis();
    const pub = new Redis();
    let pending = 2;
    redis.subscribe("foo", function () {
      pub.publish("foo", "bar");
    });
    redis.on("message", function (channel, message) {
      expect(channel).to.eql("foo");
      expect(message).to.eql("bar");
      if (!--pending) {
        redis.disconnect();
        done();
      }
    });
    redis.on("messageBuffer", function (channel, message) {
      expect(channel).to.be.instanceof(Buffer);
      expect(channel.toString()).to.eql("foo");
      expect(message).to.be.instanceof(Buffer);
      expect(message.toString()).to.eql("bar");
      if (!--pending) {
        redis.disconnect();
        done();
      }
    });
  });

  it("should receive messages when psubscribe a pattern", (done) => {
    const redis = new Redis();
    const pub = new Redis();
    let pending = 2;
    redis.psubscribe("f?oo", function () {
      pub.publish("fzoo", "bar");
    });
    redis.on("pmessage", function (pattern, channel, message) {
      expect(pattern).to.eql("f?oo");
      expect(channel).to.eql("fzoo");
      expect(message).to.eql("bar");
      if (!--pending) {
        redis.disconnect();
        pub.disconnect();
        done();
      }
    });
    redis.on("pmessageBuffer", function (pattern, channel, message) {
      expect(pattern).to.eql("f?oo");
      expect(channel).to.be.instanceof(Buffer);
      expect(channel.toString()).to.eql("fzoo");
      expect(message).to.be.instanceof(Buffer);
      expect(message.toString()).to.eql("bar");
      if (!--pending) {
        redis.disconnect();
        pub.disconnect();
        done();
      }
    });
  });

  it("should exit subscriber mode using punsubscribe", async () => {
    const redis = new Redis();
    await redis.psubscribe("f?oo", "b?ar");
    const count = await redis.punsubscribe("f?oo", "b?ar");
    expect(count).to.eql(0);

    await redis.set("foo", "bar");
    await redis.psubscribe("z?oo", "f?oo");
    const newCount = await redis.punsubscribe();
    expect(newCount).to.eql(0);
    await redis.set("foo", "bar");
    redis.disconnect();
  });

  [3, 2].forEach((protocol) => {
    it(`should resolve argument-less (p)unsubscribe while the other kind stays subscribed (RESP${protocol})`, async function () {
      // The Redis Enterprise proxy stops answering commands on the connection
      // after an argument-less (P)UNSUBSCRIBE of a kind with no subscriptions.
      if (isReCluster()) {
        return this.skip();
      }
      const redis = new Redis({ protocol });
      await redis.subscribe("foo");
      expect(await redis.punsubscribe()).to.eql(1);
      await redis.psubscribe("f?oo", "b?ar");
      expect(await redis.punsubscribe()).to.eql(1);
      await redis.psubscribe("f?oo");
      expect(await redis.unsubscribe()).to.eql(1);
      redis.disconnect();
    });

    it(`should resolve an uppercase argument-less PUNSUBSCRIBE while a channel stays subscribed (RESP${protocol})`, async () => {
      const redis = new Redis({ protocol });
      await redis.subscribe("foo");
      await redis.psubscribe("f?oo");
      expect(await redis.call("PUNSUBSCRIBE")).to.eql(1);
      expect(await redis.call("UNSUBSCRIBE")).to.eql(0);
      redis.disconnect();
    });
  });

  it("should be able to send quit command in the subscriber mode", (done) => {
    const redis = new Redis();
    let pending = 1;
    redis.subscribe("foo", function () {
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

  it("should restore subscription after reconnecting(subscribe)", (done) => {
    const redis = new Redis();
    const pub = new Redis();
    redis.subscribe("foo", "bar", function () {
      redis.on("ready", function () {
        // Execute a random command to make sure that `subscribe`
        // is sent
        redis.ping(function () {
          let pending = 2;
          redis.on("message", function (channel, message) {
            if (!--pending) {
              redis.disconnect();
              pub.disconnect();
              done();
            }
          });
          pub.publish("foo", "hi1");
          pub.publish("bar", "hi2");
        });
      });
      redis.disconnect(true);
    });
  });

  it("should restore subscription after reconnecting(psubscribe)", (done) => {
    const redis = new Redis();
    const pub = new Redis();
    redis.psubscribe("fo?o", "ba?r", function () {
      redis.on("ready", function () {
        redis.ping(function () {
          let pending = 2;
          redis.on("pmessage", function (pattern, channel, message) {
            if (!--pending) {
              redis.disconnect();
              pub.disconnect();
              done();
            }
          });
          pub.publish("fo1o", "hi1");
          pub.publish("ba1r", "hi2");
        });
      });
      redis.disconnect(true);
    });
  });

  it("should unsubscribe when stringNumbers is enabled", async () => {
    const redis = new Redis({ stringNumbers: true });
    await redis.subscribe("foo");
    const count = await redis.unsubscribe();
    expect(count).to.eql("0");
    expect(await redis.set("foo", "bar")).to.eql("OK");
    redis.disconnect();
  });
});
