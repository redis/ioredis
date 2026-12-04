import { strict as assert } from "assert";
import { SinonSpy, spy } from "sinon";
import { Decoder, RESP_TYPES } from "../../../lib/resp/decoder";
import { BlobError, SimpleError } from "../../../lib/resp/errors";
import { TypeMapping } from "../../../lib/resp/types";
import { VerbatimString } from "../../../lib/resp/verbatim-string";

interface Test {
  toWrite: Buffer;
  typeMapping?: TypeMapping;
  replies?: Array<unknown>;
  errorReplies?: Array<unknown>;
  pushReplies?: Array<unknown>;
}

function test(name: string, config: Test) {
  describe(name, () => {
    it("single chunk", () => {
      const setup = setupTest(config);
      setup.decoder.write(config.toWrite);
      assertSpiesCalls(config, setup);
    });

    it("byte by byte", () => {
      const setup = setupTest(config);
      for (let i = 0; i < config.toWrite.length; i++) {
        setup.decoder.write(config.toWrite.subarray(i, i + 1));
      }
      assertSpiesCalls(config, setup);
    });

    // Two-chunk split at every byte boundary must decode identically to the
    // single-chunk write. Guards the single-chunk fast path / resumable
    // fallback equivalence in #decodeArrayItems and #decodeStringWithLength.
    it("split at every byte boundary", () => {
      for (let split = 1; split < config.toWrite.length; split++) {
        const setup = setupTest(config);
        setup.decoder.write(config.toWrite.subarray(0, split));
        setup.decoder.write(config.toWrite.subarray(split));
        assertSpiesCalls(config, setup);
      }
    });
  });
}

function setupTest(config: Test) {
  const onReplySpy = spy(),
    onErrorReplySpy = spy(),
    onPushSpy = spy();

  return {
    decoder: new Decoder({
      getTypeMapping: () => config.typeMapping ?? {},
      onReply: onReplySpy,
      onErrorReply: onErrorReplySpy,
      onPush: onPushSpy,
    }),
    onReplySpy,
    onErrorReplySpy,
    onPushSpy,
  };
}

function assertSpiesCalls(config: Test, spies: ReturnType<typeof setupTest>) {
  assertSpyCalls(spies.onReplySpy, config.replies);
  assertSpyCalls(spies.onErrorReplySpy, config.errorReplies);
  assertSpyCalls(spies.onPushSpy, config.pushReplies);
}

function assertSpyCalls(spy: SinonSpy, replies?: Array<unknown>) {
  if (!replies) {
    assert.equal(spy.callCount, 0);
    return;
  }

  assert.equal(spy.callCount, replies.length);
  for (const [i, reply] of replies.entries()) {
    assert.deepEqual(spy.getCall(i).args, [reply]);
  }
}

// A reply whose CRLF terminator is missing or wrong must throw instead of
// silently swallowing the next reply's first byte, whether the bytes arrive
// in one chunk or split at any boundary. The truncated shape (terminator
// cut right after \r, next reply following) is the #2300 scenario for the
// other reply types.
function assertRejectsBadTerminator(
  toWrite: Buffer,
  pattern: RegExp = /Expected CRLF/
) {
  it("throws on a single chunk", () => {
    const setup = setupTest({ toWrite });
    assert.throws(() => setup.decoder.write(toWrite), pattern);
    assert.equal(setup.onReplySpy.callCount, 0);
    assert.equal(setup.onErrorReplySpy.callCount, 0);
  });

  it("throws when split at every byte boundary", () => {
    for (let split = 1; split < toWrite.length; split++) {
      const setup = setupTest({ toWrite });
      assert.throws(() => {
        setup.decoder.write(toWrite.subarray(0, split));
        setup.decoder.write(toWrite.subarray(split));
      }, pattern);
      assert.equal(setup.onReplySpy.callCount, 0);
      assert.equal(setup.onErrorReplySpy.callCount, 0);
    }
  });
}

