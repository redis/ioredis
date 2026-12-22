import Redis from "../../lib/Redis";
import { expect } from "chai";
import MockServer from "../helpers/mock_server";

const READONLY = "READONLY You can't write against a read only replica.";
const ENDPOINT_PORT = 30101;
const PRIMARY_PORT = 30102;

// A node of a replication group. `role()` decides, per call, whether the node
// is the primary (writes succeed) or a replica of `PRIMARY_PORT`.
function node(port: number, role: () => "master" | "slave", log: string[]) {
  return new MockServer(port, (argv) => {
    const cmd = String(argv[0]).toLowerCase();
    if (cmd === "info") {
      return role() === "master"
        ? "# Replication\r\nrole:master\r\nconnected_slaves:1\r\n"
        : `# Replication\r\nrole:slave\r\nmaster_host:127.0.0.1\r\nmaster_port:${PRIMARY_PORT}\r\nmaster_link_status:up\r\n`;
    }
    if (cmd === "set" || cmd === "incr") {
      if (role() !== "master") {
        return new Error(READONLY);
      }
      log.push(`${port} ${cmd}`);
      return cmd === "incr" ? 1 : MockServer.REDIS_OK;
    }
    if (cmd === "get") {
      return "value";
    }
  });
}

describe("followPrimary", () => {
  it("is off by default: READONLY reaches the caller", async () => {
    const log: string[] = [];
    node(ENDPOINT_PORT, () => "slave", log);
    node(PRIMARY_PORT, () => "master", log);
    const redis = new Redis({ port: ENDPOINT_PORT });
    try {
      await redis.set("k", "v");
      expect.fail("set should have failed");
    } catch (err) {
      expect(err.message).to.eql(READONLY);
    }
    expect(log).to.eql([]);
    redis.disconnect();
  });

  it("follows a replica to its primary on connect", async () => {
    const log: string[] = [];
    node(ENDPOINT_PORT, () => "slave", log);
    node(PRIMARY_PORT, () => "master", log);
    const redis = new Redis({ port: ENDPOINT_PORT, followPrimary: true });

    expect(await redis.set("k", "v")).to.eql("OK");
    expect(log).to.eql([`${PRIMARY_PORT} set`]);
    expect(redis.stream.remotePort).to.eql(PRIMARY_PORT);
    redis.disconnect();
  });

  it("moves to the new primary after a failover and resends the write", async () => {
    const log: string[] = [];
    let failedOver = false;
    // The endpoint keeps pointing at the old primary, now a replica.
    node(ENDPOINT_PORT, () => (failedOver ? "slave" : "master"), log);
    node(PRIMARY_PORT, () => (failedOver ? "master" : "slave"), log);
    const redis = new Redis({ port: ENDPOINT_PORT, followPrimary: true });
    const errors: Error[] = [];
    redis.on("error", (err) => errors.push(err));

    expect(await redis.incr("n")).to.eql(1);
    failedOver = true;
    const started = Date.now();
    const results = await Promise.all([
      redis.incr("n"),
      redis.set("k", "v"),
      redis.get("k"),
    ]);
    expect(results).to.eql([1, "OK", "value"]);
    // No retryStrategy back-off on the way.
    expect(Date.now() - started).to.be.below(200);
    expect(log).to.eql([
      `${ENDPOINT_PORT} incr`,
      `${PRIMARY_PORT} incr`,
      `${PRIMARY_PORT} set`,
    ]);
    expect(errors).to.eql([]);

    // Later reconnects start from the configured endpoint again.
    expect(await redis.incr("n")).to.eql(1);
    expect(redis.options.port).to.eql(ENDPOINT_PORT);
    redis.disconnect();
  });

  it("does not replay a command that was part of MULTI", async () => {
    const log: string[] = [];
    let failedOver = false;
    new MockServer(ENDPOINT_PORT, (argv) => {
      const cmd = String(argv[0]).toLowerCase();
      if (cmd === "info") {
        return failedOver
          ? `role:slave\r\nmaster_host:127.0.0.1\r\nmaster_port:${PRIMARY_PORT}\r\n`
          : "role:master\r\n";
      }
      if (cmd === "multi") return MockServer.REDIS_OK;
      if (cmd === "set") return new Error(READONLY);
      if (cmd === "exec") {
        return new Error(
          "EXECABORT Transaction discarded because of previous errors."
        );
      }
    });
    node(PRIMARY_PORT, () => "master", log);
    const redis = new Redis({ port: ENDPOINT_PORT, followPrimary: true });
    await redis.ping();
    failedOver = true;

    try {
      await redis.multi().set("k", "v").exec();
      expect.fail("exec should have failed");
    } catch (err) {
      expect(err.message).to.match(/EXECABORT|aborted/);
    }
    expect(log).to.eql([]);
    // ...but the client did move to the primary.
    expect(await redis.set("k", "v")).to.eql("OK");
    expect(log).to.eql([`${PRIMARY_PORT} set`]);
    redis.disconnect();
  });

  it("backs off with retryStrategy when no primary can be found", async () => {
    let infos = 0;
    new MockServer(ENDPOINT_PORT, (argv) => {
      if (String(argv[0]).toLowerCase() === "info") {
        infos += 1;
        return "role:slave\r\nmaster_host:?\r\nmaster_port:0\r\n";
      }
    });
    const delays: number[] = [];
    const redis = new Redis({
      port: ENDPOINT_PORT,
      followPrimary: true,
      retryStrategy(times) {
        delays.push(times);
        return times < 3 ? 10 : null;
      },
    });
    await new Promise((resolve) => redis.once("end", resolve));
    expect(redis.status).to.eql("end");
    expect(delays).to.eql([1, 2, 3]);
    expect(infos).to.eql(3);
  });

  it("stops following replicas after a few hops in a row", async () => {
    let infos = 0;
    // Two replicas that report each other as primary.
    for (const [port, other] of [
      [ENDPOINT_PORT, PRIMARY_PORT],
      [PRIMARY_PORT, ENDPOINT_PORT],
    ]) {
      new MockServer(port, (argv) => {
        if (String(argv[0]).toLowerCase() === "info") {
          infos += 1;
          return `role:slave\r\nmaster_host:127.0.0.1\r\nmaster_port:${other}\r\n`;
        }
      });
    }
    let retries = 0;
    const redis = new Redis({
      port: ENDPOINT_PORT,
      followPrimary: true,
      retryStrategy() {
        retries += 1;
        return retries < 2 ? 10 : null;
      },
    });
    await new Promise((resolve) => redis.once("end", resolve));
    // Per round: the configured node plus 3 immediate hops, then a back-off.
    expect(infos).to.eql(8);
    expect(retries).to.eql(2);
  });
});
