import type Redis from "./Redis";
import type Cluster from "./cluster";
import type { ClientMetricConfig } from "./metrics";
import {
  ClientIdentity,
  clusterId,
  poolName,
  telemetryHost,
} from "./utils/clientIdentity";
import { clientId } from "./utils/diagnostics";

type LogicalClient = Pick<Cluster, "isCluster" | "options" | "status">;
export type DiagnosticClient =
  | Pick<Redis, "isCluster" | "options" | "status" | "condition" | "stream">
  | LogicalClient;

export interface ClientAttributes extends ClientMetricConfig {
  identity?: Readonly<ClientIdentity>;
  host?: string;
  port?: number;
  db?: number;
}

function isCluster(client: DiagnosticClient): client is LogicalClient {
  return client.isCluster === true;
}

/** @internal */
export default class ClientRegistry {
  private readonly clients = new Map<number, WeakRef<DiagnosticClient>>();
  // Each client owns its options. Identity survives end without retaining the client.
  private readonly identities = new WeakMap<object, ClientIdentity>();
  private deliveries?: WeakMap<object, ClientAttributes>;
  // Lazy clients may never reach end, even when no gauge is collecting.
  private readonly abandoned = new FinalizationRegistry<number>((id) => {
    this.clients.delete(id);
  });

  /** Returns true only to the caller that installed this registration. */
  register(client: DiagnosticClient): boolean {
    const id = clientId(client);
    if (this.clients.has(id)) return false;
    if (!this.identities.has(client.options)) {
      this.identities.set(
        client.options,
        new ClientIdentity(isCluster(client) ? undefined : client.options)
      );
    }
    this.clients.set(id, new WeakRef(client));
    this.abandoned.register(client, id, client);
    return true;
  }

  unregister(client: DiagnosticClient): void {
    this.clients.delete(clientId(client));
    this.abandoned.unregister(client);
  }

  setClusterParent(options: object, nodes: Redis["options"][]): void {
    const identity = this.identities.get(options);
    if (identity) identity.parentId ??= clusterId(nodes);
  }

  inheritParent(source: object, child: object): void {
    const identity = this.identities.get(child);
    if (identity) identity.parentId = this.identities.get(source)?.parentId;
  }

  getAttributes(
    id: number,
    purpose?: "operation"
  ): ClientAttributes | undefined {
    const client = this.clients.get(id)?.deref();
    if (!client) return;
    const attributes = this.attributes(client);
    if (purpose === "operation") {
      if (isCluster(client)) {
        attributes.identity = this.identities.get(client.options);
      } else if (!client.options.sentinels && !client.options.path) {
        // An operation may start before a socket exists.
        attributes.host ??= telemetryHost(client.options.host);
        attributes.port ??= client.options.port;
      }
    }
    return attributes;
  }

  // A pipeline may deliver successful replies after its connection ends.
  // Only the pending event keeps its original attribution alive.
  rememberDelivery(events: { clientId: number }[]): void {
    try {
      const attributes = this.getAttributes(events[0].clientId);
      if (!attributes) return;
      this.deliveries ??= new WeakMap();
      for (const event of events) this.deliveries.set(event, attributes);
    } catch {
      // Attribution failures must not affect pipeline settlement.
    }
  }

  deliveryAttributes(event: {
    clientId: number;
  }): ClientAttributes | undefined {
    return this.deliveries?.get(event) ?? this.getAttributes(event.clientId);
  }

  forEachConnected(visit: (attributes: ClientAttributes) => void): void {
    for (const [id, ref] of this.clients) {
      const client = ref.deref();
      if (!client) {
        this.clients.delete(id);
        continue;
      }
      // MONITOR changes the runtime status after ready on the same socket.
      const status: string = client.status;
      if (isCluster(client) || (status !== "ready" && status !== "monitoring"))
        continue;
      try {
        visit(this.attributes(client));
      } catch {
        // A failed observation must not suppress the remaining connections.
      }
    }
  }

  private attributes(client: DiagnosticClient): ClientAttributes {
    if (isCluster(client)) {
      // A local Cluster failure has no physical server, database or pool.
      return {
        customAttributes:
          client.options.redisOptions?.metrics?.customAttributes,
      };
    }
    const { options, stream } = client;
    const host = telemetryHost(stream?.remoteAddress);
    const port = stream?.remotePort;
    const identity = this.identities.get(options);
    if (host || port != null) {
      identity.pool ??= poolName(host, port, options.db);
    }
    return {
      identity,
      host,
      port,
      db: client.condition?.select ?? options.db,
      customAttributes: options.metrics?.customAttributes,
    };
  }
}
