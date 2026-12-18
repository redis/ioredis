import { createHash } from "crypto";
import Command from "./Command";
import asCallback from "standard-as-callback";
import { Callback } from "./types";
export default class Script {
  private sha: string;
  private Command: new (...args: any[]) => Command;

  constructor(
    private lua: string,
    private numberOfKeys: number | null = null,
    private keyPrefix: string = "",
    private readOnly: boolean = false
  ) {
    this.sha = createHash("sha1").update(lua).digest("hex");

    const sha = this.sha;
    const socketHasScriptLoaded = new WeakSet();
    this.Command = class CustomScriptCommand extends Command {
      toWritable(socket: object): string | Buffer {
        const origReject = this.reject;
        this.reject = (err) => {
          if (err.message.indexOf("NOSCRIPT") !== -1) {
            socketHasScriptLoaded.delete(socket);
          }
          origReject.call(this, err);
        };

        if (!socketHasScriptLoaded.has(socket)) {
          socketHasScriptLoaded.add(socket);
          this.name = "eval";
          this.args[0] = lua;
        } else if (this.name === "eval") {
          this.name = "evalsha";
          this.args[0] = sha;
        }
        return super.toWritable(socket);
      }
    };
  }

  /**
   * The definition this script was created from, without the key prefix,
   * so the command can be redefined on another client (e.g. a duplicate)
   * using that client's own key prefix.
   */
  get definition(): {
    lua: string;
    numberOfKeys?: number;
    readOnly?: boolean;
  } {
    return {
      lua: this.lua,
      numberOfKeys:
        typeof this.numberOfKeys === "number" ? this.numberOfKeys : undefined,
      readOnly: this.readOnly,
    };
  }

  execute(container: any, args: any[], options: any, callback?: Callback) {
    if (typeof this.numberOfKeys === "number") {
      args.unshift(this.numberOfKeys);
    }
    if (this.keyPrefix) {
      options.keyPrefix = this.keyPrefix;
    }
    if (this.readOnly) {
      options.readOnly = true;
    }

    const evalsha = new this.Command("evalsha", [this.sha, ...args], options);

    evalsha.promise = evalsha.promise.catch((err: Error) => {
      if (err.message.indexOf("NOSCRIPT") === -1) {
        throw err;
      }

      // Resend the same custom evalsha command that gets transformed
      // to an eval in case it's not loaded yet on the connection.
      const resend = new this.Command("evalsha", [this.sha, ...args], options);

      const client = container.isPipeline ? container.redis : container;
      return client.sendCommand(resend);
    });

    asCallback(evalsha.promise, callback);
    return container.sendCommand(evalsha);
  }
}
