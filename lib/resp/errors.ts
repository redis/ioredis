import { ReplyError } from "redis-errors";

export type ErrorReply = ReplyError;

abstract class BaseReplyError extends ReplyError {
  constructor(message: string) {
    super(message);
    // Redis error replies start with an error code (e.g. "NOGROUP ..."),
    // which redis-errors documents as the `code` property of ReplyError.
    this.code = message.split(" ")[0];
  }

  get name() {
    return "ReplyError";
  }
}

export class SimpleError extends BaseReplyError {}

export class BlobError extends BaseReplyError {}
