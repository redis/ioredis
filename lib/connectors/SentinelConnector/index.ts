import { EventEmitter } from "events";
import { createConnection, TcpNetConnectOpts } from "net";
import { NatMap } from "../../cluster/ClusterOptions";
import {
  CONNECTION_CLOSED_ERROR_MSG,
  packObject,
  sample,
  Debug,
} from "../../utils";
import { connect as createTLSConnection, ConnectionOptions } from "tls";
import SentinelIterator from "./SentinelIterator";
import { RedisClient, SentinelAddress, Sentinel } from "./types";
import AbstractConnector, { ErrorEmitter } from "../AbstractConnector";
import { NetStream, ProtocolVersion, ReplyMappingMode } from "../../types";
import Redis from "../../Redis";
import { RedisOptions } from "../../redis/RedisOptions";
import { getClientRegistry } from "../../opentelemetry";
import type { ClientMetricConfig } from "../../opentelemetry";
import { FailoverDetector } from "./FailoverDetector";
import type { StandaloneConnectionOptions } from "../StandaloneConnector";

const debug = Debug("SentinelConnector");

interface AddressFromResponse {
  port: string;
  ip: string;
  flags?: string | undefined;
}

interface ResolvedAddress {
  address: TcpNetConnectOpts;
  role: "master" | "slave";
}

type PreferredSlaves =
  | ((slaves: AddressFromResponse[]) => AddressFromResponse | null)
  | Array<{ port: string; ip: string; prio?: number | undefined }>
  | { port: string; ip: string; prio?: number | undefined };

export { SentinelAddress, SentinelIterator };

export interface SentinelConnectionOptions {
  /**
   * Master group name of the Sentinel
   */
  name?: string | undefined;
  /**
   * Node to connect to: `master`, `slave`, or `slave-master` to prefer a slave
   * and fall back to the master when Sentinel reports no eligible slaves.
   * The choice is re-evaluated on reconnect.
   *
   * @default "master"
   */
  role?: "master" | "slave" | "slave-master" | undefined;
  tls?: StandaloneConnectionOptions["tls"];
  sentinelUsername?: string | undefined;
  sentinelPassword?: string | undefined;
  sentinels?: Array<Partial<SentinelAddress>> | undefined;
  path?: string | undefined;
  family?: number | undefined;
  sentinelRetryStrategy?:
    | ((retryAttempts: number) => number | void | null)
    | undefined;
  sentinelReconnectStrategy?:
    | ((retryAttempts: number) => number | void | null)
    | undefined;
  preferredSlaves?: PreferredSlaves | undefined;
  connectTimeout?: number | undefined;
  disconnectTimeout?: number | undefined;
  sentinelCommandTimeout?: number | undefined;
  enableTLSForSentinelMode?: boolean | undefined;
  sentinelTLS?: ConnectionOptions | undefined;
  natMap?: NatMap | undefined;
  updateSentinels?: boolean | undefined;
  /**
   * @default 10
   */
  sentinelMaxConnections?: number | undefined;
  failoverDetector?: boolean | undefined;
  protocol?: ProtocolVersion | undefined;
  replyMapping?: ReplyMappingMode | undefined;
  metrics?: ClientMetricConfig | undefined;
}

export default class SentinelConnector extends AbstractConnector {
  emitter: EventEmitter | null = null;
  protected sentinelIterator: SentinelIterator;
  private retryAttempts: number;
  private failoverDetector: FailoverDetector | null = null;
  private resolvedRole?: "master" | "slave";

  constructor(protected options: SentinelConnectionOptions) {
    super(options.disconnectTimeout);

    if (!this.options.sentinels.length) {
      throw new Error("Requires at least one sentinel to connect to.");
    }
    if (!this.options.name) {
      throw new Error("Requires the name of master.");
    }

    const registry = getClientRegistry();
    if (registry) {
      const first = options.sentinels[0];
      registry.parents.set(options, {
        prefix: `${first.host ?? "unknown"}:${first.port ?? "unknown"}/unknown`,
      });
    }
    this.sentinelIterator = new SentinelIterator(this.options.sentinels);
  }

