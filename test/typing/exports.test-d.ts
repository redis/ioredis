import type { MeterProvider } from "@opentelemetry/api";
import { expectAssignable, expectNotAssignable, expectType } from "tsd";
import {
  Redis,
  Cluster,
  ScanStreamOptions,
  RedisStatus,
  ClusterStatus,
  MaintEndpointType,
  MaintNotifications,
  OpenTelemetry,
  ObservabilityConfig,
  MetricConfig,
  MetricGroup,
  OTelAttributes,
} from "../../built";

// The types used by the public API are exported, so consumers can name them
// instead of re-deriving them with Parameters<...>/ReturnType<...>.

// ScanStreamOptions is the parameter type of the *scanStream() methods on both
// Redis and Cluster.
const scanOptions: ScanStreamOptions = {
  match: "user:*",
  type: "string",
  count: 100,
  noValues: false,
};
expectAssignable<Parameters<Redis["scanStream"]>[0]>(scanOptions);
expectAssignable<Parameters<Redis["hscanStream"]>[1]>(scanOptions);
expectAssignable<Parameters<Cluster["sscanStream"]>[1]>(scanOptions);

// RedisStatus is the type of the public `status` property and of the event
// names accepted by on()/once().
declare const redis: Redis;
expectType<RedisStatus>(redis.status);
expectAssignable<RedisStatus>("ready");
expectAssignable<RedisStatus>("connecting");

// ClusterStatus is the type of Cluster's public `status` property.
declare const cluster: Cluster;
expectType<ClusterStatus>(cluster.status);
expectAssignable<ClusterStatus>("ready");

// Smart Client Handoff option unions are public.
expectAssignable<MaintNotifications>("disabled");
expectAssignable<MaintEndpointType>("external-fqdn");

declare const meterProvider: MeterProvider;
const enabledMetricGroups = [
  "connection-basic",
  "resiliency",
  "connection-advanced",
  "pubsub",
  "streaming",
  "command",
] as const;
expectAssignable<readonly MetricGroup[]>(enabledMetricGroups);
expectNotAssignable<MetricGroup>("unknown");
const customAttributes: OTelAttributes = {
  service: "cart",
  tier: 1,
  live: true,
};
const metrics: MetricConfig = {
  enabled: true,
  meterProvider,
  enabledMetricGroups,
  bucketsConnectionCreateTime: [0.001, 0.1, 1] as const,
  bucketsOperationDuration: [0.01, 1] as const,
  bucketsStreamProcessingDuration: [0.5, 2] as const,
  hidePubSubChannelNames: true,
  hideStreamNames: true,
  includeCommands: ["GET", "MULTI"] as const,
  excludeCommands: ["SET"] as const,
  customAttributes,
};
const config: ObservabilityConfig = { metrics };
expectType<void>(OpenTelemetry.init(config));
expectType<void>(OpenTelemetry.init());
