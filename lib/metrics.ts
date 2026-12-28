import type { Meter, ObservableResult } from "@opentelemetry/api";
import type ClientRegistry from "./ClientRegistry";
import type { ClientAttributes } from "./ClientRegistry";
import {
  closedChannel,
  DiagnosticChannel,
  errorChannel,
  handoffChannel,
  maintenanceChannel,
  readyChannel,
  relaxedChannel,
} from "./utils/diagnostics";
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
  /** Collect metrics for the selected groups. Defaults to false. */
  enabled?: boolean;
  /**
   * An application-owned OpenTelemetry MeterProvider. Defaults to the global
   * metrics API. Its getMeter method must return an OpenTelemetry meter.
   */
  meterProvider?: {
    getMeter(name: string, version?: string): object;
  };
  /**
   * Replaces the default selection of `connection-basic` and `resiliency`.
   * `connection-basic` observes ready clients, timeout relaxation and successful
   * handoffs. Creation time covers each physical connection through readiness,
   * including a replacement connection, and excludes the rest of the handoff.
   * `resiliency` counts maintenance notifications and error events, including
   * handled retries such as `NOSCRIPT` during script fallback. A rejected
   * `EXEC` counts once. Errors inside its result array do not count.
   * Repeated groups count once. An empty list disables metrics.
   */
  enabledMetricGroups?: readonly MetricGroup[];
  /**
   * Nonempty, strictly increasing, finite, nonnegative boundaries in seconds.
   * Passed as explicit bucket advice. The SDK selects the aggregation.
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

const defaults = {
  "db.system.name": "redis",
  "redis.client.library": `ioredis:${PACKAGE_VERSION}`,
};

function attributeKey(attributes: OTelAttributes): string {
  const parts: string[] = [];
  for (const name of Object.keys(attributes).sort()) {
    const value = attributes[name];
    // JSON alone maps all non-finite numbers to null. Keep the type as well
    // so a number or boolean never matches its string representation.
    parts.push(name, typeof value, String(value));
  }
  return JSON.stringify(parts);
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
      provider.getMeter("ioredis", PACKAGE_VERSION) as Meter
    );
  }

  private constructor(
    private readonly groups: ReadonlySet<MetricGroup>,
    private readonly buckets: number[],
    private readonly customAttributes: OTelAttributes,
    private readonly meter: Meter
  ) {}

  install(registry: ClientRegistry): void {
    const { meter, groups, buckets } = this;
    const cleanup: (() => void)[] = [];
    function subscribe<T extends { clientId?: number }>(
      channel: DiagnosticChannel<T>,
      record: (event: T, client: ClientAttributes) => void
    ) {
      const listener = (event: T) => {
        try {
          const client = registry.getAttributes(event.clientId);
          if (client) record(event, client);
        } catch {
          // Instrumentation failures must not escape diagnostics_channel.
        }
      };
      cleanup.push(() => channel.unsubscribe(listener));
      channel.subscribe(listener);
    }

    try {
      if (groups.has("connection-basic")) {
        const connectionCount = meter.createObservableGauge(
          "redis.client.connection.count",
          {
            unit: "{connection}",
            description: "Current number of active connections",
          }
        );
        const createTime = meter.createHistogram(
          "db.client.connection.create_time",
          {
            unit: "s",
            description:
              "Time taken to create a new connection to the Redis server",
            advice: { explicitBucketBoundaries: buckets },
          }
        );
        const relaxed = meter.createUpDownCounter(
          "redis.client.connection.relaxed_timeout",
          {
            unit: "{relaxation}",
            description: `How many times the connection timeout has been increased/decreased (after a server maintenance notification).
           Counts up for relaxed timeout, counts down for unrelaxed timeout`,
          }
        );
        const handoff = meter.createCounter("redis.client.connection.handoff", {
          unit: "{handoff}",
          description:
            "Connections that have been handed off to another node (e.g after a MOVING notification)",
        });

        const relaxedAttributes = new WeakMap<
          ClientAttributes["identity"],
          OTelAttributes
        >();
        const restore = ({ identity }: ClientAttributes) => {
          const previous = relaxedAttributes.get(identity);
          if (previous) {
            relaxedAttributes.delete(identity);
            relaxed.add(-1, previous);
          }
        };

        subscribe(readyChannel, (event, client) => {
          if (event.createTimeMs !== undefined) {
            createTime.record(event.createTimeMs / 1000, this.labels(client));
          }
        });
        subscribe(closedChannel, (_, client) => restore(client));
        subscribe(relaxedChannel, (event, client) => {
          if (event.notification === null) return restore(client);
          const current = this.labels(client);
          relaxed.add(1, current);
          relaxedAttributes.set(client.identity, current);
        });
        subscribe(handoffChannel, (_, client) =>
          handoff.add(1, this.labels(client))
        );
        const observe = (result: ObservableResult) => {
          // A gauge can overwrite repeated observations for the same attributes.
          const counts = new Map<
            string,
            { attributes: OTelAttributes; count: number }
          >();
          registry.forEachConnected((connection) => {
            const attributes = this.labels(connection);
            const key = attributeKey(attributes);
            const group = counts.get(key);
            if (group) group.count++;
            else counts.set(key, { attributes, count: 1 });
          });
          for (const { attributes, count } of counts.values()) {
            try {
              result.observe(count, attributes);
            } catch {
              // A failed observation must not suppress the remaining groups.
            }
          }
        };
        cleanup.push(() => connectionCount.removeCallback(observe));
        connectionCount.addCallback(observe);
      }

      if (groups.has("resiliency")) {
        const errors = meter.createCounter("redis.client.errors", {
          unit: "{error}",
          description:
            "A counter of all errors (both returned and handled internally)",
        });
        const notifications = meter.createCounter(
          "redis.client.maintenance.notifications",
          {
            unit: "{notification}",
            description: "Number of maintenance notifications received",
          }
        );
        subscribe(errorChannel, (event, client) => {
          // Best-effort setup and redirects outside Cluster are diagnostic only.
          if (
            event.source === "setup" ||
            (event.source !== "cluster" &&
              (event.statusCode === "MOVED" || event.statusCode === "ASK"))
          )
            return;
          errors.add(
            1,
            this.labels(
              client,
              {
                "error.type": event.errorType,
                "redis.client.errors.category": event.category,
                "redis.client.errors.internal": event.internal,
                ...(event.statusCode && {
                  "db.response.status_code": event.statusCode,
                }),
                // Ordinary failures carry zero in diagnostics and omit the metric attribute.
                ...(event.retryCount > 0 && {
                  "redis.client.operation.retry_attempts": event.retryCount,
                }),
              },
              event.db
            )
          );
        });
        subscribe(maintenanceChannel, (event, client) =>
          notifications.add(
            1,
            this.labels(client, {
              "redis.client.connection.notification": event.type,
            })
          )
        );
      }
    } catch (error) {
      for (const remove of cleanup.reverse()) {
        try {
          remove();
        } catch {
          // Continue cleanup and preserve the original initialization failure.
        }
      }
      throw error;
    }
  }

  private labels(
    client: ClientAttributes,
    extra?: OTelAttributes,
    db = client.db
  ): OTelAttributes {
    const { identity, host, port, customAttributes } = client;
    return {
      ...defaults,
      ...(identity?.pool && {
        "db.client.connection.pool.name": identity.pool,
      }),
      ...(db !== undefined && { "db.namespace": String(db) }),
      ...(host && { "server.address": host }),
      ...(port && { "server.port": String(port) }),
      ...(identity?.parentId && {
        "redis.client.parent.id": identity.parentId,
      }),
      ...extra,
      ...this.customAttributes,
      ...customAttributes,
    };
  }
}
