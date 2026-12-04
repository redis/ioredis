/*
 * Portions adapted from node-redis:
 * https://github.com/redis/node-redis
 *
 * Copyright (c) 2022-2023, Redis, Inc.
 * Licensed under the MIT License.
 */
// @ts-nocheck
import { VerbatimString } from "./verbatim-string";
import { SimpleError, BlobError, ErrorReply } from "./errors";
import { TypeMapping } from "./types";

// https://github.com/redis/redis-specifications/blob/master/protocol/RESP3.md
export const RESP_TYPES = {
  NULL: 95, // _
  BOOLEAN: 35, // #
  NUMBER: 58, // :
  BIG_NUMBER: 40, // (
  DOUBLE: 44, // ,
  SIMPLE_STRING: 43, // +
  BLOB_STRING: 36, // $
  VERBATIM_STRING: 61, // =
  SIMPLE_ERROR: 45, // -
  BLOB_ERROR: 33, // !
  ARRAY: 42, // *
  SET: 126, // ~
  MAP: 37, // %
  ATTRIBUTE: 124, // |
  PUSH: 62, // >
} as const;

const ASCII = {
  "\r": 13,
  "\n": 10,
  t: 116,
  "+": 43,
  "-": 45,
  "0": 48,
  "1": 49,
} as const;

export const PUSH_TYPE_MAPPING = {
  [RESP_TYPES.BLOB_STRING]: Buffer,
};

// Attribute contents aren't surfaced to callers.
function discardAttribute() {}

// this was written with performance in mind, so it's not very readable... sorry :(

interface DecoderOptions {
  onReply(reply: any): unknown;
  onErrorReply(err: ErrorReply): unknown;
  onPush(push: Array<any>): unknown;
  getTypeMapping(): TypeMapping;
}

export class Decoder {
  onReply;
  onErrorReply;
  onPush;
  getTypeMapping;
  #cursor = 0;
  #next;
  #pushTypeMapping;

