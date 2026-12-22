import * as net from "net";
import * as tls from "tls";
import { StandaloneConnector } from "../../../lib/connectors";
import * as sinon from "sinon";
import { expect } from "chai";

describe("StandaloneConnector", () => {
  describe("connect()", () => {
    it("first tries path", async () => {
      const spy = sinon.spy(net, "createConnection");
      const connector = new StandaloneConnector({ port: 6379, path: "/tmp" });
      try {
        const stream = await connector.connect(() => {});
        stream.on("error", () => {});
      } catch (err) {
        // ignore errors
      }
      expect(spy.calledOnce).to.eql(true);
      connector.disconnect();
    });

    it("ignore path when port is set and path is null", async () => {
      const spy = sinon.spy(net, "createConnection");
      const connector = new StandaloneConnector({ port: 6379, path: null });
      await connector.connect(() => {});
      expect(spy.calledOnce).to.eql(true);
      expect(spy.firstCall.args[0]).to.eql({ port: 6379 });
      connector.disconnect();
    });

    it("supports tls", async () => {
      const spy = sinon.spy(tls, "connect");
      const connector = new StandaloneConnector({
        port: 6379,
        tls: { ca: "on", servername: "localhost", rejectUnauthorized: false },
      });
      await connector.connect(() => {});
      expect(spy.calledOnce).to.eql(true);
      expect(spy.firstCall.args[0]).to.eql({
        port: 6379,
        ca: "on",
        servername: "localhost",
        rejectUnauthorized: false,
      });
      connector.disconnect();
    });

    it("uses a redirect for the next connect only", async () => {
      const spy = sinon.spy(net, "createConnection");
      const connector = new StandaloneConnector({
        host: "localhost",
        port: 6379,
      });
      connector.redirectNextConnect({ host: "127.0.0.1", port: 6380 });
      (await connector.connect(() => {})).on("error", () => {});
      connector.disconnect();
      (await connector.connect(() => {})).on("error", () => {});
      connector.disconnect();
      expect(spy.firstCall.args[0]).to.eql({ host: "127.0.0.1", port: 6380 });
      expect(spy.secondCall.args[0]).to.eql({ host: "localhost", port: 6379 });
    });

    it("keeps the configured host as tls servername on a redirect", async () => {
      const spy = sinon.spy(tls, "connect");
      const connector = new StandaloneConnector({
        host: "endpoint.example.com",
        port: 6379,
        tls: { rejectUnauthorized: false },
      });
      connector.redirectNextConnect({ host: "127.0.0.1", port: 6380 });
      (await connector.connect(() => {})).on("error", () => {});
      connector.disconnect();
      expect(spy.firstCall.args[0]).to.eql({
        host: "127.0.0.1",
        port: 6380,
        rejectUnauthorized: false,
        servername: "endpoint.example.com",
      });
    });
  });
});
