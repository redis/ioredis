import { metrics, createNoopMeter } from "@opentelemetry/api";
import { expect } from "chai";
import * as sinon from "sinon";
import { loadCopy, trackSubscriptions } from "../helpers/otel";
import type { MetricConfig } from "../../lib";
import { readyChannel } from "../../lib/utils/diagnostics";
import { PACKAGE_VERSION } from "../../lib/utils/version";

describe("OpenTelemetry.init", () => {
  let Redis: typeof import("../../lib").Redis;
  let OpenTelemetry: typeof import("../../lib").OpenTelemetry;
  let getClientRegistry: typeof import("../../lib/opentelemetry").getClientRegistry;
  let clientId: typeof import("../../lib/utils/diagnostics").clientId;
  let globalGetMeter: sinon.SinonSpy;
  let tracking: ReturnType<typeof trackSubscriptions>;

  beforeEach(() => {
    tracking = trackSubscriptions();
    ({ Redis, OpenTelemetry, getClientRegistry, clientId } = loadCopy());
    globalGetMeter = sinon.spy(metrics, "getMeter");
  });

  afterEach(() => {
    tracking.restore();
    sinon.restore();
  });

  for (const group of ["connection-basic", "resiliency"] as const) {
    it(`creates only the instruments and listeners for ${group}`, () => {
      const meter = createNoopMeter();
      const create = sinon.spy(meter, "createCounter");
      const gauge = sinon.spy(meter, "createObservableGauge");
      OpenTelemetry.init({
        metrics: {
          enabled: true,
          enabledMetricGroups: [group, group],
          meterProvider: { getMeter: () => meter },
        },
      });
      expect(getClientRegistry()).to.exist;
      const connections = group === "connection-basic";
      expect(create.args.map(([name]) => name)).to.eql(
        connections
          ? ["redis.client.connection.handoff"]
          : ["redis.client.errors", "redis.client.maintenance.notifications"]
      );
      expect(gauge.callCount).to.equal(connections ? 1 : 0);
      expect(tracking.subscriptions.map((spy) => spy.callCount)).to.eql(
        connections ? [1, 1, 1, 1, 0, 0] : [0, 0, 0, 0, 1, 1]
      );
    });
  }

  it("rolls back partial gauge registration without removing other listeners", () => {
    const meter = createNoopMeter();
    const gauge = meter.createObservableGauge("test");
    const failure = new Error("callback registration failed");
    const add = sinon.stub(gauge, "addCallback").throws(failure);
    const remove = sinon.spy(gauge, "removeCallback");
    sinon.stub(meter, "createObservableGauge").returns(gauge);
    const config = {
      metrics: { enabled: true, meterProvider: { getMeter: () => meter } },
    };
    expect(() => OpenTelemetry.init(config)).to.throw(failure);
    for (const spy of tracking.subscriptions.slice(0, 4)) {
      // A leaked listener could silently ignore every event with an empty registry.
      expect(
        spy.firstCall.thisValue.unsubscribe(spy.firstCall.args[0])
      ).to.equal(false);
    }
    sinon.assert.calledOnceWithExactly(remove, add.firstCall.args[0]);
    const record = sinon.spy(meter.createHistogram("test"), "record");
    expect(getClientRegistry()).to.be.undefined;
    readyChannel.publish({ clientId: 1, createTimeMs: 250 });
    sinon.assert.calledOnce(tracking.independent);
    sinon.assert.notCalled(record);
    add.resetBehavior();
    OpenTelemetry.init(config);
    const client = new Redis({ lazyConnect: true });
    readyChannel.publish({ clientId: clientId(client), createTimeMs: 250 });
    sinon.assert.calledOnceWithExactly(record, 0.25, sinon.match.object);
    // A point event alone cannot make a waiting client eligible for the gauge.
    const observe = sinon.spy();
    add.lastCall.args[0]({ observe });
    sinon.assert.notCalled(observe);
    client.disconnect();
  });

  it("removes an installed gauge if the second group fails to initialize", () => {
    const meter = createNoopMeter();
    const gauge = meter.createObservableGauge("test");
    const add = sinon.spy(gauge, "addCallback");
    const remove = sinon.spy(gauge, "removeCallback");
    const create = sinon.stub(meter, "createCounter").callThrough();
    const failure = new Error("counter unavailable");
    create.withArgs("redis.client.maintenance.notifications").throws(failure);
    const config = {
      metrics: { enabled: true, meterProvider: { getMeter: () => meter } },
    };
    expect(() => OpenTelemetry.init(config)).to.throw(failure);
    expect(getClientRegistry()).to.be.undefined;
    sinon.assert.calledOnceWithExactly(remove, add.firstCall.args[0]);
    create.restore();
    OpenTelemetry.init(config);
    sinon.assert.calledTwice(add);
  });

  it("requests one versioned meter from the global API by default", () => {
    const config = { metrics: { enabled: true } };
    OpenTelemetry.init(config);
    expect(() => OpenTelemetry.init(config)).to.throw(/already initialized/);
    sinon.assert.calledOnceWithExactly(
      globalGetMeter,
      "ioredis",
      PACKAGE_VERSION
    );
  });

  it("retries a failed provider and rejects reentry during setup", () => {
    const failure = new Error("meter unavailable");
    const meterProvider = {
      getMeter: sinon.stub().callsFake(() => {
        expect(() => OpenTelemetry.init()).to.throw(/in progress/);
        expect(getClientRegistry()).to.be.undefined;
        return createNoopMeter();
      }),
    };
    meterProvider.getMeter.onFirstCall().throws(failure);
    const config = { metrics: { enabled: true, meterProvider } };

    expect(getClientRegistry()).to.be.undefined;
    expect(() => OpenTelemetry.init(config)).to.throw(failure);
    expect(getClientRegistry()).to.be.undefined;
    OpenTelemetry.init(config);
    const registry = getClientRegistry();
    expect(registry).to.exist;
    expect(() => OpenTelemetry.init()).to.throw(/already initialized/);
    expect(getClientRegistry()).to.equal(registry);
    sinon.assert.calledTwice(meterProvider.getMeter);
    sinon.assert.alwaysCalledWithExactly(
      meterProvider.getMeter,
      "ioredis",
      PACKAGE_VERSION
    );
    sinon.assert.notCalled(globalGetMeter);
  });

  it("validates the entire selection and boundaries before requesting a meter", () => {
    const init = (options: MetricConfig) =>
      OpenTelemetry.init({ metrics: { enabled: true, ...options } });
    expect(() =>
      // @ts-expect-error JavaScript callers can pass unsupported names.
      init({ enabledMetricGroups: ["resiliency", "unknown"] })
    ).to.throw(/metric group/);
    for (const buckets of [[], [-1], [NaN], [Infinity], [1, 1], [1, 0]]) {
      expect(() => init({ bucketsConnectionCreateTime: buckets })).to.throw(
        /bucketsConnectionCreateTime/
      );
    }
    sinon.assert.notCalled(globalGetMeter);
    init({
      enabledMetricGroups: ["resiliency", "resiliency"],
      bucketsConnectionCreateTime: Object.freeze([0, 0.001, 1]),
    });
    sinon.assert.calledOnce(globalGetMeter);
    expect(getClientRegistry()).to.exist;
  });

  for (const config of [
    undefined,
    { metrics: {} },
    { metrics: { enabled: false } },
    { metrics: { enabled: true, enabledMetricGroups: [] } },
  ]) {
    it(`stays disabled after init(${JSON.stringify(config)})`, () => {
      OpenTelemetry.init(config);
      expect(getClientRegistry()).to.be.undefined;
      expect(() => OpenTelemetry.init({ metrics: { enabled: true } })).to.throw(
        /already initialized/
      );
      sinon.assert.notCalled(globalGetMeter);
      tracking.subscriptions.forEach((spy) => sinon.assert.notCalled(spy));
    });
  }
});
