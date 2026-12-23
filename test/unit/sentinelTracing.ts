import * as sinon from "sinon";
import { expect } from "chai";
import Redis from "../../lib/Redis";
import SentinelConnector from "../../lib/connectors/SentinelConnector";

describe("Sentinel tracing", () => {
  it("uses the resolved sentinel master address for server tracing", () => {
    const redis = new Redis({
      lazyConnect: true,
      name: "mymaster",
      sentinels: [{ host: "127.0.0.1", port: 26379 }],
    } as any);
    const connector = (redis as any)
      .connector as unknown as SentinelConnector;
    sinon.stub(connector, "getResolvedAddress").returns({
      host: "127.0.0.1",
      port: 36380,
    });

    try {
      expect(redis._getServerAddress()).to.eql({
        address: "127.0.0.1",
        port: 36380,
      });
    } finally {
      sinon.restore();
      redis.disconnect();
    }
  });
});