  check(info: { role?: string }): boolean {
    const expectedRole =
      this.options.role === "slave-master"
        ? this.resolvedRole
        : this.options.role;
    const roleMatches: boolean = !info.role || expectedRole === info.role;
    if (!roleMatches) {
      debug("role invalid, expected %s, but got %s", expectedRole, info.role);
    }
    return roleMatches;
  }

  disconnect(): void {
    super.disconnect();

    if (this.failoverDetector) {
      this.failoverDetector.cleanup();
    }
  }

  connect(eventEmitter: ErrorEmitter): Promise<NetStream> {
    this.connecting = true;
    this.retryAttempts = 0;

    // Resume discovery from its retry position, wrapping at the end of the list.
    this.sentinelIterator.rotateToCursor();

    let lastError;
    let masterFallback = false;
    const noEligibleSlaveSentinels = new Set<Partial<SentinelAddress>>();

    // Resolves to `null` when the caller should try again. Retrying through a
    // loop instead of recursing keeps the promise chain from growing forever
    // while the sentinels stay unreachable.
    const connectToNext = async (): Promise<NetStream | null> => {
      const endpoint = this.sentinelIterator.next();

      if (endpoint.done) {
        this.sentinelIterator.reset(false);
        if (
          this.options.role === "slave-master" &&
          !masterFallback &&
          noEligibleSlaveSentinels.size > 0
        ) {
          masterFallback = true;
          return null;
        }
        masterFallback = false;
        noEligibleSlaveSentinels.clear();
        const retryDelay =
          typeof this.options.sentinelRetryStrategy === "function"
            ? this.options.sentinelRetryStrategy(++this.retryAttempts)
            : null;

        let errorMsg =
          typeof retryDelay !== "number"
            ? "All sentinels are unreachable and retry is disabled."
            : `All sentinels are unreachable. Retrying from scratch after ${retryDelay}ms.`;

        if (lastError) {
          errorMsg += ` Last error: ${lastError.message}`;
        }

        debug(errorMsg);

        const error = new Error(errorMsg);
        if (typeof retryDelay === "number") {
          eventEmitter("error", error);
          await new Promise((resolve) => setTimeout(resolve, retryDelay));
          return null;
        } else {
          throw error;
        }
      }

      if (masterFallback && !noEligibleSlaveSentinels.has(endpoint.value)) {
        return null;
      }

      let resolved: ResolvedAddress | null = null;
      let err: Error | null = null;

      try {
        resolved = await this.resolve(endpoint.value, masterFallback);
      } catch (error) {
        err = error;
      }

      if (!this.connecting) {
        throw new Error(CONNECTION_CLOSED_ERROR_MSG);
      }

      if (
        !resolved &&
        !err &&
        this.options.role === "slave-master" &&
        !masterFallback
      ) {
        noEligibleSlaveSentinels.add(endpoint.value);
        return null;
      }

      const endpointAddress = endpoint.value.host + ":" + endpoint.value.port;

      if (resolved) {
        const { address, role } = resolved;
        debug(
          "resolved: %s:%s from sentinel %s (role: %s)",
          address.host,
          address.port,
          endpointAddress,
          role
        );

        if (this.options.enableTLSForSentinelMode && this.options.tls) {
          Object.assign(address, this.options.tls);
          this.stream = createTLSConnection(address);
          this.stream.once(
            "secureConnect",
            this.initFailoverDetector.bind(this)
          );
        } else {
          this.stream = createConnection(address);
          this.stream.once("connect", this.initFailoverDetector.bind(this));
        }

        this.resolvedRole = role;
        this.stream.once("error", (err) => {
          this.firstError = err;
        });

        return this.stream;
      } else {
        const errorMsg = err
          ? "failed to connect to sentinel " +
            endpointAddress +
            " because " +
            err.message
          : "connected to sentinel " +
            endpointAddress +
            " successfully, but got an invalid reply: " +
            resolved;

        debug(errorMsg);

        eventEmitter("sentinelError", new Error(errorMsg));

        if (err) {
          lastError = err;
        }

        return null;
      }
    };

    return (async () => {
      for (;;) {
        const stream = await connectToNext();
        if (stream) {
          return stream;
        }
      }
    })();
  }

