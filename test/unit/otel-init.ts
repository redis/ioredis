import { metrics } from "@opentelemetry/api";
import { expect } from "chai";
import * as sinon from "sinon";
import type { MetricConfig } from "../../lib";
import { PACKAGE_VERSION } from "../../lib/utils/version";

describe("OpenTelemetry.init", () => {
  // Load a fresh singleton for each test without resetting the application's copy.
  const modulePath = require.resolve("../../lib/opentelemetry");
  let original: NodeModule | undefined;
  let OpenTelemetry: typeof import("../../lib").OpenTelemetry;
  let getClientRegistry: typeof import("../../lib/opentelemetry").getClientRegistry;
  let globalGetMeter: sinon.SinonSpy;

  beforeEach(() => {
    original = require.cache[modulePath];
    delete require.cache[modulePath];
    ({ OpenTelemetry, getClientRegistry } = require(modulePath));
    globalGetMeter = sinon.spy(metrics, "getMeter");
  });

  afterEach(() => {
    sinon.restore();
    if (original) require.cache[modulePath] = original;
    else delete require.cache[modulePath];
  });

  it("selects the meter without creating any instruments", () => {
    const meter = new Proxy(
      {},
      {
        get() {
          throw new Error("unexpected instrument access");
        },
      }
    );
    OpenTelemetry.init({
      metrics: {
        enabled: true,
        enabledMetricGroups: ["connection-basic"],
        meterProvider: { getMeter: () => meter },
      },
    });
    expect(getClientRegistry()).to.exist;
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
        return {};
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
    });
  }
});
