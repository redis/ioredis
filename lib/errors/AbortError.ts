// redis-errors ships no typings. Re-declaring AbortError here keeps the
// published .d.ts files of public error classes free of `import "redis-errors"`,
// so consumers don't need @types/redis-errors. The explicit annotation stops
// tsc from emitting the original type, and assigning the real class to it
// checks the declaration against @types/redis-errors at build time.
//
// TODO(next major): drop the redis-errors dependency and define ioredis's own
// error classes, which removes the need for this shim. Changing the base classes
// changes `instanceof` behavior for users, so it must wait for a major release.
import { AbortError as RedisAbortError } from "redis-errors";

export interface AbortError extends Error {
  command?: string;
  args?: any[];
}

export const AbortError: new (message?: string) => AbortError = RedisAbortError;
