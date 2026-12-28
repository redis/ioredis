import ClientRegistry from "./ClientRegistry";
import OTelMetrics, { type MetricConfig } from "./metrics";

/** Package-wide options for {@link OpenTelemetry.init}. */
export interface ObservabilityConfig {
  /** Omit to initialize with metrics disabled. */
  metrics?: MetricConfig;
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

let initializing = false;
let instance: { metrics?: OTelMetrics; registry?: ClientRegistry } | undefined;

/** @internal */
export function getClientRegistry(): ClientRegistry | undefined {
  return instance?.registry;
}

/** Opt-in OpenTelemetry configuration. Importing ioredis leaves metrics disabled. */
export class OpenTelemetry {
  /**
   * Register a global meter provider first or pass `metrics.meterProvider`,
   * then call this method once before creating clients. Even disabled
   * initialization requires the optional peer `@opentelemetry/api` 1.x
   * (minimum 1.3.0).
   *
   * Registers the selected instruments and listeners on one meter. The
   * connection gauge counts ready physical connections, including live MONITOR
   * connections, by their final attributes. Closed connections stop contributing
   * to the count, although cumulative readers may retain previous values.
   * The application owns SDK startup, export, flush and shutdown.
   *
   * Disabled settings and a no-op meter both count as successful initialization.
   * Reentrant and subsequent calls throw. If setup fails, fix the cause and retry.
   */
  static init(config?: ObservabilityConfig): void {
    if (initializing) {
      throw new Error("OpenTelemetry initialization is already in progress");
    }
    if (instance) {
      throw new Error("OpenTelemetry already initialized");
    }

    initializing = true;
    try {
      const metrics = OTelMetrics.create(loadApi(), config?.metrics);
      const registry = metrics && new ClientRegistry();
      if (metrics) metrics.install(registry);
      // Publish the complete instance only after setup succeeds.
      instance = { metrics, registry };
    } finally {
      initializing = false;
    }
  }

  private constructor() {}
}
