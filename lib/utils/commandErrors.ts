import type { DiagnosticClient } from "../ClientRegistry";
import { getClientRegistry } from "../opentelemetry";
import { AbortError, ReplyError } from "redis-errors";
import type { CommandItem, Respondable } from "../types";
import { BlobError, SimpleError } from "../resp/errors";
import {
  CommandTimeoutDuringMaintenanceError,
  SocketTimeoutDuringMaintenanceError,
  WatchError,
} from "../errors";
import { CONNECTION_CLOSED_ERROR_MSG } from "./index";
import { clientId, DiagnosticEvents, errorChannel } from "./diagnostics";
import { PACKAGE_VERSION } from "./version";

// Commands may outlive the connection that sent them. Share one weak reference
// per client and leave the command's promise and retry wrappers untouched.
const diagnosticRef = Symbol("diagnosticRef");
const owner = Symbol("diagnosticOwner");
const failureDb = Symbol("failureDb");
type OwnedCommand = Respondable & {
  [owner]?: WeakRef<DiagnosticClient>;
  [failureDb]?: number;
};

export function rejectCommand(item: CommandItem, error: Error) {
  const command: OwnedCommand = item.command;
  // SELECT may have advanced the live database before this reply arrived.
  if (errorChannel.hasSubscribers) command[failureDb] = item.select;
  command.reject(error);
}

export function setCommandOwner(
  command: OwnedCommand,
  client: DiagnosticClient & { [diagnosticRef]?: WeakRef<DiagnosticClient> }
) {
  client[diagnosticRef] ??= new WeakRef(client);
  command[owner] = client[diagnosticRef];
}

const network = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "EPIPE",
  "ECONNABORTED",
  "EAI_AGAIN",
]);
const tls = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_SIGNATURE_FAILURE",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);
const auth = new Set(["NOAUTH", "WRONGPASS", "NOPERM"]);
const server = new Set([
  "ASK",
  "BUSY",
  "BUSYGROUP",
  "BUSYKEY",
  "CLUSTERDOWN",
  "CROSSSLOT",
  "DENIED",
  "ERR",
  "EXECABORT",
  "INPROG",
  "INVALIDOBJ",
  "IOERR",
  "LOADING",
  "MASTERDOWN",
  "MISCONF",
  "MOVED",
  "NOGROUP",
  "NOGOODSLAVE",
  "NOMASTERLINK",
  "NOPROTO",
  "NOQUORUM",
  "NOREPLICAS",
  "NOSCRIPT",
  "NOTBUSY",
  "NOTREADY",
  "OOM",
  "READONLY",
  "TRYAGAIN",
  "UNBLOCKED",
  "UNKILLABLE",
  "WRONGTYPE",
]);

type ErrorInfo = Pick<
  DiagnosticEvents["ioredis:error"],
  "category" | "errorType" | "statusCode"
>;
function classify(error: Error): ErrorInfo {
  if (!(error instanceof Error) || typeof error.message !== "string")
    return { errorType: "unknown", category: "other" };
  if (error instanceof ReplyError) {
    const errorType =
      error instanceof BlobError
        ? "BlobError"
        : error instanceof SimpleError
        ? "SimpleError"
        : "ErrorReply";
    const statusCode = /^([A-Z][A-Z0-9_]*)\s/.exec(error.message)?.[1];
    if (auth.has(statusCode))
      return { errorType, category: "auth", statusCode };
    if (server.has(statusCode))
      return { errorType, category: "server", statusCode };
    return { errorType, category: "other" };
  }
  if (error instanceof CommandTimeoutDuringMaintenanceError)
    return {
      errorType: "CommandTimeoutDuringMaintenanceError",
      category: "network",
    };
  if (error instanceof SocketTimeoutDuringMaintenanceError)
    return {
      errorType: "SocketTimeoutDuringMaintenanceError",
      category: "network",
    };
  if (
    error instanceof AbortError &&
    error.message === "Command aborted due to connection close"
  ) {
    return { errorType: "SocketClosedUnexpectedlyError", category: "network" };
  }
  if (error.message === CONNECTION_CLOSED_ERROR_MSG)
    return { errorType: "ClientClosedError", category: "other" };
  if (
    error.message.includes("enableOfflineQueue") &&
    error.message.includes("false")
  )
    return { errorType: "ClientOfflineError", category: "other" };
  if (error.message === "Command timed out")
    return { errorType: "TimeoutError", category: "network" };
  if (error.message === "connect ETIMEDOUT")
    return { errorType: "ConnectionTimeoutError", category: "network" };
  if (error.message.startsWith("Socket timeout."))
    return { errorType: "SocketTimeoutError", category: "network" };
  const code = (error as NodeJS.ErrnoException).code;
  if (network.has(code)) return { errorType: "Error", category: "network" };
  if (tls.has(code) || /certificate|handshake|ssl|tls/i.test(error.message))
    return { errorType: "Error", category: "tls" };
  if (error instanceof WatchError)
    return { errorType: "WatchError", category: "other" };
  return { errorType: "Error", category: "other" };
}

export function reportError(
  client: DiagnosticClient,
  error: Error,
  internal = false,
  db?: number,
  clusterAttempt?: number
) {
  if (!errorChannel.hasSubscribers) return;
  const info = classify(error);
  // Only Cluster reports redirects. A terminal pipeline result can have zero retries.
  if (
    clusterAttempt === undefined &&
    (info.statusCode === "MOVED" || info.statusCode === "ASK")
  )
    return;
  // A queue flush or a later command can fail after end. Only the outermost
  // synchronous publication owns the temporary registration.
  const registry = getClientRegistry();
  const registered = registry?.register(client);
  try {
    errorChannel.publish({
      clientId: clientId(client),
      internal,
      retryCount: clusterAttempt ?? 0,
      ...(db !== undefined && { db }),
      ...info,
    });
  } finally {
    if (registered && client.status === "end") registry.unregister(client);
  }
}

export function reportCommandError(
  command: OwnedCommand,
  error: Error,
  internal = false,
  clusterAttempt?: number
) {
  const client = command[owner]?.deref();
  if (!client) return;
  if (
    "condition" in client &&
    client.condition?.handshake &&
    command.name === "client"
  ) {
    // CLIENT calls from a connect listener share the handshake gate.
    // Calls matching the configured setup arguments have no separate origin flag.
    const [subcommand, arg, value] = command.args;
    const {
      connectionName,
      disableClientInfo,
      clientInfoTag,
      maintNotifications,
    } = client.options;
    if (subcommand === "setname" && connectionName && arg === connectionName)
      return;
    if (subcommand === "SETINFO" && !disableClientInfo) {
      if (arg === "LIB-VER" && value === PACKAGE_VERSION) return;
      const name = clientInfoTag ? `ioredis(${clientInfoTag})` : "ioredis";
      if (arg === "LIB-NAME" && value === name) return;
    }
    if (
      subcommand === "MAINT_NOTIFICATIONS" &&
      arg === "ON" &&
      value === "moving-endpoint-type" &&
      client.condition.protocol === 3 &&
      maintNotifications !== "disabled"
    ) {
      if (maintNotifications !== "enabled") return;
      internal = true;
    }
  }
  // A settled command can still reach the cluster wrapper or pipeline result.
  if (!internal) command[owner] = undefined;
  const db = command[failureDb];
  command[failureDb] = undefined;
  reportError(client, error, internal, db, clusterAttempt);
}
