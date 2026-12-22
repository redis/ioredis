import { defaults, isArguments, noop } from "./lodash";
import { Callback, ProtocolVersion } from "../types";
import Debug from "./debug";

import TLSProfiles from "../constants/TLSProfiles";

/**
 * Convert a buffer to string, supports buffer array and plain objects
 * (RESP3 map replies decoded with `replyMapping: "resp3"`)
 *
 * @example
 * ```js
 * const input = [Buffer.from('foo'), [Buffer.from('bar')]]
 * const res = convertBufferToString(input, 'utf8')
 * expect(res).to.eql(['foo', ['bar']])
 * ```
 */
export function convertBufferToString(value: any, encoding?: BufferEncoding) {
  if (value instanceof Buffer) {
    return value.toString(encoding);
  }
  if (Array.isArray(value)) {
    const length = value.length;
    const res = Array(length);
    for (let i = 0; i < length; ++i) {
      res[i] =
        value[i] instanceof Buffer && encoding === "utf8"
          ? value[i].toString()
          : convertBufferToString(value[i], encoding);
    }
    return res;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    const res: Record<string, unknown> = {};
    for (const element of keys) {
      const item = value[element];
      const converted =
        item instanceof Buffer && encoding === "utf8"
          ? item.toString()
          : convertBufferToString(item, encoding);
      // Guard "__proto__"/"constructor" via defineProperty, where a bare
      // assignment would tamper with the object. Issue #1267. Normal keys take
      // the fast plain-assignment path.
      if (element === "__proto__" || element === "constructor") {
        Object.defineProperty(res, element, {
          value: converted,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      } else {
        res[element] = converted;
      }
    }
    return res;
  }
  return value;
}

/**
 * Matches only the plain objects produced by RESP3 map replies, so other
 * object types (class instances etc.) pass through reply conversion untouched.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Convert a list of results to node-style
 *
 * @example
 * ```js
 * const input = ['a', 'b', new Error('c'), 'd']
 * const output = exports.wrapMultiResult(input)
 * expect(output).to.eql([[null, 'a'], [null, 'b'], [new Error('c')], [null, 'd'])
 * ```
 */
export function wrapMultiResult(arr: unknown[] | null): unknown[][] | null {
  // When using WATCH/EXEC transactions, the EXEC will return
  // a null instead of an array
  if (!arr) {
    return null;
  }
  const result: unknown[][] = [];
  const length = arr.length;
  for (let i = 0; i < length; ++i) {
    const item = arr[i];
    if (item instanceof Error) {
      result.push([item]);
    } else {
      result.push([null, item]);
    }
  }
  return result;
}

/**
 * Detect if the argument is a int
 * @example
 * ```js
 * > isInt('123')
 * true
 * > isInt('123.3')
 * false
 * > isInt('1x')
 * false
 * > isInt(123)
 * true
 * > isInt(true)
 * false
 * ```
 */
export function isInt(value: any): value is string {
  const x = parseFloat(value);
  return !isNaN(value) && (x | 0) === x;
}

/**
 * Pack an array to an Object
 *
 * @example
 * ```js
 * > packObject(['a', 'b', 'c', 'd'])
 * { a: 'b', c: 'd' }
 * ```
 */
export function packObject(array: any[]): Record<string, any> {
  const result = {};
  const length = array.length;

  for (let i = 1; i < length; i += 2) {
    result[array[i - 1]] = array[i];
  }

  return result;
}

/**
 * Return a callback with timeout
 */
export function timeout<T>(
  callback: Callback<T>,
  timeout: number
): Callback<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run: Callback<T> = function () {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      callback.apply(this, arguments);
    }
  };
  timer = setTimeout(run, timeout, new Error("timeout"));
  return run;
}

/**
 * Convert an object to an array
 * @example
 * ```js
 * > convertObjectToArray({ a: '1' })
 * ['a', '1']
 * ```
 */
export function convertObjectToArray<T>(
  obj: Record<string, T>
): (string | T)[] {
  const result: (string | T)[] = [];
  const keys = Object.keys(obj); // Object.entries requires node 7+

  for (let i = 0, l = keys.length; i < l; i++) {
    result.push(keys[i], obj[keys[i]]);
  }
  return result;
}

