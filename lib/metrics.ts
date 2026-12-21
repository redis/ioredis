import { PACKAGE_VERSION } from "./utils/version";

const DEFAULT_METRIC_GROUPS = ["connection-basic", "resiliency"] as const;
const DEFAULT_CONNECTION_BUCKETS = [
  0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10,
];

/** Metric groups accepted by `OpenTelemetry.init`. */
export type MetricGroup = typeof DEFAULT_METRIC_GROUPS[number];

/** Low-cardinality attributes such as a service name or deployment region. */
export type OTelAttributes = Readonly<
  Record<string, string | number | boolean>
>;

/** The only metric settings a Redis client can override. */
export interface ClientMetricConfig {
  /** Client attributes override global attributes, which override built-in values. */
  customAttributes?: OTelAttributes;
}

/** Global metric settings shared by Redis and Cluster clients. */
export interface MetricConfig extends ClientMetricConfig {
  /** Enable meter selection. Defaults to false. */
  enabled?: boolean;
  /**
   * An application-owned OpenTelemetry MeterProvider. Defaults to the global
   * metrics API. Only getMeter is required, so the peer remains optional.
   */
  meterProvider?: {
    getMeter(name: string, version?: string): object;
  };
  /**
   * Replaces the default selection of `connection-basic` and `resiliency`.
   * Repeated groups count once. An empty list disables metrics.
   */
  enabledMetricGroups?: readonly MetricGroup[];
  /**
   * Nonempty, strictly increasing, finite, nonnegative boundaries in seconds.
   * The SDK selects the aggregation.
   * @default [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10]
   */
  bucketsConnectionCreateTime?: readonly number[];
}

function normalizeConnectionBuckets(
  input: readonly number[] = DEFAULT_CONNECTION_BUCKETS
): number[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError("bucketsConnectionCreateTime must be a nonempty array");
  }
  const buckets = [...input];
  let previous = -Infinity;
  for (const boundary of buckets) {
    if (!Number.isFinite(boundary) || boundary < 0 || boundary <= previous) {
      throw new RangeError(
        "bucketsConnectionCreateTime must contain strictly increasing, finite, nonnegative seconds"
      );
    }
    previous = boundary;
  }
  return buckets;
}

/** @internal */
export default class OTelMetrics {
  static create(
    api: { metrics: MetricConfig["meterProvider"] },
    config?: MetricConfig
  ): OTelMetrics | undefined {
    if (!config?.enabled) return;
    const { enabledMetricGroups = DEFAULT_METRIC_GROUPS } = config;
    if (!Array.isArray(enabledMetricGroups)) {
      throw new TypeError("enabledMetricGroups must be an array");
    }
    if (!enabledMetricGroups.length) return;

    const groups = new Set<MetricGroup>(enabledMetricGroups);
    for (const group of groups) {
      if (!DEFAULT_METRIC_GROUPS.includes(group)) {
        throw new TypeError(`Unsupported metric group: ${group}`);
      }
    }

    const buckets = normalizeConnectionBuckets(
      config.bucketsConnectionCreateTime
    );
    const provider = config.meterProvider ?? api.metrics;
    return new OTelMetrics(
      groups,
      buckets,
      { ...config.customAttributes },
      provider.getMeter("ioredis", PACKAGE_VERSION)
    );
  }

  private constructor(
    private readonly groups: ReadonlySet<MetricGroup>,
    private readonly buckets: number[],
    private readonly customAttributes: OTelAttributes,
    private readonly meter: object
  ) {}
}