describe("RESP Decoder", () => {
  test("Null", {
    toWrite: Buffer.from("_\r\n"),
    replies: [null],
  });

  describe("Null without a CRLF terminator", () => {
    // A truncated null ("_\r") followed by the next reply must not be
    // decoded as null while swallowing the next reply's type byte.
    assertRejectsBadTerminator(Buffer.from("_\r+OK\r\n"));

    it("throws when only \\n is wrong", () => {
      const toWrite = Buffer.from("_\rX+OK\r\n");
      const setup = setupTest({ toWrite });
      assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
      assert.equal(setup.onReplySpy.callCount, 0);
    });
  });

  describe("Boolean", () => {
    test("true", {
      toWrite: Buffer.from("#t\r\n"),
      replies: [true],
    });

    test("false", {
      toWrite: Buffer.from("#f\r\n"),
      replies: [false],
    });

    describe("without a CRLF terminator", () => {
      assertRejectsBadTerminator(Buffer.from("#t\r+OK\r\n"));

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from("#t\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });
  });

  describe("Number", () => {
    test("0", {
      toWrite: Buffer.from(":0\r\n"),
      replies: [0],
    });

    test("1", {
      toWrite: Buffer.from(":+1\r\n"),
      replies: [1],
    });

    test("+1", {
      toWrite: Buffer.from(":+1\r\n"),
      replies: [1],
    });

    test("-1", {
      toWrite: Buffer.from(":-1\r\n"),
      replies: [-1],
    });

    test("1 as string", {
      typeMapping: {
        [RESP_TYPES.NUMBER]: String,
      },
      toWrite: Buffer.from(":1\r\n"),
      replies: ["1"],
    });

    // `stringNumbers` is documented as being needed only *above*
    // MAX_SAFE_INTEGER, so every integer up to it must decode exactly.
    test("MAX_SAFE_INTEGER", {
      toWrite: Buffer.from(`:${Number.MAX_SAFE_INTEGER}\r\n`),
      replies: [Number.MAX_SAFE_INTEGER],
    });

    test("-MAX_SAFE_INTEGER", {
      toWrite: Buffer.from(`:-${Number.MAX_SAFE_INTEGER}\r\n`),
      replies: [-Number.MAX_SAFE_INTEGER],
    });

    test("MAX_SAFE_INTEGER - 46", {
      toWrite: Buffer.from(":9007199254740945\r\n"),
      replies: [9007199254740945],
    });

    describe("without a CRLF terminator", () => {
      assertRejectsBadTerminator(Buffer.from(":1\r+OK\r\n"));

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from(":1\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });
  });

  describe("BigNumber", () => {
    test("0", {
      toWrite: Buffer.from("(0\r\n"),
      replies: [BigInt(0)],
    });

    test("1", {
      toWrite: Buffer.from("(1\r\n"),
      replies: [BigInt(1)],
    });

    test("+1", {
      toWrite: Buffer.from("(+1\r\n"),
      replies: [BigInt(1)],
    });

    test("-1", {
      toWrite: Buffer.from("(-1\r\n"),
      replies: [BigInt(-1)],
    });

    test("1 as string", {
      typeMapping: {
        [RESP_TYPES.BIG_NUMBER]: String,
      },
      toWrite: Buffer.from("(1\r\n"),
      replies: ["1"],
    });

    describe("without a CRLF terminator", () => {
      assertRejectsBadTerminator(Buffer.from("(1\r+OK\r\n"));

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from("(1\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });
  });

  describe("Double", () => {
    test("0", {
      toWrite: Buffer.from(",0\r\n"),
      replies: [0],
    });

    test("1", {
      toWrite: Buffer.from(",1\r\n"),
      replies: [1],
    });

    test("+1", {
      toWrite: Buffer.from(",+1\r\n"),
      replies: [1],
    });

    test("-1", {
      toWrite: Buffer.from(",-1\r\n"),
      replies: [-1],
    });

    test("1.1", {
      toWrite: Buffer.from(",1.1\r\n"),
      replies: [1.1],
    });

    test("nan", {
      toWrite: Buffer.from(",nan\r\n"),
      replies: [NaN],
    });

    test("inf", {
      toWrite: Buffer.from(",inf\r\n"),
      replies: [Infinity],
    });

    test("+inf", {
      toWrite: Buffer.from(",+inf\r\n"),
      replies: [Infinity],
    });

    test("-inf", {
      toWrite: Buffer.from(",-inf\r\n"),
      replies: [-Infinity],
    });

    test("1e1", {
      toWrite: Buffer.from(",1e1\r\n"),
      replies: [1e1],
    });

    test("-1.1E+1", {
      toWrite: Buffer.from(",-1.1E+1\r\n"),
      replies: [-1.1e1],
    });

    test("Number.MAX_VALUE", {
      toWrite: Buffer.from(",1.7976931348623157e308\r\n"),
      replies: [Number.MAX_VALUE],
    });

    test("Number.MIN_VALUE", {
      toWrite: Buffer.from(",5e-324\r\n"),
      replies: [Number.MIN_VALUE],
    });

    test("sub-1e-17 decimal", {
      toWrite: Buffer.from(",0.000000000000000001\r\n"),
      replies: [1e-18],
    });

    test("correctly rounded decimal", {
      toWrite: Buffer.from(",0.30000000000000004\r\n"),
      replies: [0.30000000000000004],
    });

    test("1 as string", {
      typeMapping: {
        [RESP_TYPES.DOUBLE]: String,
      },
      toWrite: Buffer.from(",1\r\n"),
      replies: ["1"],
    });

    describe("without a CRLF terminator", () => {
      assertRejectsBadTerminator(Buffer.from(",1.5\r+OK\r\n"));

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from(",1.5\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });
  });

  describe("SimpleString", () => {
    test("'OK'", {
      toWrite: Buffer.from("+OK\r\n"),
      replies: ["OK"],
    });

    test("'OK' as Buffer", {
      typeMapping: {
        [RESP_TYPES.SIMPLE_STRING]: Buffer,
      },
      toWrite: Buffer.from("+OK\r\n"),
      replies: [Buffer.from("OK")],
    });

    test("'é'", {
      toWrite: Buffer.from("+é\r\n"),
      replies: ["é"],
    });

    describe("without a CRLF terminator", () => {
      assertRejectsBadTerminator(Buffer.from("+OK\r+OK\r\n"));

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from("+OK\rX:1\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });
  });

  describe("BlobString", () => {
    test("''", {
      toWrite: Buffer.from("$0\r\n\r\n"),
      replies: [""],
    });

    test("'1234567890'", {
      toWrite: Buffer.from("$10\r\n1234567890\r\n"),
      replies: ["1234567890"],
    });

    test("null (RESP2 backwards compatibility)", {
      toWrite: Buffer.from("$-1\r\n"),
      replies: [null],
    });

    test("'OK' as Buffer", {
      typeMapping: {
        [RESP_TYPES.BLOB_STRING]: Buffer,
      },
      toWrite: Buffer.from("$2\r\nOK\r\n"),
      replies: [Buffer.from("OK")],
    });

    test("'é'", {
      toWrite: Buffer.from("$2\r\né\r\n"),
      replies: ["é"],
    });

    describe("without a CRLF terminator", () => {
      // A truncated reply ("$1\r\n") followed by the next reply must not be
      // decoded as "$" for the next command.
      const toWrite = Buffer.from("$1\r\n$1\r\ne\r\n");

      it("throws on a single chunk", () => {
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });

      it("throws when split at every byte boundary", () => {
        for (let split = 1; split < toWrite.length; split++) {
          const setup = setupTest({ toWrite });
          assert.throws(() => {
            setup.decoder.write(toWrite.subarray(0, split));
            setup.decoder.write(toWrite.subarray(split));
          }, /Expected CRLF/);
          assert.equal(setup.onReplySpy.callCount, 0);
        }
      });

      it("throws when only \\n is wrong", () => {
        const setup = setupTest({ toWrite });
        assert.throws(
          () => setup.decoder.write(Buffer.from("$2\r\nOK\rX")),
          /Expected CRLF/
        );
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });

    describe("null without a CRLF terminator", () => {
      // A truncated null bulk string ("$-1\r") followed by the next reply
      // must not be decoded as null while swallowing the next reply's
      // type byte.
      assertRejectsBadTerminator(
        Buffer.from("$-1\r+OK\r\n"),
        /Expected "-1\\r\\n"/
      );

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from("$-1\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(
          () => setup.decoder.write(toWrite),
          /Expected "-1\\r\\n"/
        );
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });
  });

  describe("VerbatimString", () => {
    test("''", {
      toWrite: Buffer.from("=4\r\ntxt:\r\n"),
      replies: [""],
    });

    test("'123456'", {
      toWrite: Buffer.from("=10\r\ntxt:123456\r\n"),
      replies: ["123456"],
    });

    test("'OK' as VerbatimString", {
      typeMapping: {
        [RESP_TYPES.VERBATIM_STRING]: VerbatimString,
      },
      toWrite: Buffer.from("=6\r\ntxt:OK\r\n"),
      replies: [new VerbatimString("txt", "OK")],
    });

    test("'OK' as Buffer", {
      typeMapping: {
        [RESP_TYPES.VERBATIM_STRING]: Buffer,
      },
      toWrite: Buffer.from("=6\r\ntxt:OK\r\n"),
      replies: [Buffer.from("OK")],
    });

    test("'é'", {
      toWrite: Buffer.from("=6\r\ntxt:é\r\n"),
      replies: ["é"],
    });
  });

  test("SimpleError", {
    toWrite: Buffer.from("-ERROR\r\n"),
    errorReplies: [new SimpleError("ERROR")],
  });

  describe("SimpleError without a CRLF terminator", () => {
    assertRejectsBadTerminator(Buffer.from("-ERR\r+OK\r\n"));

    it("throws when only \\n is wrong", () => {
      const toWrite = Buffer.from("-ERR\rX+OK\r\n");
      const setup = setupTest({ toWrite });
      assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
      assert.equal(setup.onReplySpy.callCount, 0);
      assert.equal(setup.onErrorReplySpy.callCount, 0);
    });
  });

  test("BlobError", {
    toWrite: Buffer.from("!5\r\nERROR\r\n"),
    errorReplies: [new BlobError("ERROR")],
  });

  describe("Array", () => {
    test("[]", {
      toWrite: Buffer.from("*0\r\n"),
      replies: [[]],
    });

    test("[0..9]", {
      toWrite: Buffer.from(
        `*10\r\n:0\r\n:1\r\n:2\r\n:3\r\n:4\r\n:5\r\n:6\r\n:7\r\n:8\r\n:9\r\n`
      ),
      replies: [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    });

    test("with all types", {
      toWrite: Buffer.from(
        [
          "*13\r\n",
          "_\r\n",
          "#f\r\n",
          ":0\r\n",
          "(0\r\n",
          ",0\r\n",
          "+\r\n",
          "$0\r\n\r\n",
          "=4\r\ntxt:\r\n",
          "-\r\n",
          "!0\r\n\r\n",
          "*0\r\n",
          "~0\r\n",
          "%0\r\n",
        ].join("")
      ),
      replies: [
        [
          null,
          false,
          0,
          BigInt(0),
          0,
          "",
          "",
          "",
          new SimpleError(""),
          new BlobError(""),
          [],
          [],
          {},
        ],
      ],
    });

    test("null (RESP2 backwards compatibility)", {
      toWrite: Buffer.from("*-1\r\n"),
      replies: [null],
    });

    describe("without a CRLF terminator", () => {
      // A truncated array length ("*2\r") followed by the next reply must
      // not be accepted while swallowing the next reply's type byte.
      assertRejectsBadTerminator(Buffer.from("*2\r$1\r\na\r\n"));

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from("*2\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(() => setup.decoder.write(toWrite), /Expected CRLF/);
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });

    describe("null without a CRLF terminator", () => {
      assertRejectsBadTerminator(
        Buffer.from("*-1\r+OK\r\n"),
        /Expected "-1\\r\\n"/
      );

      it("throws when only \\n is wrong", () => {
        const toWrite = Buffer.from("*-1\rX+OK\r\n");
        const setup = setupTest({ toWrite });
        assert.throws(
          () => setup.decoder.write(toWrite),
          /Expected "-1\\r\\n"/
        );
        assert.equal(setup.onReplySpy.callCount, 0);
      });
    });

    test("of blob strings (LRANGE)", {
      toWrite: Buffer.from("*3\r\n$3\r\nfoo\r\n$6\r\nbarbaz\r\n$0\r\n\r\n"),
      replies: [["foo", "barbaz", ""]],
    });

    test("of blob strings as Buffer", {
      typeMapping: {
        [RESP_TYPES.BLOB_STRING]: Buffer,
      },
      toWrite: Buffer.from("*2\r\n$3\r\nfoo\r\n$6\r\nbarbaz\r\n"),
      replies: [[Buffer.from("foo"), Buffer.from("barbaz")]],
    });

    test("of blob strings with null bulk (fast-path fallback)", {
      toWrite: Buffer.from("*3\r\n$3\r\nfoo\r\n$-1\r\n$3\r\nbar\r\n"),
      replies: [["foo", null, "bar"]],
    });

    test("of blob strings with multibyte utf8", {
      toWrite: Buffer.from("*2\r\n$2\r\né\r\n$3\r\nbar\r\n"),
      replies: [["é", "bar"]],
    });
  });

  describe("Set", () => {
    test("empty", {
      toWrite: Buffer.from("~0\r\n"),
      replies: [[]],
    });

    test("of 0..9", {
      toWrite: Buffer.from(
        `~10\r\n:0\r\n:1\r\n:2\r\n:3\r\n:4\r\n:5\r\n:6\r\n:7\r\n:8\r\n:9\r\n`
      ),
      replies: [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    });

    test("0..9 as Set", {
      typeMapping: {
        [RESP_TYPES.SET]: Set,
      },
      toWrite: Buffer.from(
        `~10\r\n:0\r\n:1\r\n:2\r\n:3\r\n:4\r\n:5\r\n:6\r\n:7\r\n:8\r\n:9\r\n`
      ),
      replies: [new Set([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])],
    });
  });

  describe("Map", () => {
    test("{}", {
      toWrite: Buffer.from("%0\r\n"),
      replies: [{}],
    });

    test("{ '0'..'9': <key> }", {
      toWrite: Buffer.from(
        `%10\r\n+0\r\n+0\r\n+1\r\n+1\r\n+2\r\n+2\r\n+3\r\n+3\r\n+4\r\n+4\r\n+5\r\n+5\r\n+6\r\n+6\r\n+7\r\n+7\r\n+8\r\n+8\r\n+9\r\n+9\r\n`
      ),
      replies: [
        {
          0: "0",
          1: "1",
          2: "2",
          3: "3",
          4: "4",
          5: "5",
          6: "6",
          7: "7",
          8: "8",
          9: "9",
        },
      ],
    });

    test("{ '0'..'9': <key> } as Map", {
      typeMapping: {
        [RESP_TYPES.MAP]: Map,
      },
      toWrite: Buffer.from(
        `%10\r\n+0\r\n+0\r\n+1\r\n+1\r\n+2\r\n+2\r\n+3\r\n+3\r\n+4\r\n+4\r\n+5\r\n+5\r\n+6\r\n+6\r\n+7\r\n+7\r\n+8\r\n+8\r\n+9\r\n+9\r\n`
      ),
      replies: [
        new Map([
          ["0", "0"],
          ["1", "1"],
          ["2", "2"],
          ["3", "3"],
          ["4", "4"],
          ["5", "5"],
          ["6", "6"],
          ["7", "7"],
          ["8", "8"],
          ["9", "9"],
        ]),
      ],
    });

    test("{ '0'..'9': <key> } as Array", {
      typeMapping: {
        [RESP_TYPES.MAP]: Array,
      },
      toWrite: Buffer.from(
        `%10\r\n+0\r\n+0\r\n+1\r\n+1\r\n+2\r\n+2\r\n+3\r\n+3\r\n+4\r\n+4\r\n+5\r\n+5\r\n+6\r\n+6\r\n+7\r\n+7\r\n+8\r\n+8\r\n+9\r\n+9\r\n`
      ),
      replies: [
        [
          "0",
          "0",
          "1",
          "1",
          "2",
          "2",
          "3",
          "3",
          "4",
          "4",
          "5",
          "5",
          "6",
          "6",
          "7",
          "7",
          "8",
          "8",
          "9",
          "9",
        ],
      ],
    });

    test("of blob strings (HGETALL)", {
      toWrite: Buffer.from(
        "%2\r\n$1\r\na\r\n$3\r\nfoo\r\n$1\r\nb\r\n$6\r\nbarbaz\r\n"
      ),
      replies: [{ a: "foo", b: "barbaz" }],
    });

    test("of blob strings (HGETALL) as Array", {
      typeMapping: {
        [RESP_TYPES.MAP]: Array,
      },
      toWrite: Buffer.from(
        "%2\r\n$1\r\na\r\n$3\r\nfoo\r\n$1\r\nb\r\n$6\r\nbarbaz\r\n"
      ),
      replies: [["a", "foo", "b", "barbaz"]],
    });
  });

  describe("Attribute", () => {
    test("DEBUG PROTOCOL attrib", {
      toWrite: Buffer.from(
        "|1\r\n$14\r\nkey-popularity\r\n*2\r\n$7\r\nkey:123\r\n:90\r\n$39\r\nSome real reply following the attribute\r\n"
      ),
      replies: ["Some real reply following the attribute"],
    });

    test("on an array element", {
      toWrite: Buffer.from("*2\r\n|1\r\n+a\r\n+b\r\n:1\r\n:2\r\n"),
      replies: [[1, 2]],
    });

    test("on a __proto__ map key", {
      typeMapping: {
        [RESP_TYPES.SIMPLE_STRING]: Buffer,
        [RESP_TYPES.BLOB_STRING]: Buffer,
      },
      toWrite: Buffer.from(
        "%1\r\n|1\r\n+a\r\n+b\r\n$9\r\n__proto__\r\n*1\r\n:1\r\n"
      ),
      replies: [
        Object.defineProperty({}, "__proto__", {
          value: [1],
          configurable: true,
          enumerable: true,
          writable: true,
        }),
      ],
    });
  });

  describe("Push", () => {
    test("[]", {
      toWrite: Buffer.from(">0\r\n"),
      pushReplies: [[]],
    });

    test("[0..9]", {
      toWrite: Buffer.from(
        `>10\r\n:0\r\n:1\r\n:2\r\n:3\r\n:4\r\n:5\r\n:6\r\n:7\r\n:8\r\n:9\r\n`
      ),
      pushReplies: [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    });
  });
});
