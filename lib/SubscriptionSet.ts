import { isUtf8 } from "buffer";
import { CommandNameFlags } from "./Command";

type AddSet = CommandNameFlags["ENTER_SUBSCRIBER_MODE"][number];
export type DelSet = CommandNameFlags["EXIT_SUBSCRIBER_MODE"][number];

// The channel name is read out of a reply, and a reply is not guaranteed to be
// the array a subscribe acknowledgement normally is: a server or proxy that
// answers `SUBSCRIBE` with a simple string leaves the caller indexing a Buffer,
// which yields a byte. Such a value has no bytes of its own to preserve, so it
// is keyed by its string form rather than rejected.
export type ChannelName = string | Buffer | number;

// Channel names are binary safe, so they are keyed by their bytes rather than
// by their utf8 rendering: names that are distinct as bytes can render alike
// (e.g. the invalid sequences `<80>` and `<81>`, which both decode to U+FFFD),
// and sharing a key would drop one of them from the set. `latin1` maps every
// byte to one code unit, so the key round-trips the exact bytes. The value is
// sent back to Redis when restoring subscriptions after a reconnect.
type ChannelSet = Map<string, string | Buffer>;

function channelKey(channel: ChannelName): string {
  return (
    Buffer.isBuffer(channel) ? channel : Buffer.from(String(channel))
  ).toString("latin1");
}

function channelName(channel: ChannelName): string | Buffer {
  if (!Buffer.isBuffer(channel)) {
    return String(channel);
  }
  // Copy non-UTF-8 names so we don't retain the entire reply buffer.
  return isUtf8(channel) ? channel.toString() : Buffer.from(channel);
}

/**
 * Tiny class to simplify dealing with subscription set
 */
export default class SubscriptionSet {
  private set: { [key: string]: ChannelSet } = {
    subscribe: new Map(),
    psubscribe: new Map(),
    ssubscribe: new Map(),
  };

  add(set: AddSet, channel: ChannelName) {
    this.set[mapSet(set)].set(channelKey(channel), channelName(channel));
  }

  del(set: DelSet, channel: ChannelName) {
    this.set[mapSet(set)].delete(channelKey(channel));
  }

  channels(set: AddSet | DelSet): (string | Buffer)[] {
    return Array.from(this.set[mapSet(set)].values());
  }

  size(set: AddSet | DelSet): number {
    return this.set[mapSet(set)].size;
  }

  // Called once per unsubscribe acknowledgement, and the server sends one per
  // channel, so this stays O(1): counting the keys instead would make
  // unsubscribing N channels Θ(N²) work and stall the event loop.
  isEmpty(): boolean {
    return (
      this.set.subscribe.size === 0 &&
      this.set.psubscribe.size === 0 &&
      this.set.ssubscribe.size === 0
    );
  }
}

function mapSet(set: AddSet | DelSet): AddSet {
  if (set === "unsubscribe") {
    return "subscribe";
  }
  if (set === "punsubscribe") {
    return "psubscribe";
  }
  if (set === "sunsubscribe") {
    return "ssubscribe";
  }
  return set;
}