  private async updateSentinels(client: RedisClient): Promise<void> {
    if (!this.options.updateSentinels) {
      return;
    }

    const result = await client.sentinel("sentinels", this.options.name);

    if (!Array.isArray(result)) {
      return;
    }

    result
      .map<AddressFromResponse>(
        packObject as (value: any) => AddressFromResponse
      )
      .forEach((sentinel) => {
        const flags = sentinel.flags ? sentinel.flags.split(",") : [];
        if (
          flags.indexOf("disconnected") === -1 &&
          sentinel.ip &&
          sentinel.port
        ) {
          const endpoint = this.sentinelNatResolve(
            addressResponseToAddress(sentinel)
          );
          if (this.sentinelIterator.add(endpoint)) {
            debug("adding sentinel %s:%s", endpoint.host, endpoint.port);
          }
        }
      });
    debug("Updated internal sentinels: %s", this.sentinelIterator);
  }

  private async resolveMaster(
    client: RedisClient
  ): Promise<TcpNetConnectOpts | null> {
    const result = await client.sentinel(
      "get-master-addr-by-name",
      this.options.name
    );

    await this.updateSentinels(client);

    return this.sentinelNatResolve(
      Array.isArray(result)
        ? { host: result[0], port: Number(result[1]) }
        : null
    );
  }

  private async resolveSlave(
    client: RedisClient
  ): Promise<TcpNetConnectOpts | null> {
    const result = await client.sentinel("slaves", this.options.name);

    if (!Array.isArray(result)) {
      if (this.options.role === "slave-master") {
        throw new Error("Invalid Sentinel reply when resolving slaves");
      }
      return null;
    }

    const availableSlaves = result
      .map<AddressFromResponse>(
        packObject as (value: any) => AddressFromResponse
      )
      .filter(
        (slave) =>
          slave.flags && !slave.flags.match(/(disconnected|s_down|o_down)/)
      );

    return this.sentinelNatResolve(
      selectPreferredSentinel(availableSlaves, this.options.preferredSlaves)
    );
  }

  private sentinelNatResolve(item: SentinelAddress | null) {
    if (!item || !this.options.natMap) return item;

    const key = `${item.host}:${item.port}`;

    let result = item;
    if (typeof this.options.natMap === "function") {
      result = this.options.natMap(key) || item;
    } else if (typeof this.options.natMap === "object") {
      result = this.options.natMap[key] || item;
    }

    return result;
  }

  private connectToSentinel(
    endpoint: Partial<SentinelAddress>,
    options?: Partial<RedisOptions>
  ): RedisClient {
    const redis = new Redis({
      port: endpoint.port || 26379,
      host: endpoint.host,
      username: this.options.sentinelUsername || null,
      password: this.options.sentinelPassword || null,
      family:
        endpoint.family ||
        ("path" in this.options && this.options.path
          ? undefined
          : this.options.family),
      tls: this.options.sentinelTLS,
      retryStrategy: null,
      enableReadyCheck: false,
      protocol: this.options.protocol,
      replyMapping: "legacy",
      metrics: this.options.metrics,
      connectTimeout: this.options.connectTimeout,
      commandTimeout: this.options.sentinelCommandTimeout,
      ...options,
    });
    getClientRegistry()?.inheritParent(this.options, redis.options);
    // @ts-expect-error
    return redis;
  }

  private async resolve(
    endpoint: Partial<SentinelAddress>,
    masterFallback: boolean
  ): Promise<ResolvedAddress | null> {
    const client = this.connectToSentinel(endpoint);

    // ignore the errors since resolve* methods will handle them
    client.on("error", noop);

    try {
      if (
        this.options.role === "slave" ||
        (this.options.role === "slave-master" && !masterFallback)
      ) {
        const address = await this.resolveSlave(client);
        return address ? { address, role: "slave" } : null;
      }
      const address = await this.resolveMaster(client);
      return address ? { address, role: "master" } : null;
    } finally {
      client.disconnect();
    }
  }

