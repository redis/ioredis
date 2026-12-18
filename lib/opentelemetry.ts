import ClientRegistry from "./ClientRegistry";
import { PACKAGE_VERSION } from "./utils/version";

const DEFAULT_METRIC_GROUPS = ["connection-basic", "resiliency"] as const;
// Opt-in groups extend the supported list without changing the defaults.
const SUPPORTED_METRIC_GROUPS = DEFAULT_METRIC_GROUPS;
const DEFAULT_CONNECTION_BUCKETS = [
  0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10,
];

const METRICS_STATE = {
  INITIALIZING: "initializing",
  DISABLED: "disabled",
} as const;

type MetricsState = typeof METRICS_STATE[keyof typeof METRICS_STATE];

/** Metric groups accepted by {@link OpenTelemetry.init}. */
export type MetricGroup = typeof SUPPORTED_METRIC_GROUPS[number];

/** Package-wide options for {@link OpenTelemetry.init}. */
export interface ObservabilityConfig {
  /** Omit to initialize with metrics disabled. */
  metrics?: MetricConfig;
}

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

function loadApi(): typeof import("@opentelemetry/api") {
  try {
    return require("@opentelemetry/api");
  } catch (err) {
    if (
      err?.code === "MODULE_NOT_FOUND" &&
      typeof err.message === "string" &&
      err.message.startsWith("Cannot find module '@opentelemetry/api'")
    ) {
      throw new Error(
        "OpenTelemetry.init requires @opentelemetry/api. Install it with npm install @opentelemetry/api@1"
      );
    }
    throw err;
  }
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

function setupMetrics(config?: ObservabilityConfig) {
  const api = loadApi();
  const metrics = config?.metrics;
  if (!metrics?.enabled) {
    return METRICS_STATE.DISABLED;
  }

  const { enabledMetricGroups = DEFAULT_METRIC_GROUPS } = metrics;
  if (!Array.isArray(enabledMetricGroups)) {
    throw new TypeError("enabledMetricGroups must be an array");
  }
  if (enabledMetricGroups.length === 0) {
    return METRICS_STATE.DISABLED;
  }
  const groups = new Set<MetricGroup>(enabledMetricGroups);
  for (const group of groups) {
    if (!SUPPORTED_METRIC_GROUPS.includes(group)) {
      throw new TypeError(`Unsupported metric group: ${group}`);
    }
  }

  const buckets = normalizeConnectionBuckets(
    metrics.bucketsConnectionCreateTime
  );
  const meterProvider = metrics.meterProvider ?? api.metrics;
  return {
    enabledMetricGroups: groups,
    bucketsConnectionCreateTime: buckets,
    customAttributes: { ...metrics.customAttributes },
    meterProvider,
    meter: meterProvider.getMeter("ioredis", PACKAGE_VERSION),
    registry: groups.has("connection-basic") ? new ClientRegistry() : undefined,
  };
}

let state: MetricsState | ReturnType<typeof setupMetrics> | undefined;

/** @internal */
export function getClientRegistry(): ClientRegistry | undefined {
  return typeof state === "object" ? state.registry : undefined;
}

/** @internal */
export function resolveMetricAttributes(
  builtIn: OTelAttributes,
  client?: ClientMetricConfig
): OTelAttributes {
  const globalAttributes =
    typeof state === "object" ? state.customAttributes : undefined;
  return { ...builtIn, ...globalAttributes, ...client?.customAttributes };
}

/** Opt-in OpenTelemetry configuration. Importing ioredis leaves metrics disabled. */
export class OpenTelemetry {
  /**
   * Register a global meter provider first or pass `metrics.meterProvider`,
   * then call this method once before creating clients. Even disabled
   * initialization requires the optional peer `@opentelemetry/api` 1.x
   * (minimum 1.3.0).
   *
   * Validates the selection and retains one meter when enabled. This method
   * emits no metrics. The application owns SDK startup, export, flush and shutdown.
   *
   * Disabled settings and a no-op meter both count as successful initialization.
   * Reentrant and subsequent calls throw. If setup fails, fix the cause and retry.
   */
  static init(config?: ObservabilityConfig): void {
    if (state === METRICS_STATE.INITIALIZING) {
      throw new Error("OpenTelemetry initialization is already in progress");
    }
    if (state !== undefined) {
      throw new Error("OpenTelemetry already initialized");
    }

    state = METRICS_STATE.INITIALIZING;
    try {
      state = setupMetrics(config);
    } catch (err) {
      state = undefined;
      throw err;
    }
  }

  private constructor() {}
}
