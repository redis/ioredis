import type { Meter, ObservableResult } from "@opentelemetry/api";
import type ClientRegistry from "./ClientRegistry";
import type { ClientAttributes } from "./ClientRegistry";
import {
  closedChannel,
  DiagnosticChannel,
  DiagnosticError,
  OperationStart,
  operationChannel,
  pubsubChannel,
  streamChannel,
  transportChannel,
  errorChannel,
  handoffChannel,
  maintenanceChannel,
  readyChannel,
  relaxedChannel,
} from "./utils/diagnostics";
import { PACKAGE_VERSION } from "./utils/version";

const DEFAULT_METRIC_GROUPS = ["connection-basic", "resiliency"] as const;
const METRIC_GROUPS = [
  ...DEFAULT_METRIC_GROUPS,
  "connection-advanced",
  "pubsub",
  "streaming",
  "command",
] as const;
const DEFAULT_BUCKETS = [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10];

/** Metric groups accepted by `OpenTelemetry.init`. */
export type MetricGroup = typeof METRIC_GROUPS[number];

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
   * Opt in to physical closes with `connection-advanced`, messages with
   * `pubsub`, stream entry age with `streaming` and operation duration with
   * `command`. Explicit batches count once, auto-pipelined calls individually.
   * Repeated groups count once. An empty list disables metrics.
   */
  enabledMetricGroups?: readonly MetricGroup[];
  /**
   * Nonempty, strictly increasing, finite, nonnegative boundaries in seconds.
   * Passed as explicit bucket advice. The SDK selects the aggregation.
   * @default [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10]
   */
  bucketsConnectionCreateTime?: readonly number[];
  /** Stream entry age boundaries in seconds. Same defaults as bucketsConnectionCreateTime. */
  bucketsStreamProcessingDuration?: readonly number[];
  /** Operation duration boundaries in seconds. Same defaults as bucketsConnectionCreateTime. */
  bucketsOperationDuration?: readonly number[];
  /** Omit channel names from built-in message attributes. Defaults to false. */
  hidePubSubChannelNames?: boolean;
  /** Omit stream names, keeping consumer groups. Defaults to false. */
  hideStreamNames?: boolean;
  /** Case-insensitive operation names, including PIPELINE and MULTI. Empty includes all. */
  includeCommands?: readonly string[];
  /** Case-insensitive exclusions take priority. Empty excludes nothing. */
  excludeCommands?: readonly string[];
}

function normalizeBuckets(
  name: string,
  input: readonly number[] = DEFAULT_BUCKETS
): number[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError(`${name} must be a nonempty array`);
  }
  const buckets = [...input];
  let previous = -Infinity;
  for (const boundary of buckets) {
    if (!Number.isFinite(boundary) || boundary < 0 || boundary <= previous) {
      throw new RangeError(
        `${name} must contain strictly increasing, finite, nonnegative seconds`
      );
    }
    previous = boundary;
  }
  return buckets;
}

function commandFilter(name: string, values: readonly string[] = []) {
  if (!Array.isArray(values)) throw new TypeError(`${name} must be an array`);
  const names = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string" || !value.trim()) {
      throw new TypeError(`${name} must contain nonempty command names`);
    }
    names.add(value.trim().toUpperCase());
  }
  return names;
}

function settings(config: MetricConfig) {
  for (const key of ["hideStreamNames", "hidePubSubChannelNames"] as const) {
    if (config[key] !== undefined && typeof config[key] !== "boolean")
      throw new TypeError(`${key} must be a boolean`);
  }
  return {
    connection: normalizeBuckets(
      "bucketsConnectionCreateTime",
      config.bucketsConnectionCreateTime
    ),
    lag: normalizeBuckets(
      "bucketsStreamProcessingDuration",
      config.bucketsStreamProcessingDuration
    ),
    duration: normalizeBuckets(
      "bucketsOperationDuration",
      config.bucketsOperationDuration
    ),
    hideStreamNames: config.hideStreamNames,
    hidePubSubChannelNames: config.hidePubSubChannelNames,
    include: commandFilter("includeCommands", config.includeCommands),
    exclude: commandFilter("excludeCommands", config.excludeCommands),
  };
}

function errorLabels(error: DiagnosticError) {
  return {
    "error.type": error.errorType,
    "redis.client.errors.category": error.category,
    ...(error.statusCode && { "db.response.status_code": error.statusCode }),
  };
}

