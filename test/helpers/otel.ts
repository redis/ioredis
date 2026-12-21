import { dirname, sep } from "node:path";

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
