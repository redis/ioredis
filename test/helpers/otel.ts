import { channel } from "node:diagnostics_channel";
import { dirname, sep } from "node:path";
import * as sinon from "sinon";

// Load Redis and its metrics state together, without initializing the suite's copy.
export function loadCopy() {
  const root = dirname(require.resolve("../../lib")) + sep;
  const saved = Object.entries(require.cache).filter(([path]) =>
    path.startsWith(root)
  );
  try {
    for (const [path] of saved) delete require.cache[path];
    const {
      Redis,
      Cluster,
      OpenTelemetry,
    }: typeof import("../../lib") = require("../../lib");
    const {
      getClientRegistry,
    }: typeof import("../../lib/opentelemetry") = require("../../lib/opentelemetry");
    const {
      clientId,
    }: typeof import("../../lib/utils/diagnostics") = require("../../lib/utils/diagnostics");
    return { Redis, Cluster, OpenTelemetry, getClientRegistry, clientId };
  } finally {
    for (const path of Object.keys(require.cache)) {
      if (path.startsWith(root)) delete require.cache[path];
    }
    for (const [path, mod] of saved) require.cache[path] = mod;
  }
}

// Restoring the module cache does not remove listeners on Node's shared channels.
export function trackSubscriptions(extra: string[] = []) {
  const sandbox = sinon.createSandbox();
  const independent = sandbox.spy();
  const channels = [
    "connection:ready",
    "connection:closed",
    "connection:relaxed-timeout",
    "connection:handoff",
    "error",
    "maintenance",
    ...extra,
  ].map((name) => channel("ioredis:" + name));
  const subscriptions = channels.map((ch) => {
    // Keep the channel active while spying on subscribe.
    ch.subscribe(independent);
    return sandbox.spy(ch, "subscribe");
  });
  return {
    independent,
    subscriptions,
    restore() {
      subscriptions.forEach((spy, i) => {
        for (const [listener] of spy.args) channels[i].unsubscribe(listener);
      });
      sandbox.restore();
      for (const ch of channels) ch.unsubscribe(independent);
    },
  };
}