  constructor(config: DecoderOptions) {
    this.onReply = config.onReply;
    this.onErrorReply = config.onErrorReply;
    this.onPush = config.onPush;
    this.getTypeMapping = config.getTypeMapping;
    this.#pushTypeMapping = {
      ...config.getTypeMapping(),
      ...PUSH_TYPE_MAPPING,
    };
  }

  reset() {
    this.#cursor = 0;
    this.#next = undefined;
  }

  write(chunk) {
    if (this.#cursor >= chunk.length) {
      this.#cursor -= chunk.length;
      return;
    }

    if (this.#next) {
      if (this.#next(chunk) || this.#cursor >= chunk.length) {
        this.#cursor -= chunk.length;
        return;
      }
    }

    do {
      const type = chunk[this.#cursor];
      if (++this.#cursor === chunk.length) {
        this.#next = this.#continueDecodeTypeValue.bind(this, type);
        break;
      }

      if (this.#decodeTypeValue(type, chunk)) {
        break;
      }
    } while (this.#cursor < chunk.length);
    this.#cursor -= chunk.length;
  }

  #continueDecodeTypeValue(type, chunk) {
    this.#next = undefined;
    return this.#decodeTypeValue(type, chunk);
  }

  #decodeTypeValue(type, chunk) {
    switch (type) {
      case RESP_TYPES.NULL:
        return this.#handleDecodedValue(this.onReply, this.#decodeNull(chunk));

      case RESP_TYPES.BOOLEAN:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeBoolean(this.getTypeMapping()[RESP_TYPES.BOOLEAN], chunk)
        );

      case RESP_TYPES.NUMBER:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeNumber(this.getTypeMapping()[RESP_TYPES.NUMBER], chunk)
        );

      case RESP_TYPES.BIG_NUMBER:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeBigNumber(
            this.getTypeMapping()[RESP_TYPES.BIG_NUMBER],
            chunk
          )
        );

      case RESP_TYPES.DOUBLE:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeDouble(this.getTypeMapping()[RESP_TYPES.DOUBLE], chunk)
        );

      case RESP_TYPES.SIMPLE_STRING:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeSimpleString(
            this.getTypeMapping()[RESP_TYPES.SIMPLE_STRING],
            chunk
          )
        );

      case RESP_TYPES.BLOB_STRING:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeBlobString(
            this.getTypeMapping()[RESP_TYPES.BLOB_STRING],
            chunk
          )
        );

      case RESP_TYPES.VERBATIM_STRING:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeVerbatimString(
            this.getTypeMapping()[RESP_TYPES.VERBATIM_STRING],
            chunk
          )
        );

      case RESP_TYPES.SIMPLE_ERROR:
        return this.#handleDecodedValue(
          this.onErrorReply,
          this.#decodeSimpleError(chunk)
        );

      case RESP_TYPES.BLOB_ERROR:
        return this.#handleDecodedValue(
          this.onErrorReply,
          this.#decodeBlobError(chunk)
        );

      case RESP_TYPES.ARRAY:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeArray(this.getTypeMapping(), chunk)
        );

      case RESP_TYPES.SET:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeSet(this.getTypeMapping(), chunk)
        );

      case RESP_TYPES.MAP:
        return this.#handleDecodedValue(
          this.onReply,
          this.#decodeMap(this.getTypeMapping(), chunk)
        );

      // RESP3 attribute: consume and discard, then decode the reply it decorates
      case RESP_TYPES.ATTRIBUTE:
        return this.#handleDecodedValue(
          discardAttribute,
          this.#decodeMap(this.getTypeMapping(), chunk)
        );

      case RESP_TYPES.PUSH:
        return this.#handleDecodedValue(
          this.onPush,
          this.#decodeArray(this.#pushTypeMapping, chunk)
        );

      default:
        throw new Error(
          `Unknown RESP type ${type} "${String.fromCharCode(type)}"`
        );
    }
  }

  #handleDecodedValue(cb, value) {
    if (typeof value === "function") {
      this.#next = this.#continueDecodeValue.bind(this, cb, value);
      return true;
    }

    cb(value);
    return false;
  }

  #continueDecodeValue(cb, next, chunk) {
    this.#next = undefined;
    return this.#handleDecodedValue(cb, next(chunk));
  }

  #decodeNull(chunk) {
    return this.#decodeCRLF(null, 0, "null", chunk);
  }

  #decodeBoolean(type, chunk) {
    const boolean = chunk[this.#cursor] === ASCII.t;
    this.#cursor += 1; // consume {t | f}
    // RESP2 had no boolean type: commands now answering `#t`/`#f` returned
    // integer `1`/`0`. The legacy mapping requests Number here to stay
    // wire-compatible; resp3 mapping leaves the value as a JS boolean.
    const value = type === Number ? (boolean ? 1 : 0) : boolean;
    return this.#decodeCRLF(value, 0, "boolean", chunk);
  }

  #decodeNumber(type, chunk) {
    if (type === String) {
      return this.#decodeSimpleString(String, chunk);
    }

    switch (chunk[this.#cursor]) {
      case ASCII["+"]:
        return this.#maybeDecodeNumberValue(false, chunk);

      case ASCII["-"]:
        return this.#maybeDecodeNumberValue(true, chunk);

      default:
        return this.#decodeNumberValue(
          false,
          this.#decodeUnsingedNumber.bind(this, 0),
          chunk
        );
    }
  }

  #maybeDecodeNumberValue(isNegative, chunk) {
    const cb = this.#decodeUnsingedNumber.bind(this, 0);
    return ++this.#cursor === chunk.length
      ? this.#decodeNumberValue.bind(this, isNegative, cb)
      : this.#decodeNumberValue(isNegative, cb, chunk);
  }

  #decodeNumberValue(isNegative, numberCb, chunk) {
    const number = numberCb(chunk);
    return typeof number === "function"
      ? this.#decodeNumberValue.bind(this, isNegative, number)
      : isNegative
      ? -number
      : number;
  }

  #decodeUnsingedNumber(number, chunk) {
    let cursor = this.#cursor;
    do {
      const byte = chunk[cursor];
      if (byte === ASCII["\r"]) {
        // The byte after \r must be \n; do not assume it, or a truncated
        // reply would swallow the next reply's first byte.
        this.#cursor = cursor + 1;
        return this.#decodeCRLF(number, 1, "number", chunk);
      }
      // Subtract '0' before adding the digit: `number * 10 + byte` inflates
      // the running total by 48, which crosses 2^53 one digit early and rounds.
      number = number * 10 + (byte - ASCII["0"]);
    } while (++cursor < chunk.length);

    this.#cursor = cursor;
    return this.#decodeUnsingedNumber.bind(this, number);
  }

  #decodeBigNumber(type, chunk) {
    if (type === String) {
      return this.#decodeSimpleString(String, chunk);
    }

    switch (chunk[this.#cursor]) {
      case ASCII["+"]:
        return this.#maybeDecodeBigNumberValue(false, chunk);

      case ASCII["-"]:
        return this.#maybeDecodeBigNumberValue(true, chunk);

      default:
        return this.#decodeBigNumberValue(
          false,
          this.#decodeUnsingedBigNumber.bind(this, 0n),
          chunk
        );
    }
  }

  #maybeDecodeBigNumberValue(isNegative, chunk) {
    const cb = this.#decodeUnsingedBigNumber.bind(this, 0n);
    return ++this.#cursor === chunk.length
      ? this.#decodeBigNumberValue.bind(this, isNegative, cb)
      : this.#decodeBigNumberValue(isNegative, cb, chunk);
  }

  #decodeBigNumberValue(isNegative, bigNumberCb, chunk) {
    const bigNumber = bigNumberCb(chunk);
    return typeof bigNumber === "function"
      ? this.#decodeBigNumberValue.bind(this, isNegative, bigNumber)
      : isNegative
      ? -bigNumber
      : bigNumber;
  }

  #decodeUnsingedBigNumber(bigNumber, chunk) {
    let cursor = this.#cursor;
    do {
      const byte = chunk[cursor];
      if (byte === ASCII["\r"]) {
        // The byte after \r must be \n; do not assume it, or a truncated
        // reply would swallow the next reply's first byte.
        this.#cursor = cursor + 1;
        return this.#decodeCRLF(bigNumber, 1, "big number", chunk);
      }
      bigNumber = bigNumber * 10n + BigInt(byte - ASCII["0"]);
    } while (++cursor < chunk.length);

    this.#cursor = cursor;
    return this.#decodeUnsingedBigNumber.bind(this, bigNumber);
  }

  #decodeDouble(type, chunk) {
    // RESP2 sent doubles as bulk strings, so the legacy mapping decodes the
    // raw textual form (Buffer or String) and lets `replyEncoding` decide the
    // final shape per command. resp3 mapping leaves `type` unset -> JS number.
    if (type === String || type === Buffer) {
      return this.#decodeSimpleString(type, chunk);
    }

    const value = this.#decodeSimpleString(String, chunk);
    return typeof value === "function"
      ? this.#continueDecodeDouble.bind(this, value)
      : Decoder.#parseDouble(value);
  }

  #continueDecodeDouble(cb, chunk) {
    const value = cb(chunk);
    return typeof value === "function"
      ? this.#continueDecodeDouble.bind(this, value)
      : Decoder.#parseDouble(value);
  }

  static #parseDouble(value) {
    switch (value) {
      case "inf":
      case "+inf":
        return Infinity;
      case "-inf":
        return -Infinity;
      case "nan":
        return NaN;
      default:
        return Number(value);
    }
  }

  #findCRLF(chunk, cursor) {
    while (chunk[cursor] !== ASCII["\r"]) {
      if (++cursor === chunk.length) {
        this.#cursor = chunk.length;
        return -1;
      }
    }

    this.#cursor = cursor + 2; // skip \r\n
    return cursor;
  }

  #decodeSimpleString(type, chunk) {
    const start = this.#cursor,
      crlfIndex = this.#findCRLF(chunk, start);
    if (crlfIndex === -1) {
      return this.#continueDecodeSimpleString.bind(
        this,
        [chunk.subarray(start)],
        type
      );
    }

    const slice = chunk.subarray(start, crlfIndex);
    const value = type === Buffer ? slice : slice.toString();
    // #findCRLF stops at \r; the byte after it must be \n.
    this.#cursor = crlfIndex + 1;
    return this.#decodeCRLF(value, 1, "simple string", chunk);
  }

  #continueDecodeSimpleString(chunks, type, chunk) {
    const start = this.#cursor,
      crlfIndex = this.#findCRLF(chunk, start);
    if (crlfIndex === -1) {
      chunks.push(chunk.subarray(start));
      return this.#continueDecodeSimpleString.bind(this, chunks, type);
    }

    chunks.push(chunk.subarray(start, crlfIndex));
    const buffer = Buffer.concat(chunks);
    const value = type === Buffer ? buffer : buffer.toString();
    // #findCRLF stops at \r; the byte after it must be \n.
    this.#cursor = crlfIndex + 1;
    return this.#decodeCRLF(value, 1, "simple string", chunk);
  }

  #decodeBlobString(type, chunk) {
    // RESP 2 bulk string null
    // https://github.com/redis/redis-specifications/blob/master/protocol/RESP2.md#resp-bulk-strings
    if (chunk[this.#cursor] === ASCII["-"]) {
      return this.#expectNullTerminator(chunk);
    }

    const length = this.#decodeUnsingedNumber(0, chunk);
    if (typeof length === "function") {
      return this.#continueDecodeBlobStringLength.bind(this, length, type);
    } else if (this.#cursor >= chunk.length) {
      return this.#decodeBlobStringWithLength.bind(this, length, type);
    }

    return this.#decodeBlobStringWithLength(length, type, chunk);
  }

  #continueDecodeBlobStringLength(lengthCb, type, chunk) {
    const length = lengthCb(chunk);
    if (typeof length === "function") {
      return this.#continueDecodeBlobStringLength.bind(this, length, type);
    } else if (this.#cursor >= chunk.length) {
      return this.#decodeBlobStringWithLength.bind(this, length, type);
    }

    return this.#decodeBlobStringWithLength(length, type, chunk);
  }

  #decodeStringWithLength(length, skip, type, chunk) {
    const end = this.#cursor + length;
    if (end >= chunk.length) {
      const slice = chunk.subarray(this.#cursor);
      this.#cursor = chunk.length;
      return this.#continueDecodeStringWithLength.bind(
        this,
        length - slice.length,
        [slice],
        skip,
        type
      );
    }

    const slice = chunk.subarray(this.#cursor, end);
    const value = type === Buffer ? slice : slice.toString();
    // Fast path: the whole terminator is in this chunk and is valid.
    if (
      skip === 2 &&
      end + 1 < chunk.length &&
      chunk[end] === ASCII["\r"] &&
      chunk[end + 1] === ASCII["\n"]
    ) {
      this.#cursor = end + 2;
      return value;
    }

    return this.#decodeStringEnd(value, end, skip, chunk);
  }

  #continueDecodeStringWithLength(length, chunks, skip, type, chunk) {
    const end = this.#cursor + length;
    if (end >= chunk.length) {
      const slice = chunk.subarray(this.#cursor);
      chunks.push(slice);
      this.#cursor = chunk.length;
      return this.#continueDecodeStringWithLength.bind(
        this,
        length - slice.length,
        chunks,
        skip,
        type
      );
    }

    chunks.push(chunk.subarray(this.#cursor, end));
    const buffer = Buffer.concat(chunks);
    return this.#decodeStringEnd(
      type === Buffer ? buffer : buffer.toString(),
      end,
      skip,
      chunk
    );
  }

  // A length-prefixed string must be followed by \r\n. Skipping those bytes
  // blindly would hand junk to the next pending command when the server sends
  // a malformed or truncated reply, so check them (across chunks if needed).
  #decodeStringEnd(value, end, skip, chunk) {
    if (skip !== 2) {
      this.#cursor = end + skip;
      return value;
    }

    if (
      end + 1 < chunk.length &&
      chunk[end] === ASCII["\r"] &&
      chunk[end + 1] === ASCII["\n"]
    ) {
      this.#cursor = end + 2;
      return value;
    }

    // The terminator is invalid or crosses a chunk boundary.
    this.#cursor = end;
    return this.#decodeCRLF(value, 0, "length-prefixed string", chunk);
  }

  #decodeCRLF(value, matched, label, chunk) {
    for (; matched < 2; matched++) {
      if (this.#cursor >= chunk.length) {
        return this.#decodeCRLF.bind(this, value, matched, label);
      }

      const byte = chunk[this.#cursor];
      if (byte !== (matched === 0 ? ASCII["\r"] : ASCII["\n"])) {
        throw new Error(
          `Expected CRLF after ${label}, got byte ${byte} "${String.fromCharCode(
            byte
          )}"`
        );
      }
      this.#cursor++;
    }

    return value;
  }

  // A null bulk string / null array is exactly `-1\r\n`. Validate all four
  // bytes (resumable across chunks) instead of skipping them blindly, so a
  // truncated or malformed null cannot swallow the next reply's first byte.
  #expectNullTerminator(chunk) {
    return this.#expectBytes(
      null,
      [ASCII["-"], ASCII["1"], ASCII["\r"], ASCII["\n"]],
      0,
      chunk
    );
  }

  #expectBytes(value, bytes, matched, chunk) {
    for (; matched < bytes.length; matched++) {
      if (this.#cursor >= chunk.length) {
        return this.#expectBytes.bind(this, value, bytes, matched);
      }

      const byte = chunk[this.#cursor];
      if (byte !== bytes[matched]) {
        throw new Error(
          `Expected "-1\\r\\n", got byte ${byte} "${String.fromCharCode(byte)}"`
        );
      }
      this.#cursor++;
    }

    return value;
  }

  #decodeBlobStringWithLength(length, type, chunk) {
    return this.#decodeStringWithLength(length, 2, type, chunk);
  }

  #decodeVerbatimString(type, chunk) {
    return this.#continueDecodeVerbatimStringLength(
      this.#decodeUnsingedNumber.bind(this, 0),
      type,
      chunk
    );
  }

  #continueDecodeVerbatimStringLength(lengthCb, type, chunk) {
    const length = lengthCb(chunk);
    return typeof length === "function"
      ? this.#continueDecodeVerbatimStringLength.bind(this, length, type)
      : this.#decodeVerbatimStringWithLength(length, type, chunk);
  }

  #decodeVerbatimStringWithLength(length, type, chunk) {
    const stringLength = length - 4; // skip <format>:
    if (type === VerbatimString) {
      return this.#decodeVerbatimStringFormat(stringLength, chunk);
    }

    this.#cursor += 4; // skip <format>:
    return this.#cursor >= chunk.length
      ? this.#decodeBlobStringWithLength.bind(this, stringLength, type)
      : this.#decodeBlobStringWithLength(stringLength, type, chunk);
  }

  #decodeVerbatimStringFormat(stringLength, chunk) {
    const formatCb = this.#decodeStringWithLength.bind(this, 3, 1, String);
    return this.#cursor >= chunk.length
      ? this.#continueDecodeVerbatimStringFormat.bind(
          this,
          stringLength,
          formatCb
        )
      : this.#continueDecodeVerbatimStringFormat(stringLength, formatCb, chunk);
  }

  #continueDecodeVerbatimStringFormat(stringLength, formatCb, chunk) {
    const format = formatCb(chunk);
    return typeof format === "function"
      ? this.#continueDecodeVerbatimStringFormat.bind(
          this,
          stringLength,
          format
        )
      : this.#decodeVerbatimStringWithFormat(stringLength, format, chunk);
  }

  #decodeVerbatimStringWithFormat(stringLength, format, chunk) {
    return this.#continueDecodeVerbatimStringWithFormat(
      format,
      this.#decodeBlobStringWithLength.bind(this, stringLength, String),
      chunk
    );
  }

  #continueDecodeVerbatimStringWithFormat(format, stringCb, chunk) {
    const string = stringCb(chunk);
    return typeof string === "function"
      ? this.#continueDecodeVerbatimStringWithFormat.bind(this, format, string)
      : new VerbatimString(format, string);
  }

  #decodeSimpleError(chunk) {
    const string = this.#decodeSimpleString(String, chunk);
    return typeof string === "function"
      ? this.#continueDecodeSimpleError.bind(this, string)
      : new SimpleError(string);
  }

  #continueDecodeSimpleError(stringCb, chunk) {
    const string = stringCb(chunk);
    return typeof string === "function"
      ? this.#continueDecodeSimpleError.bind(this, string)
      : new SimpleError(string);
  }

  #decodeBlobError(chunk) {
    const string = this.#decodeBlobString(String, chunk);
    return typeof string === "function"
      ? this.#continueDecodeBlobError.bind(this, string)
      : new BlobError(string);
  }

  #continueDecodeBlobError(stringCb, chunk) {
    const string = stringCb(chunk);
    return typeof string === "function"
      ? this.#continueDecodeBlobError.bind(this, string)
      : new BlobError(string);
  }

  #decodeNestedType(typeMapping, chunk) {
    const type = chunk[this.#cursor];
    return ++this.#cursor === chunk.length
      ? this.#decodeNestedTypeValue.bind(this, type, typeMapping)
      : this.#decodeNestedTypeValue(type, typeMapping, chunk);
  }

  #decodeNestedTypeValue(type, typeMapping, chunk) {
    switch (type) {
      case RESP_TYPES.NULL:
        return this.#decodeNull(chunk);

      case RESP_TYPES.BOOLEAN:
        return this.#decodeBoolean(typeMapping[RESP_TYPES.BOOLEAN], chunk);

      case RESP_TYPES.NUMBER:
        return this.#decodeNumber(typeMapping[RESP_TYPES.NUMBER], chunk);

      case RESP_TYPES.BIG_NUMBER:
        return this.#decodeBigNumber(typeMapping[RESP_TYPES.BIG_NUMBER], chunk);

      case RESP_TYPES.DOUBLE:
        return this.#decodeDouble(typeMapping[RESP_TYPES.DOUBLE], chunk);

      case RESP_TYPES.SIMPLE_STRING:
        return this.#decodeSimpleString(
          typeMapping[RESP_TYPES.SIMPLE_STRING],
          chunk
        );

      case RESP_TYPES.BLOB_STRING:
        return this.#decodeBlobString(
          typeMapping[RESP_TYPES.BLOB_STRING],
          chunk
        );

      case RESP_TYPES.VERBATIM_STRING:
        return this.#decodeVerbatimString(
          typeMapping[RESP_TYPES.VERBATIM_STRING],
          chunk
        );

      case RESP_TYPES.SIMPLE_ERROR:
        return this.#decodeSimpleError(chunk);

      case RESP_TYPES.BLOB_ERROR:
        return this.#decodeBlobError(chunk);

      case RESP_TYPES.ARRAY:
        return this.#decodeArray(typeMapping, chunk);

      case RESP_TYPES.SET:
        return this.#decodeSet(typeMapping, chunk);

      case RESP_TYPES.MAP:
        return this.#decodeMap(typeMapping, chunk);

      // RESP3 attribute: the element it decorates takes its place
      case RESP_TYPES.ATTRIBUTE:
        return this.#decodeAttribute(
          this.#decodeMap(typeMapping, chunk),
          this.#decodeNestedType.bind(this, typeMapping),
          chunk
        );

      default:
        throw new Error(
          `Unknown RESP type ${type} "${String.fromCharCode(type)}"`
        );
    }
  }

  // `decodeNext` has to be the decoder for the position the attribute was found in.
  #decodeAttribute(attribute, decodeNext, chunk) {
    if (typeof attribute === "function") {
      return this.#continueDecodeAttribute.bind(this, attribute, decodeNext);
    }

    return this.#cursor >= chunk.length ? decodeNext : decodeNext(chunk);
  }

  #continueDecodeAttribute(attributeCb, decodeNext, chunk) {
    return this.#decodeAttribute(attributeCb(chunk), decodeNext, chunk);
  }

  #decodeArray(typeMapping, chunk) {
    // RESP 2 null
    // https://github.com/redis/redis-specifications/blob/master/protocol/RESP2.md#resp-arrays
    if (chunk[this.#cursor] === ASCII["-"]) {
      return this.#expectNullTerminator(chunk);
    }

    return this.#decodeArrayWithLength(
      this.#decodeUnsingedNumber(0, chunk),
      typeMapping,
      chunk
    );
  }

  #decodeArrayWithLength(length, typeMapping, chunk) {
    return typeof length === "function"
      ? this.#continueDecodeArrayLength.bind(this, length, typeMapping)
      : this.#decodeArrayItems(new Array(length), 0, typeMapping, chunk);
  }

  #continueDecodeArrayLength(lengthCb, typeMapping, chunk) {
    return this.#decodeArrayWithLength(lengthCb(chunk), typeMapping, chunk);
  }

  #decodeArrayItems(array, filled, typeMapping, chunk) {
    for (let i = filled; i < array.length; i++) {
      if (this.#cursor >= chunk.length) {
        return this.#decodeArrayItems.bind(this, array, i, typeMapping);
      }

      const item = this.#decodeNestedType(typeMapping, chunk);
      if (typeof item === "function") {
        return this.#continueDecodeArrayItems.bind(
          this,
          array,
          i,
          item,
          typeMapping
        );
      }

      array[i] = item;
    }

    return array;
  }

  #continueDecodeArrayItems(array, filled, itemCb, typeMapping, chunk) {
    const item = itemCb(chunk);
    if (typeof item === "function") {
      return this.#continueDecodeArrayItems.bind(
        this,
        array,
        filled,
        item,
        typeMapping
      );
    }

    array[filled++] = item;

    return this.#decodeArrayItems(array, filled, typeMapping, chunk);
  }

  #decodeSet(typeMapping, chunk) {
    const length = this.#decodeUnsingedNumber(0, chunk);
    if (typeof length === "function") {
      return this.#continueDecodeSetLength.bind(this, length, typeMapping);
    }

    return this.#decodeSetItems(length, typeMapping, chunk);
  }

  #continueDecodeSetLength(lengthCb, typeMapping, chunk) {
    const length = lengthCb(chunk);
    return typeof length === "function"
      ? this.#continueDecodeSetLength.bind(this, length, typeMapping)
      : this.#decodeSetItems(length, typeMapping, chunk);
  }

  #decodeSetItems(length, typeMapping, chunk) {
    return typeMapping[RESP_TYPES.SET] === Set
      ? this.#decodeSetAsSet(new Set(), length, typeMapping, chunk)
      : this.#decodeArrayItems(new Array(length), 0, typeMapping, chunk);
  }

  #decodeSetAsSet(set, remaining, typeMapping, chunk) {
    // using `remaining` instead of `length` & `set.size` to make it work even if the set contains duplicates
    while (remaining > 0) {
      if (this.#cursor >= chunk.length) {
        return this.#decodeSetAsSet.bind(this, set, remaining, typeMapping);
      }

      const item = this.#decodeNestedType(typeMapping, chunk);
      if (typeof item === "function") {
        return this.#continueDecodeSetAsSet.bind(
          this,
          set,
          remaining,
          item,
          typeMapping
        );
      }

      set.add(item);
      --remaining;
    }

    return set;
  }

  #continueDecodeSetAsSet(set, remaining, itemCb, typeMapping, chunk) {
    const item = itemCb(chunk);
    if (typeof item === "function") {
      return this.#continueDecodeSetAsSet.bind(
        this,
        set,
        remaining,
        item,
        typeMapping
      );
    }

    set.add(item);

    return this.#decodeSetAsSet(set, remaining - 1, typeMapping, chunk);
  }

  #decodeMap(typeMapping, chunk) {
    const length = this.#decodeUnsingedNumber(0, chunk);
    if (typeof length === "function") {
      return this.#continueDecodeMapLength.bind(this, length, typeMapping);
    }

    return this.#decodeMapItems(length, typeMapping, chunk);
  }

  #continueDecodeMapLength(lengthCb, typeMapping, chunk) {
    const length = lengthCb(chunk);
    return typeof length === "function"
      ? this.#continueDecodeMapLength.bind(this, length, typeMapping)
      : this.#decodeMapItems(length, typeMapping, chunk);
  }

  #decodeMapItems(length, typeMapping, chunk) {
    switch (typeMapping[RESP_TYPES.MAP]) {
      case Map:
        return this.#decodeMapAsMap(new Map(), length, typeMapping, chunk);

      case Array:
        return this.#decodeArrayItems(
          new Array(length * 2),
          0,
          typeMapping,
          chunk
        );

      default:
        return this.#decodeMapAsObject({}, length, typeMapping, chunk);
    }
  }

  #decodeMapAsMap(map, remaining, typeMapping, chunk) {
    // using `remaining` instead of `length` & `map.size` to make it work even if the map contains duplicate keys
    while (remaining > 0) {
      if (this.#cursor >= chunk.length) {
        return this.#decodeMapAsMap.bind(this, map, remaining, typeMapping);
      }

      const key = this.#decodeMapKey(typeMapping, chunk);
      if (typeof key === "function") {
        return this.#continueDecodeMapKey.bind(
          this,
          map,
          remaining,
          key,
          typeMapping
        );
      }

      if (this.#cursor >= chunk.length) {
        return this.#continueDecodeMapValue.bind(
          this,
          map,
          remaining,
          key,
          this.#decodeNestedType.bind(this, typeMapping),
          typeMapping
        );
      }

      const value = this.#decodeNestedType(typeMapping, chunk);
      if (typeof value === "function") {
        return this.#continueDecodeMapValue.bind(
          this,
          map,
          remaining,
          key,
          value,
          typeMapping
        );
      }

      map.set(key, value);
      --remaining;
    }

    return map;
  }

  #decodeMapKey(typeMapping, chunk) {
    const type = chunk[this.#cursor];
    return ++this.#cursor === chunk.length
      ? this.#decodeMapKeyValue.bind(this, type, typeMapping)
      : this.#decodeMapKeyValue(type, typeMapping, chunk);
  }

  #decodeMapKeyValue(type, typeMapping, chunk) {
    switch (type) {
      // decode simple string map key as string (and not as buffer)
      case RESP_TYPES.SIMPLE_STRING:
        return this.#decodeSimpleString(String, chunk);

      // decode blob string map key as string (and not as buffer)
      case RESP_TYPES.BLOB_STRING:
        return this.#decodeBlobString(String, chunk);

      // RESP3 attribute: resume on the key path so the key is still forced to a string
      case RESP_TYPES.ATTRIBUTE:
        return this.#decodeAttribute(
          this.#decodeMap(typeMapping, chunk),
          this.#decodeMapKey.bind(this, typeMapping),
          chunk
        );

      default:
        return this.#decodeNestedTypeValue(type, typeMapping, chunk);
    }
  }

  #continueDecodeMapKey(map, remaining, keyCb, typeMapping, chunk) {
    const key = keyCb(chunk);
    if (typeof key === "function") {
      return this.#continueDecodeMapKey.bind(
        this,
        map,
        remaining,
        key,
        typeMapping
      );
    }

    if (this.#cursor >= chunk.length) {
      return this.#continueDecodeMapValue.bind(
        this,
        map,
        remaining,
        key,
        this.#decodeNestedType.bind(this, typeMapping),
        typeMapping
      );
    }

    const value = this.#decodeNestedType(typeMapping, chunk);
    if (typeof value === "function") {
      return this.#continueDecodeMapValue.bind(
        this,
        map,
        remaining,
        key,
        value,
        typeMapping
      );
    }

    map.set(key, value);
    return this.#decodeMapAsMap(map, remaining - 1, typeMapping, chunk);
  }

  #continueDecodeMapValue(map, remaining, key, valueCb, typeMapping, chunk) {
    const value = valueCb(chunk);
    if (typeof value === "function") {
      return this.#continueDecodeMapValue.bind(
        this,
        map,
        remaining,
        key,
        value,
        typeMapping
      );
    }

    map.set(key, value);

    return this.#decodeMapAsMap(map, remaining - 1, typeMapping, chunk);
  }

  #decodeMapAsObject(object, remaining, typeMapping, chunk) {
    while (remaining > 0) {
      if (this.#cursor >= chunk.length) {
        return this.#decodeMapAsObject.bind(
          this,
          object,
          remaining,
          typeMapping
        );
      }

      const key = this.#decodeMapKey(typeMapping, chunk);
      if (typeof key === "function") {
        return this.#continueDecodeMapAsObjectKey.bind(
          this,
          object,
          remaining,
          key,
          typeMapping
        );
      }

      if (this.#cursor >= chunk.length) {
        return this.#continueDecodeMapAsObjectValue.bind(
          this,
          object,
          remaining,
          key,
          this.#decodeNestedType.bind(this, typeMapping),
          typeMapping
        );
      }

      const value = this.#decodeNestedType(typeMapping, chunk);
      if (typeof value === "function") {
        return this.#continueDecodeMapAsObjectValue.bind(
          this,
          object,
          remaining,
          key,
          value,
          typeMapping
        );
      }

      // Guard "__proto__"/"constructor" via defineProperty, where a bare
      // assignment would tamper with the object. Issue #1267. Normal keys take
      // the fast plain-assignment path.
      if (key === "__proto__" || key === "constructor") {
        Object.defineProperty(object, key, {
          value,
          configurable: true,
          enumerable: true,
          writable: true,
        });
      } else {
        object[key] = value;
      }
      --remaining;
    }

    return object;
  }

  #continueDecodeMapAsObjectKey(object, remaining, keyCb, typeMapping, chunk) {
    const key = keyCb(chunk);
    if (typeof key === "function") {
      return this.#continueDecodeMapAsObjectKey.bind(
        this,
        object,
        remaining,
        key,
        typeMapping
      );
    }

    if (this.#cursor >= chunk.length) {
      return this.#continueDecodeMapAsObjectValue.bind(
        this,
        object,
        remaining,
        key,
        this.#decodeNestedType.bind(this, typeMapping),
        typeMapping
      );
    }

    const value = this.#decodeNestedType(typeMapping, chunk);
    if (typeof value === "function") {
      return this.#continueDecodeMapAsObjectValue.bind(
        this,
        object,
        remaining,
        key,
        value,
        typeMapping
      );
    }

    // Guard "__proto__"/"constructor" via defineProperty, where a bare
    // assignment would tamper with the object. Issue #1267. Normal keys take
    // the fast plain-assignment path.
    if (key === "__proto__" || key === "constructor") {
      Object.defineProperty(object, key, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } else {
      object[key] = value;
    }

    return this.#decodeMapAsObject(object, remaining - 1, typeMapping, chunk);
  }

  #continueDecodeMapAsObjectValue(
    object,
    remaining,
    key,
    valueCb,
    typeMapping,
    chunk
  ) {
    const value = valueCb(chunk);
    if (typeof value === "function") {
      return this.#continueDecodeMapAsObjectValue.bind(
        this,
        object,
        remaining,
        key,
        value,
        typeMapping
      );
    }

    // Guard "__proto__"/"constructor" via defineProperty, where a bare
    // assignment would tamper with the object. Issue #1267. Normal keys take
    // the fast plain-assignment path.
    if (key === "__proto__" || key === "constructor") {
      Object.defineProperty(object, key, {
        value,
        configurable: true,
        enumerable: true,
        writable: true,
      });
    } else {
      object[key] = value;
    }

    return this.#decodeMapAsObject(object, remaining - 1, typeMapping, chunk);
  }
}
