import {
  createConnection,
  IpcNetConnectOpts,
  isIP,
  TcpNetConnectOpts,
} from "net";
import { connect as createTLSConnection, ConnectionOptions } from "tls";
import { NetStream } from "../types";
import { CONNECTION_CLOSED_ERROR_MSG } from "../utils";
import AbstractConnector, { ErrorEmitter } from "./AbstractConnector";
import type TLSProfiles from "../constants/TLSProfiles";

type TcpOptions = Pick<TcpNetConnectOpts, "port" | "host" | "family">;
type IpcOptions = Pick<IpcNetConnectOpts, "path">;
type TLSProfileName = keyof typeof TLSProfiles;

export type StandaloneConnectionOptions = Partial<TcpOptions & IpcOptions> & {
  disconnectTimeout?: number | undefined;
  tls?:
    | TLSProfileName
    | (ConnectionOptions & { profile?: TLSProfileName })
    | undefined;
};

export interface RedirectAddress {
  host: string;
  port: number;
}

export default class StandaloneConnector extends AbstractConnector {
  /**
   * Address used by the next connect() only, instead of `host`/`port`
   * (see the `followPrimary` option).
   */
  private redirect: RedirectAddress | null = null;

  constructor(protected options: StandaloneConnectionOptions) {
    super(options.disconnectTimeout);
  }

  /**
   * Makes the next connect() (and only that one) go to `address`.
   * Pass `null` to cancel a pending redirect.
   */
  redirectNextConnect(address: RedirectAddress | null): void {
    this.redirect = address;
  }

  connect(_: ErrorEmitter) {
    const { options } = this;
    this.connecting = true;
    const redirect = this.redirect;
    this.redirect = null;

    let connectionOptions: TcpOptions | IpcOptions;
    if ("path" in options && options.path) {
      connectionOptions = {
        path: options.path,
      } as IpcOptions;
    } else {
      connectionOptions = {} as TcpOptions;
      if ("port" in options && options.port != null) {
        connectionOptions.port = options.port;
      }
      if ("host" in options && options.host != null) {
        connectionOptions.host = options.host;
      }
      if ("family" in options && options.family != null) {
        connectionOptions.family = options.family;
      }
    }

    if (options.tls) {
      Object.assign(connectionOptions, options.tls);
    }

    if (redirect && !("path" in options && options.path)) {
      const tcp = connectionOptions as TcpOptions & ConnectionOptions;
      // The certificate is issued for the name the user connects to, not
      // for the address a replica reports for its primary.
      if (
        options.tls &&
        !tcp.servername &&
        options.host &&
        !isIP(options.host)
      ) {
        tcp.servername = options.host;
      }
      tcp.host = redirect.host;
      tcp.port = redirect.port;
    }

    // TODO:
    // We use native Promise here since other Promise
    // implementation may use different schedulers that
    // cause issue when the stream is resolved in the
    // next tick.
    // Should use the provided promise in the next major
    // version and do not connect before resolved.
    return new Promise<NetStream>((resolve, reject) => {
      process.nextTick(() => {
        if (!this.connecting) {
          reject(new Error(CONNECTION_CLOSED_ERROR_MSG));
          return;
        }

        try {
          if (options.tls) {
            this.stream = createTLSConnection(connectionOptions);
          } else {
            this.stream = createConnection(connectionOptions);
          }
        } catch (err) {
          reject(err);
          return;
        }

        this.stream.once("error", (err) => {
          this.firstError = err;
        });

        resolve(this.stream);
      });
    });
  }
}
