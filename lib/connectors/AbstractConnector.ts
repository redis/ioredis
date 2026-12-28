import { NetStream } from "../types";
import { CONNECTION_CLOSED_ERROR_MSG, Debug } from "../utils";
import { errorChannel } from "../utils/diagnostics";

const debug = Debug("AbstractConnector");

// An intentional shutdown can close a socket or reject a pending connect
// before a socket exists. Scope suppression to that transport or rejection.
export const expectedClose = new WeakSet<NetStream | Error>();

export function cancelledConnection(): Error {
  const error = new Error(CONNECTION_CLOSED_ERROR_MSG);
  if (errorChannel.hasSubscribers) expectedClose.add(error);
  return error;
}

export type ErrorEmitter = (type: string, err: Error) => void;

export default abstract class AbstractConnector {
  firstError?: Error;
  protected connecting = false;
  protected stream: NetStream;
  private disconnectTimeout: number;

  constructor(disconnectTimeout: number) {
    this.disconnectTimeout = disconnectTimeout;
  }

  check(info: any): boolean {
    return true;
  }

  disconnect(): void {
    this.connecting = false;

    if (this.stream) {
      const stream = this.stream; // Make sure callbacks refer to the same instance

      if (errorChannel.hasSubscribers) expectedClose.add(stream);
      const timeout = setTimeout(() => {
        debug(
          "stream %s:%s still open, destroying it",
          stream.remoteAddress,
          stream.remotePort
        );

        stream.destroy();
      }, this.disconnectTimeout);

      stream.on("close", () => clearTimeout(timeout));
      stream.end();
    }
  }

  abstract connect(_: ErrorEmitter): Promise<NetStream>;
}