/**
 * Convert a map to an array
 * @example
 * ```js
 * > convertMapToArray(new Map([[1, '2']]))
 * [1, '2']
 * ```
 */
export function convertMapToArray<K, V>(map: Map<K, V>): (K | V)[] {
  const result: Array<K | V> = [];
  let pos = 0;
  map.forEach(function (value, key) {
    result[pos] = key;
    result[pos + 1] = value;
    pos += 2;
  });
  return result;
}

/**
 * Convert a non-string arg to a string
 */
export function toArg(arg: any): string {
  if (arg === null || typeof arg === "undefined") {
    return "";
  }
  if (
    typeof arg === "number" &&
    Number.isInteger(arg) &&
    !Number.isSafeInteger(arg)
  ) {
    return BigInt(arg).toString();
  }
  return String(arg);
}

export function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/**
 * Optimize error stack
 *
 * @param error actually error
 * @param friendlyStack the stack that more meaningful
 * @param filterPath only show stacks with the specified path
 */
export function optimizeErrorStack(
  error: Error,
  friendlyStack: string,
  filterPath: string
) {
  const stacks = friendlyStack.split("\n");
  let lines = "";
  let i: number;
  for (i = 1; i < stacks.length; ++i) {
    if (stacks[i].indexOf(filterPath) === -1) {
      break;
    }
  }
  for (let j = i; j < stacks.length; ++j) {
    lines += "\n" + stacks[j];
  }
  if (error.stack) {
    const pos = error.stack.indexOf("\n");
    error.stack = error.stack.slice(0, pos) + lines;
  }
  return error;
}

/**
 * Parse the redis protocol url
 */
export function parseURL(url: string): Record<string, unknown> {
  if (isInt(url)) {
    return { port: url };
  }
  // Re-assert string type: isInt's type guard (value is string) incorrectly
  // narrows url to 'never' in the false branch since url is already string.
  const rawUrl: string = url;

  // Determine if the URL has a known protocol (redis:// or rediss://)
  const hasProtocol = /^rediss?:\/\//i.test(rawUrl);
  const isProtocolRelative = rawUrl.startsWith("//");
  // TODO(next major): Consider rejecting protocol-relative Redis URLs early and
  // requiring explicit redis:// or rediss:// schemes instead. Keep them working
  // in 5.x for backward compatibility.

  // Unix socket paths (starting with "/") are not valid URLs — handle separately.
  // Preserve query params (e.g., /tmp/redis.sock?db=2)
  if (rawUrl[0] === "/" && !isProtocolRelative) {
    const qIdx = rawUrl.indexOf("?");
    const result: Record<string, unknown> = {
      path: qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx),
    };
    if (qIdx !== -1) {
      const options: Record<string, string | number | boolean> = {};
      const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
      params.forEach((value, key) => {
        options[key] = parseURLQueryItem(key, value);
      });
      defaults(result, options);
    }
    return result;
  }

  let parsed: URL;
  if (hasProtocol) {
    parsed = new URL(rawUrl);
  } else if (isProtocolRelative) {
    parsed = new URL("redis:" + rawUrl);
  } else {
    // Prepend a dummy protocol so new URL() can parse "host:port?query" correctly
    parsed = new URL("redis://" + rawUrl);
  }

  // Convert searchParams to a plain object (equivalent to url.parse(url, true).query)
  const options: Record<string, string | number | boolean> = {};
  parsed.searchParams.forEach((value, key) => {
    options[key] = parseURLQueryItem(key, value);
  });

  const result: any = {};

  // Extract auth — WHATWG URL percent-encodes special chars, so decode them.
  // Check both username AND password: redis://:password@host has empty username but valid password.
  if (parsed.username || parsed.password) {
    result.username = decodeURIComponent(parsed.username);
    result.password = decodeURIComponent(parsed.password);
  }

  if (parsed.pathname && parsed.pathname !== "/") {
    if (hasProtocol || isProtocolRelative) {
      // For redis://, rediss://, and protocol-relative URLs, the path after /
      // is the db number
      if (parsed.pathname.length > 1) {
        result.db = parsed.pathname.slice(1);
      }
    } else {
      result.path = parsed.pathname;
    }
  }

  if (parsed.hostname) {
    // WHATWG URL keeps brackets around IPv6 addresses (e.g., "[::1]").
    // Strip them to match the old url.parse() behavior.
    result.host = parsed.hostname.replace(/^\[|\]$/g, "");
  }
  if (parsed.port) {
    result.port = parsed.port;
  }

  defaults(result, options);

  return result;
}