  private async initFailoverDetector(): Promise<void> {
    if (!this.options.failoverDetector) {
      return;
    }
    // Subscription discovery must not change the connection retry position.
    const sentinelIterator = this.sentinelIterator.clone();
    sentinelIterator.reset(true);

    const sentinels: Sentinel[] = [];

    // In case of a large amount of sentinels, limit the number of concurrent connections
    while (sentinels.length < this.options.sentinelMaxConnections) {
      const { done, value } = sentinelIterator.next();

      if (done) {
        break;
      }

      const client = this.connectToSentinel(value, {
        lazyConnect: true,
        retryStrategy: this.options.sentinelReconnectStrategy,
        protocol: this.options.protocol,
        replyMapping: "legacy",
      });

      client.on("error", (err: Error) => {
        debug(
          "Error from failover sentinel %s:%s (%s)",
          value.host || "127.0.0.1",
          value.port || 26379,
          err.message
        );
      });

      client.on("reconnecting", () => {
        // Tests listen to this event
        this.emitter?.emit("sentinelReconnecting");
      });

      sentinels.push({ address: value, client });
    }

    if (this.failoverDetector) {
      // Clean up previous detector
      this.failoverDetector.cleanup();
    }

    const failoverDetector = new FailoverDetector(
      this,
      sentinels,
      this.options.name
    );
    this.failoverDetector = failoverDetector;
    const stream = this.stream;
    const emitter = this.emitter;
    const onReady = () => {
      if (this.stream === stream) {
        // Preserve the current Sentinel's priority only after the node is ready.
        this.sentinelIterator.reset(true);
      }
    };
    emitter?.once("ready", onReady);

    // QUIT and server-side closes end the stream without calling the
    // connector's disconnect(). A +switch-master reaching this detector while
    // the reconnect resolves the master would otherwise end the client.
    stream.once("close", () => {
      emitter?.removeListener("ready", onReady);
      failoverDetector.cleanup();
    });
    await failoverDetector.subscribe();

    // Tests listen to this event
    this.emitter?.emit("failoverSubscribed");
  }
}

function selectPreferredSentinel(
  availableSlaves: AddressFromResponse[],
  preferredSlaves?: PreferredSlaves
): SentinelAddress | null {
  if (availableSlaves.length === 0) {
    return null;
  }

  let selectedSlave: AddressFromResponse;
  if (typeof preferredSlaves === "function") {
    selectedSlave = preferredSlaves(availableSlaves);
  } else if (preferredSlaves !== null && typeof preferredSlaves === "object") {
    const preferredSlavesArray = Array.isArray(preferredSlaves)
      ? [...preferredSlaves]
      : [preferredSlaves];

    // sort by priority
    preferredSlavesArray.sort((a, b) => {
      // default the priority to 1
      const aPrio = a.prio ?? 1;
      const bPrio = b.prio ?? 1;

      // lowest priority first
      if (aPrio < bPrio) {
        return -1;
      }
      if (aPrio > bPrio) {
        return 1;
      }
      return 0;
    });

    // loop over preferred slaves and return the first match
    for (let p = 0; p < preferredSlavesArray.length; p++) {
      for (let a = 0; a < availableSlaves.length; a++) {
        const slave = availableSlaves[a];
        if (slave.ip === preferredSlavesArray[p].ip) {
          if (slave.port === preferredSlavesArray[p].port) {
            selectedSlave = slave;
            break;
          }
        }
      }
      if (selectedSlave) {
        break;
      }
    }
  }

  // if none of the preferred slaves are available, a random available slave is returned
  if (!selectedSlave) {
    selectedSlave = sample(availableSlaves);
  }
  return addressResponseToAddress(selectedSlave);
}

function addressResponseToAddress(input: AddressFromResponse): SentinelAddress {
  return { host: input.ip, port: Number(input.port) };
}

function noop(): void {}
