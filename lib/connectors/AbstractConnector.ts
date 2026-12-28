import { NetStream } from "../types";
import { Debug } from "../utils";

const debug = Debug("AbstractConnector");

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

    // A destroyed stream has nothing left to end. Its "close" may already have
    // been emitted, so the listener and the timer below would keep it alive.
    if (this.stream && !this.stream.destroyed) {
      const stream = this.stream; // Make sure callbacks refer to the same instance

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