const CLIENT_LIBRARY = `ioredis:${PACKAGE_VERSION}`;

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
      if (!METRIC_GROUPS.includes(group)) {
        throw new TypeError(`Unsupported metric group: ${group}`);
      }
    }

    const options = settings(config);
    const provider = config.meterProvider ?? api.metrics;
    return new OTelMetrics(
      groups,
      options,
      { ...config.customAttributes },
      provider.getMeter("ioredis", PACKAGE_VERSION) as Meter
    );
  }

  private constructor(
    private readonly groups: ReadonlySet<MetricGroup>,
    private readonly options: ReturnType<typeof settings>,
    private readonly customAttributes: OTelAttributes,
    private readonly meter: Meter
  ) {}

  install(registry: ClientRegistry): void {
    const { meter, groups, options } = this;
    const cleanup: (() => void)[] = [];
    function listen<T>(
      channel: DiagnosticChannel<T>,
      record: (event: T) => void
    ) {
      const listener = (event: T) => {
        try {
          record(event);
        } catch {
          // Instrumentation failures must not escape diagnostics_channel.
        }
      };
      cleanup.push(() => channel.unsubscribe(listener));
      channel.subscribe(listener);
    }

    function subscribe<T extends { clientId?: number }>(
      channel: DiagnosticChannel<T>,
      record: (event: T, client: ClientAttributes) => void
    ) {
      listen(channel, (event) => {
        const client = registry.getAttributes(event.clientId);
        if (client) record(event, client);
      });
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
            advice: { explicitBucketBoundaries: options.connection },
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

      if (groups.has("connection-advanced")) {
        const closed = meter.createCounter("redis.client.connection.closed", {
          unit: "{connection}",
          description: "Number of connected physical transports that closed",
        });
        // Socket addresses may already be gone at close. Only a displaced
        // socket can outlive a replacement with the same client identity.
        const connections = new WeakMap<
          object,
          {
            client: ClientAttributes;
            reason?: string;
            error?: DiagnosticError;
          }
        >();
        listen(transportChannel, (event) => {
          const displaced =
            event.type === "closed" ? event.displaced : undefined;
          const client = displaced
            ? undefined
            : registry.getAttributes(event.clientId);
          const key = displaced || client?.identity;
          if (!key) return;
          if (event.type === "connected") {
            connections.set(key, { client });
            return;
          }
          const connection = connections.get(key);
          if (!connection) return;
          if (client) connection.client.db = client.db;
          switch (event.type) {
            case "displaced":
              connections.delete(key);
              connection.reason ??= "application_close";
              connections.set(event, connection);
              break;
            case "disconnect":
              connection.reason ??= "application_close";
              break;
            case "error":
            case "healthcheck":
              if (!connection.reason) {
                connection.reason =
                  event.type === "error" ? "error" : "healthcheck_failed";
                connection.error = event.error;
              }
              break;
            case "closed":
              connections.delete(key);
              closed.add(
                1,
                this.labels(connection.client, {
                  "redis.client.connection.close.reason":
                    connection.reason ?? "server_close",
                  ...(connection.error && errorLabels(connection.error)),
                })
              );
          }
        });
      }

      if (groups.has("pubsub")) {
        const messages = meter.createCounter("redis.client.pubsub.messages", {
          unit: "{message}",
          description:
            "Acknowledged publishes and received Pub/Sub message frames",
        });
        listen(pubsubChannel, (event) => {
          const client = registry.deliveryAttributes(event);
          if (!client) return;
          messages.add(
            1,
            this.labels(
              client,
              {
                "redis.client.pubsub.message.direction": event.direction,
                "redis.client.pubsub.sharded": event.sharded,
                ...(!options.hidePubSubChannelNames &&
                  event.channel !== undefined && {
                    "redis.client.pubsub.channel": event.channel,
                  }),
              },
              event.db
            )
          );
        });
      }

      if (groups.has("streaming")) {
        const lag = meter.createHistogram("redis.client.stream.lag", {
          unit: "s",
          description: "Age of stream entries at delivery",
          advice: { explicitBucketBoundaries: options.lag },
        });
        listen(streamChannel, (event) => {
          const client = registry.deliveryAttributes(event);
          if (!client) return;
          const now = Date.now();
          const attributes = this.labels(
            client,
            {
              ...(!options.hideStreamNames &&
                event.stream !== undefined && {
                  "redis.client.stream.name": event.stream,
                }),
              ...(event.group !== undefined && {
                "redis.client.stream.consumer_group": event.group,
              }),
            },
            event.db
          );
          for (const timestamp of event.timestamps) {
            if (timestamp > now) continue;
            try {
              lag.record((now - timestamp) / 1000, attributes);
            } catch {
              // One failed observation must not suppress the rest of the read.
            }
          }
        });
      }

      if (groups.has("command")) {
        const duration = meter.createHistogram("db.client.operation.duration", {
          unit: "s",
          description:
            "Time spent executing a Redis operation, including queueing and retries",
          advice: { explicitBucketBoundaries: options.duration },
        });
        const pending = new WeakMap<
          OperationStart,
          { started: number; client: ClientAttributes }
        >();
        listen(operationChannel, (event) => {
          if (event.type === "start") {
            if (
              options.exclude.has(event.name) ||
              (options.include.size && !options.include.has(event.name))
            )
              return;
            const client = registry.getAttributes(event.clientId, "operation");
            if (client)
              pending.set(event, { started: performance.now(), client });
            return;
          }
          const operation = pending.get(event.start);
          if (!operation) return;
          pending.delete(event.start);
          const { name, batchSize } = event.start;
          duration.record(
            (performance.now() - operation.started) / 1000,
            this.labels(operation.client, {
              "db.operation.name": name,
              ...(batchSize !== undefined && {
                "db.operation.batch.size": batchSize,
              }),
              ...(event.error && errorLabels(event.error)),
            })
          );
        });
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
                ...errorLabels(event),
                "redis.client.errors.internal": event.internal,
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
      "db.system.name": "redis",
      "redis.client.library": CLIENT_LIBRARY,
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
