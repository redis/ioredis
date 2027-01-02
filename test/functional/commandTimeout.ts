import { expect } from "chai";
import * as sinon from "sinon";
import Redis from "../../lib/Redis";
import MockServer from "../helpers/mock_server";

describe("commandTimeout", () => {
  it("rejects if command timed out", (done) => {
    const server = new MockServer(30001, (argv, socket, flags) => {
      if (argv[0] === "hget") {
        flags.hang = true;
        return;
      }
    });

    const redis = new Redis({ port: 30001, commandTimeout: 1000 });
    const clock = sinon.useFakeTimers();
    redis.hget("foo", (err) => {
      expect(err.message).to.eql("Command timed out");
      clock.restore();
      redis.disconnect();
      server.disconnect(() => done());
    });
    clock.tick(1000);
  });

  it("does not leak timers for commands in offline queue", async () => {
    const server = new MockServer(30001);

    const redis = new Redis({ port: 30001, commandTimeout: 1000 });
    const clock = sinon.useFakeTimers();
    await redis.hget("foo");
    expect(clock.countTimers()).to.eql(0);
    clock.restore();
    redis.disconnect();
    await server.disconnectPromise();
  });

  it("resets the connection when a command times out inside MULTI", async () => {
    const sockets = new Set<unknown>();
    let hungOnce = false;
    const server = new MockServer(30002, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        return "OK";
      }
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
      if (cmd === "get" && argv[1] === "victim") {
        return "expected_value";
      }
    });

    const redis = new Redis({
      port: 30002,
      commandTimeout: 150,
      enableReadyCheck: false,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    try {
      await redis.call("MULTI");
      let timedOut = false;
      try {
        await redis.call("GET", "slow");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);

      const val = await redis.get("victim");
      expect(val).to.eql("expected_value");
      expect(sockets.size).to.be.greaterThan(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("resets the connection when a command times out under active WATCH", async () => {
    const sockets = new Set<unknown>();
    let hungOnce = false;
    const server = new MockServer(30003, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "watch") {
        return "OK";
      }
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
      if (cmd === "get" && argv[1] === "victim") {
        return "clean_value";
      }
    });

    const redis = new Redis({
      port: 30003,
      commandTimeout: 150,
      enableReadyCheck: false,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    let watchingAtClose = false;
    redis.once("close", () => {
      watchingAtClose = Boolean(redis.condition?.watching);
    });

    try {
      await redis.call("WATCH", "watched_key");
      let timedOut = false;
      try {
        await redis.call("GET", "slow");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);

      const val = await redis.get("victim");
      expect(val).to.eql("clean_value");
      expect(watchingAtClose).to.eql(true);
      expect(sockets.size).to.be.greaterThan(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("does not replay a timed-out command inside MULTI on reconnect", async () => {
    const sockets = new Set<unknown>();
    let incrCount = 0;
    const server = new MockServer(30005, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        return "OK";
      }
      if (cmd === "incr" && argv[1] === "counter") {
        incrCount += 1;
        if (incrCount === 1) {
          flags.hang = true;
          return;
        }
        return incrCount;
      }
      if (cmd === "get" && argv[1] === "victim") {
        return "expected_value";
      }
    });

    const redis = new Redis({
      port: 30005,
      commandTimeout: 150,
      enableReadyCheck: false,
      autoResendUnfulfilledCommands: true,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    try {
      await redis.call("MULTI");
      let timedOut = false;
      try {
        await redis.call("INCR", "counter");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);

      const val = await redis.get("victim");
      expect(val).to.eql("expected_value");
      expect(sockets.size).to.be.greaterThan(1);
      expect(incrCount).to.eql(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("does not replay a timed-out MULTI itself on reconnect", async () => {
    const sockets = new Set<unknown>();
    let multiCount = 0;
    const server = new MockServer(30006, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        multiCount += 1;
        if (multiCount === 1) {
          flags.hang = true;
          return;
        }
        return "OK";
      }
      if (cmd === "get" && argv[1] === "victim") {
        return "expected_value";
      }
    });

    const redis = new Redis({
      port: 30006,
      commandTimeout: 150,
      enableReadyCheck: false,
      autoResendUnfulfilledCommands: true,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    try {
      let timedOut = false;
      try {
        await redis.call("MULTI");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);

      const val = await redis.get("victim");
      expect(val).to.eql("expected_value");
      expect(sockets.size).to.be.greaterThan(1);
      expect(multiCount).to.eql(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("resets the connection when a command inside a pipelined multi times out", async () => {
    const sockets = new Set<unknown>();
    let setCount = 0;
    const server = new MockServer(30007, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        return "OK";
      }
      if (cmd === "set" && argv[1] === "k") {
        setCount += 1;
        if (setCount === 1) {
          flags.hang = true;
          return;
        }
        return "OK";
      }
      if (cmd === "exec") {
        flags.hang = true;
        return;
      }
      if (cmd === "get" && argv[1] === "victim") {
        return "expected_value";
      }
    });

    const redis = new Redis({
      port: 30007,
      commandTimeout: 150,
      enableReadyCheck: false,
      autoResendUnfulfilledCommands: true,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    try {
      let failed = false;
      try {
        await redis.multi().set("k", "v").exec();
      } catch (err) {
        failed = err instanceof Error;
      }
      expect(failed).to.eql(true);

      const val = await redis.get("victim");
      expect(val).to.eql("expected_value");
      expect(sockets.size).to.be.greaterThan(1);
      expect(setCount).to.eql(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("restores inMulti if the server rejects MULTI with a ReplyError", async () => {
    const sockets = new Set<unknown>();
    let hungOnce = false;
    const server = new MockServer(30008, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        return new Error("NOPERM this user has no permissions to run 'multi'");
      }
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
    });

    const redis = new Redis({
      port: 30008,
      commandTimeout: 150,
      enableReadyCheck: false,
    });
    redis.on("error", () => {});

    try {
      let multiRejected = false;
      try {
        await redis.call("MULTI");
      } catch (err) {
        multiRejected = err.message.includes("NOPERM");
      }
      expect(multiRejected).to.eql(true);
      expect(redis.condition?.inMulti).to.eql(false);

      let timedOut = false;
      try {
        await redis.get("slow");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);
      expect(sockets.size).to.eql(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("keeps inMulti active when a nested MULTI is rejected with a ReplyError", async () => {
    const sockets = new Set<unknown>();
    let multiCount = 0;
    let hungOnce = false;
    const server = new MockServer(30009, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        multiCount += 1;
        if (multiCount === 1) {
          return "OK";
        }
        return new Error("ERR MULTI calls can not be nested");
      }
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
      if (cmd === "get" && argv[1] === "victim") {
        return "clean_value";
      }
    });

    const redis = new Redis({
      port: 30009,
      commandTimeout: 150,
      enableReadyCheck: false,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    try {
      await redis.call("MULTI");
      let nestedRejected = false;
      try {
        await redis.call("MULTI");
      } catch (err) {
        nestedRejected = err.message.includes("nested");
      }
      expect(nestedRejected).to.eql(true);
      expect(redis.condition?.inMulti).to.eql(true);

      let timedOut = false;
      try {
        await redis.call("GET", "slow");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);

      const val = await redis.get("victim");
      expect(val).to.eql("clean_value");
      expect(sockets.size).to.be.greaterThan(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("restores watching if the server rejects WATCH with a ReplyError", async () => {
    const sockets = new Set<unknown>();
    let hungOnce = false;
    const server = new MockServer(30010, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "watch") {
        return new Error("NOPERM this user has no permissions to run 'watch'");
      }
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
    });

    const redis = new Redis({
      port: 30010,
      commandTimeout: 150,
      enableReadyCheck: false,
    });
    redis.on("error", () => {});

    try {
      let watchRejected = false;
      try {
        await redis.call("WATCH", "k");
      } catch (err) {
        watchRejected = err.message.includes("NOPERM");
      }
      expect(watchRejected).to.eql(true);
      expect(redis.condition?.watching).to.eql(false);

      let timedOut = false;
      try {
        await redis.get("slow");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);
      expect(sockets.size).to.eql(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("keeps the connection open without scanning commandQueue when a stateless command times out", async () => {
    const sockets = new Set<unknown>();
    let hungOnce = false;
    const server = new MockServer(30004, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
      if (cmd === "ping") {
        return "PONG";
      }
    });

    const redis = new Redis({
      port: 30004,
      commandTimeout: 150,
      enableReadyCheck: false,
    });
    redis.on("error", () => {});

    let peekSpy: sinon.SinonSpy | undefined;
    try {
      await redis.ping();
      expect(sockets.size).to.eql(1);

      peekSpy = sinon.spy(redis.commandQueue, "peekAt");

      let timedOut = false;
      try {
        await redis.get("slow");
      } catch (err) {
        timedOut = err.message === "Command timed out";
      }
      expect(timedOut).to.eql(true);
      expect(sockets.size).to.eql(1);
      expect(redis.commandQueue.length).to.eql(1);
      expect(peekSpy.called).to.eql(false);
    } finally {
      peekSpy?.restore();
      redis.disconnect();
      await server.disconnectPromise();
    }
  });

  it("aborts offline fragments of an abandoned non-pipelined MULTI while keeping post-EXEC commands", async () => {
    const sockets = new Set<unknown>();
    let incrCount = 0;
    let hungOnce = false;
    const server = new MockServer(30011, (argv, socket, flags) => {
      sockets.add(socket);
      const cmd = argv[0].toLowerCase();
      if (cmd === "multi") {
        return "OK";
      }
      if (cmd === "get" && argv[1] === "slow" && !hungOnce) {
        hungOnce = true;
        flags.hang = true;
        return;
      }
      if (cmd === "incr") {
        incrCount += 1;
        return incrCount;
      }
      if (cmd === "get" && argv[1] === "after") {
        return "after_ok";
      }
    });

    const redis = new Redis({
      port: 30011,
      commandTimeout: 150,
      enableReadyCheck: false,
      retryStrategy: () => 10,
    });
    redis.on("error", () => {});

    try {
      await redis.multi({ pipeline: false });
      const slowPromise = redis.get("slow");

      // Wait briefly so the paused offline commands have a later timeout
      // deadline than the in-flight GET and survive the 10ms reconnect.
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Simulate paused writes (as during a maintenance handoff) so the
      // remaining manual transaction commands and a subsequent stateless read
      // sit in offlineQueue when the in-flight GET times out.
      let writePaused = true;
      (redis as any).maintenanceManager = {
        isWritePaused: () => writePaused,
        commandTimeoutPolicy: () => null,
        handleConnectionClose: () => {
          writePaused = false;
          return false;
        },
      };
      const incrPromise = redis.incr("counter");
      const execPromise = redis.exec();
      const afterPromise = redis.get("after");

      let slowErr: Error | undefined;
      try {
        await slowPromise;
      } catch (err) {
        slowErr = err;
      }
      expect(slowErr?.message).to.eql("Command timed out");

      let incrErr: Error | undefined;
      try {
        await incrPromise;
      } catch (err) {
        incrErr = err;
      }
      expect(incrErr?.name).to.eql("AbortError");

      let execErr: Error | undefined;
      try {
        await execPromise;
      } catch (err) {
        execErr = err;
      }
      expect(execErr?.name).to.eql("AbortError");

      const afterVal = await afterPromise;
      expect(afterVal).to.eql("after_ok");
      expect(incrCount).to.eql(0);
      expect(sockets.size).to.be.greaterThan(1);
    } finally {
      redis.disconnect();
      await server.disconnectPromise();
    }
  });
});