// Options a query string has to convert, as their consumers need the real type.
// `tls` and `enableTLSForSentinelMode` are left out on purpose: any non-empty
// string turns TLS on, so converting "false" would downgrade existing URLs.
const NUMERIC_QUERY_OPTIONS = [
  "blockingTimeout",
  "blockingTimeoutGrace",
  "commandTimeout",
  "connectTimeout",
  "disconnectTimeout",
  "keepAlive",
  "maintRelaxedCommandTimeout",
  "maintRelaxedSocketTimeout",
  "maxLoadingRetryTime",
  "maxRetriesPerRequest",
  "protocol",
  "sentinelCommandTimeout",
  "sentinelMaxConnections",
  "socketTimeout",
];

const BOOLEAN_QUERY_OPTIONS = [
  "autoResendUnfulfilledCommands",
  "autoResubscribe",
  "disableClientInfo",
  "enableAutoPipelining",
  "enableOfflineQueue",
  "enableReadyCheck",
  "failoverDetector",
  "lazyConnect",
  "noDelay",
  "readOnly",
  "showFriendlyErrorStack",
  "stringNumbers",
  "updateSentinels",
];

function parseURLQueryItem(
  key: string,
  value: string
): string | number | boolean {
  if (key === "family") {
    const intFamily = Number.parseInt(value, 10);
    if (!Number.isNaN(intFamily)) {
      return intFamily;
    }
  }
  if (NUMERIC_QUERY_OPTIONS.includes(key) && /^\d+$/.test(value)) {
    return Number(value);
  }
  if (
    BOOLEAN_QUERY_OPTIONS.includes(key) &&
    (value === "true" || value === "false")
  ) {
    return value === "true";
  }
  return value;
}

interface TLSOptions {
  port: number;
  host: string;
  [key: string]: any;
}

/**
 * Resolve TLS profile shortcut in connection options
 */
export function resolveTLSProfile(options: TLSOptions): TLSOptions {
  let tls = options?.tls;

  if (typeof tls === "string") tls = { profile: tls };

  const profile = TLSProfiles[tls?.profile];

  if (profile) {
    tls = Object.assign({}, profile, tls);
    delete tls.profile;
    options = Object.assign({}, options, { tls });
  }

  return options;
}

/**
 * Get a random element from `array`
 */
export function sample<T>(array: T[], from = 0): T {
  const length = array.length;
  if (from >= length) {
    return null;
  }
  return array[from + Math.floor(Math.random() * (length - from))];
}
/**
 * Shuffle the array using the Fisher-Yates Shuffle.
 * This method will mutate the original array.
 */
export function shuffle<T>(array: T[]): T[] {
  let counter = array.length;

  // While there are elements in the array
  while (counter > 0) {
    // Pick a random index
    const index = Math.floor(Math.random() * counter);

    // Decrease counter by 1
    counter--;

    // And swap the last element with it
    [array[counter], array[index]] = [array[index], array[counter]];
  }

  return array;
}

/**
 * Error message for connection being disconnected
 */
export const CONNECTION_CLOSED_ERROR_MSG = "Connection is closed.";

/**
 * Whether a connection is restricted to subscriber commands.
 * Only RESP2 has a restricted subscriber mode; with RESP3 (HELLO 3),
 * regular commands remain allowed while subscribed.
 */
export function isResp2SubscriberMode(
  condition:
    | { subscriber: false | object; protocol: ProtocolVersion }
    | null
    | undefined
): boolean {
  return Boolean(condition?.subscriber) && condition?.protocol !== 3;
}

export function zipMap<K, V>(keys: K[], values: V[]): Map<K, V> {
  const map = new Map<K, V>();
  keys.forEach((key, index) => {
    map.set(key, values[index]);
  });
  return map;
}

export { Debug, defaults, isArguments, noop };
