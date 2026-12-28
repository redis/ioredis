import ConnectionPool from "../../../lib/cluster/ConnectionPool";
import ClusterSubscriber from "../../../lib/cluster/ClusterSubscriber";
import Redis from "../../../lib/Redis";
import { EventEmitter } from "events";
import MockServer from "../../helpers/mock_server";
import { expect } from "chai";
import * as sinon from "sinon";
import { AddressInfo, createServer, Socket } from "net";

describe("ClusterSubscriber", () => {
  it("uses the node's connectTimeout when the TLS handshake stalls", async () => {
    let socket: Socket;
    // Accept TCP connections without replying to the TLS handshake.
    const server = createServer((connection) => {
      socket = connection;
    });
    const pool = new ConnectionPool({
      connectTimeout: 50,
      tls: { rejectUnauthorized: false },
    });
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const { port } = server.address() as AddressInfo;
      pool.findOrCreate({ host: "127.0.0.1", port });
      subscriber.start();

      const client = subscriber.getInstance();
      expect(client.options.connectTimeout).to.equal(50);

      const errors: Error[] = [];
      client.on("error", (error) => errors.push(error));
      const connectionError = await client.connect().then(
        () => undefined,
        (error) => error
      );

      expect(connectionError).to.be.instanceOf(Error);
      expect(errors).to.have.lengthOf(1);
      expect(errors[0]).to.have.property("code", "ETIMEDOUT");
    } finally {
      subscriber.stop();
      pool.reset([]);
      socket?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("inherits the replacement node's connectTimeout, including zero", () => {
    const pool = new ConnectionPool({ connectTimeout: 50 });
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());
    const node = { host: "127.0.0.1", port: 30000 };

    try {
      pool.findOrCreate(node);
      subscriber.start();
      const original = subscriber.getInstance();

      pool.recreate({ ...node, connectTimeout: 0 });
      const replacement = subscriber.getInstance();

      expect(replacement).not.to.equal(original);
      expect(replacement.options.connectTimeout).to.equal(0);
    } finally {
      subscriber.stop();
      pool.reset([]);
    }
  });

  it("inherits socket options from the selected node", () => {
    const pool = new ConnectionPool({
      commandTimeout: 100,
      socketTimeout: 200,
      keepAlive: 300,
      noDelay: false,
      family: 6,
    });
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    try {
      pool.findOrCreate({ host: "127.0.0.1", port: 30000 });
      subscriber.start();

      const { options } = subscriber.getInstance();
      expect(options.socketTimeout).to.equal(200);
      expect(options.keepAlive).to.equal(300);
      expect(options.noDelay).to.equal(false);
      expect(options.family).to.equal(6);
    } finally {
      subscriber.stop();
      pool.reset([]);
    }
  });

  it("waits between attempts while no node accepts connections", async () => {
    const server = new MockServer(30001, (argv) => {
      if (argv[0] === "subscribe") {
        return ["subscribe", argv[1], 1];
      }
    });
    // Never connected, so the outage does not remove it from the pool.
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    try {
      pool.findOrCreate({ host: "127.0.0.1", port: 30001 });
      subscriber.start();
      const first = subscriber.getInstance();
      await first.subscribe("news");

      const connect = sinon.spy(Redis.prototype, "connect");
      await server.disconnectPromise();
      await new Promise((resolve) => setTimeout(resolve, 500));
      connect.restore();

      expect(connect.callCount).to.be.within(2, 6);
      // Every attempt disconnects the last working subscriber again.
      expect(first.stream.listenerCount("close")).to.be.at.most(1);

      const replacement = new MockServer(30001, server.handler);
      await new Promise<void>((resolve) =>
        replacement.once("connect", resolve)
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      const current = subscriber.getInstance();
      expect(current.status).to.equal("ready");
      expect(current.condition.subscriber.channels("subscribe")).to.eql([
        "news",
      ]);
    } finally {
      subscriber.stop();
      pool.reset([]);
    }
  });

  it("tries every node without waiting before it waits", async () => {
    const handler = (argv) =>
      argv[0] === "subscribe" ? ["subscribe", argv[1], 1] : undefined;

    // The next node is random, so do it a few times.
    for (let i = 0; i < 8; i++) {
      const ports = [30001, 30002, 30003];
      const servers = ports.map((port) => new MockServer(port, handler));
      const pool = new ConnectionPool({});
      const subscriber = new ClusterSubscriber(pool, new EventEmitter());

      try {
        for (const port of ports) {
          pool.findOrCreate({ host: "127.0.0.1", port });
        }
        subscriber.start();
        await subscriber.getInstance().subscribe("news");

        // Only one node is left, and it is not the one in use.
        const used = ports.indexOf(subscriber.getInstance().options.port);
        servers[(used + 1) % 3].disconnect();
        servers[used].disconnect();
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(subscriber.getInstance().status).to.equal("ready");
      } finally {
        subscriber.stop();
        pool.reset([]);
        await Promise.all(servers.map((server) => server.disconnectPromise()));
      }
    }
  });

  it("does not select a new subscriber after stop() during the wait", async () => {
    const server = new MockServer(30001, (argv) => {
      if (argv[0] === "subscribe") {
        return ["subscribe", argv[1], 1];
      }
    });
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    pool.findOrCreate({ host: "127.0.0.1", port: 30001 });
    subscriber.start();
    await subscriber.getInstance().subscribe("news");
    await server.disconnectPromise();
    await new Promise((resolve) => setTimeout(resolve, 150));

    subscriber.stop();
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(subscriber.getInstance()).to.equal(null);
    pool.reset([]);
  });

  it("reconnects without waiting after a connection that worked", async () => {
    const server = new MockServer(30001, (argv) => {
      if (argv[0] === "subscribe") {
        return ["subscribe", argv[1], 1];
      }
    });
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    try {
      pool.findOrCreate({ host: "127.0.0.1", port: 30001 });
      subscriber.start();
      await subscriber.getInstance().subscribe("news");
      await new Promise((resolve) => setTimeout(resolve, 150));

      const start = Date.now();
      const reconnected = new Promise<void>((resolve) =>
        server.once("connect", () => resolve())
      );
      server.getAllClients().forEach((client) => client.destroy());
      await reconnected;
      expect(Date.now() - start).to.be.below(80);
    } finally {
      subscriber.stop();
      pool.reset([]);
      await server.disconnectPromise();
    }
  });

  it("ignores a previous subscriber that ends after stop()", async () => {
    let subscribes = 0;
    const server = new MockServer(30001, (argv, _socket, flags) => {
      if (argv[0] === "subscribe") {
        // The second subscriber never finishes subscribing again.
        flags.hang = ++subscribes === 2;
        return ["subscribe", argv[1], 1];
      }
    });
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    try {
      pool.findOrCreate({ host: "127.0.0.1", port: 30001 });
      subscriber.start();
      await subscriber.getInstance().subscribe("news");
      await new Promise((resolve) => setTimeout(resolve, 150));
      server.getAllClients().forEach((client) => client.destroy());
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(subscribes).to.equal(2);

      const previous = subscriber.getInstance();
      const ended = new Promise((resolve) => previous.once("end", resolve));
      subscriber.stop();
      subscriber.start();
      const current = subscriber.getInstance();
      await ended;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(subscriber.getInstance()).to.equal(current);
    } finally {
      subscriber.stop();
      pool.reset([]);
      await server.disconnectPromise();
    }
  });

  it("selects from all node roles by default", () => {
    const pool = new ConnectionPool({});
    const getNodes = sinon.spy(pool, "getNodes");
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    subscriber.start();
    expect(subscriber.getInstance()).to.eql(null);

    pool.findOrCreate({ host: "127.0.0.1", port: 30000, readOnly: true }, true);

    expect(getNodes.calledWith("all")).to.eql(true);
    expect(subscriber.getInstance().options.port).to.eql(30000);

    subscriber.stop();
    pool.reset([]);
    sinon.restore();
  });

  it("selects only master nodes when configured", () => {
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(
      pool,
      new EventEmitter(),
      "master"
    );

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 });
    pool.findOrCreate({ host: "127.0.0.1", port: 30001 }, true);

    subscriber.start();

    expect(subscriber.getInstance().options.port).to.eql(30000);

    subscriber.stop();
    pool.reset([]);
  });

  it("selects only slave nodes when configured", () => {
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter(), "slave");

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 });
    pool.findOrCreate({ host: "127.0.0.1", port: 30001 }, true);

    subscriber.start();

    expect(subscriber.getInstance().options.port).to.eql(30001);

    subscriber.stop();
    pool.reset([]);
  });

  it("waits for topology discovery to finish before selecting a role", () => {
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter(), "slave");

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 });
    subscriber.start();

    expect(subscriber.getInstance()).to.eql(null);

    pool.findOrCreate({ host: "127.0.0.1", port: 30001 }, true);
    expect(subscriber.getInstance()).to.eql(null);

    subscriber.selectSubscriberIfNeeded();

    expect(subscriber.getInstance().options.port).to.eql(30001);

    subscriber.stop();
    pool.reset([]);
  });

  it("selects an existing node after it becomes eligible", () => {
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter(), "slave");

    const node = pool.findOrCreate({ host: "127.0.0.1", port: 30000 });
    sinon.stub(node, "readonly").resolves("OK");
    subscriber.start();

    expect(subscriber.getInstance()).to.eql(null);

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 }, true);
    subscriber.selectSubscriberIfNeeded();

    expect(subscriber.getInstance().options.port).to.eql(30000);

    subscriber.stop();
    pool.reset([]);
    sinon.restore();
  });

  (
    [
      {
        subscriberNodeRole: "master",
        nextNodeRole: "slave",
      },
      {
        subscriberNodeRole: "slave",
        nextNodeRole: "master",
      },
    ] as const
  ).forEach(({ subscriberNodeRole, nextNodeRole }) => {
    it(`keeps the current ${subscriberNodeRole} subscriber when its node becomes a ${nextNodeRole}`, () => {
      const pool = new ConnectionPool({});
      const subscriber = new ClusterSubscriber(
        pool,
        new EventEmitter(),
        subscriberNodeRole
      );

      const node = pool.findOrCreate(
        { host: "127.0.0.1", port: 30000 },
        subscriberNodeRole === "slave"
      );
      sinon
        .stub(node, nextNodeRole === "slave" ? "readonly" : "readwrite")
        .resolves("OK");

      subscriber.start();
      const original = subscriber.getInstance();

      pool.findOrCreate(
        { host: "127.0.0.1", port: 30000 },
        nextNodeRole === "slave"
      );

      expect(subscriber.getInstance()).to.equal(original);

      subscriber.stop();
      pool.reset([]);
      sinon.restore();
    });
  });

  it("cleans up subscribers when selecting a new one", async () => {
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    let rejectSubscribes = false;
    const server = new MockServer(30000, (argv) => {
      if (rejectSubscribes && argv[0] === "subscribe") {
        return new Error("Failed to subscribe");
      }
      return "OK";
    });

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 });

    subscriber.start();
    await subscriber.getInstance().subscribe("foo");
    rejectSubscribes = true;

    subscriber.start();
    await subscriber.getInstance().echo("hello");

    subscriber.start();
    await subscriber.getInstance().echo("hello");

    expect(server.getAllClients()).to.have.lengthOf(1);
    subscriber.stop();
    pool.reset([]);
  });

  it("sets correct connection name when connectionName is set", async () => {
    const pool = new ConnectionPool({ connectionName: "test" });
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    const clientNames = [];
    new MockServer(30000, (argv) => {
      if (argv[0] === "client" && argv[1] === "setname") {
        clientNames.push(argv[2]);
      }
    });

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 });

    subscriber.start();
    await subscriber.getInstance().subscribe("foo");
    subscriber.stop();
    pool.reset([]);

    expect(clientNames).to.eql(["ioredis-cluster(subscriber):test"]);
  });

  it("sets correct connection name when connectionName is absent", async () => {
    const pool = new ConnectionPool({});
    const subscriber = new ClusterSubscriber(pool, new EventEmitter());

    const clientNames = [];
    new MockServer(30000, (argv) => {
      if (argv[0] === "client" && argv[1] === "setname") {
        clientNames.push(argv[2]);
      }
    });

    pool.findOrCreate({ host: "127.0.0.1", port: 30000 });

    subscriber.start();
    await subscriber.getInstance().subscribe("foo");
    subscriber.stop();
    pool.reset([]);

    expect(clientNames).to.eql(["ioredis-cluster(subscriber)"]);
  });
});
