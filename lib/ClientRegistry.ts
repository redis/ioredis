import type Redis from "./Redis";
import type { ClientMetricConfig } from "./opentelemetry";

interface ClientEndpoint {
  host?: string;
  port?: number;
  db?: number;
}

interface ParentIdentity {
  readonly prefix: string;
}

interface ClientMetricsHandle {
  readonly initial: ClientEndpoint;
  isConnected(): boolean;
  getAttributes(): ClientEndpoint &
    ClientMetricConfig & { parent?: ParentIdentity };
}

function createHandle(
  client: Redis,
  parents: WeakMap<object, ParentIdentity>
): ClientMetricsHandle {
  const { options, stream } = client;
  const tcp = options.path ? undefined : options;
  return {
    initial: {
      host: options.sentinels ? stream.remoteAddress : tcp?.host,
      port: options.sentinels ? stream.remotePort : tcp?.port,
      db: options.db,
    },
    isConnected() {
      // MONITOR changes the runtime status after ready on the same socket.
      const status: string = client.status;
      return status === "ready" || status === "monitoring";
    },
    getAttributes() {
      return {
        host: client.stream?.remoteAddress,
        port: client.stream?.remotePort,
        db: client.condition?.select ?? client.options.db,
        parent: parents.get(client.options),
        customAttributes: client.options.metrics?.customAttributes,
      };
    },
  };
}

/** @internal */
export default class ClientRegistry {
  // Share a parent identity without retaining the topology or its connections.
  readonly parents = new WeakMap<object, ParentIdentity>();

  // A live client keeps its handle across sessions. The iterable index must
  // not keep an abandoned client alive through the handle's closures.
  private readonly handles = new WeakMap<
    Redis,
    { handle: ClientMetricsHandle; ref: WeakRef<ClientMetricsHandle> }
  >();
  private readonly members = new Set<WeakRef<ClientMetricsHandle>>();

  inheritParent(source: object, child: object): void {
    const parent = this.parents.get(source);
    if (parent) this.parents.set(child, parent);
  }

  register(client: Redis): void {
    let entry = this.handles.get(client);
    if (!entry) {
      const handle = createHandle(client, this.parents);
      entry = { handle, ref: new WeakRef(handle) };
      this.handles.set(client, entry);
    }
    this.members.add(entry.ref);
  }

  unregister(client: Redis): void {
    const entry = this.handles.get(client);
    if (entry) this.members.delete(entry.ref);
  }

  *[Symbol.iterator](): IterableIterator<ClientMetricsHandle> {
    for (const ref of this.members) {
      const handle = ref.deref();
      if (handle) yield handle;
      else this.members.delete(ref);
    }
  }
}
