import * as sinon from "sinon";
import { expect } from "chai";
import * as utils from "../../lib/utils";
import TLSProfiles from "../../lib/constants/TLSProfiles";

describe("utils", () => {
  describe(".convertBufferToString", () => {
    it("should return correctly", () => {
      expect(utils.convertBufferToString(Buffer.from("123"))).to.eql("123");
      expect(
        utils.convertBufferToString([Buffer.from("abc"), Buffer.from("abc")])
      ).to.eql(["abc", "abc"]);
      expect(
        utils.convertBufferToString([
          Buffer.from("abc"),
          [[Buffer.from("abc")]],
        ])
      ).to.eql(["abc", [["abc"]]]);
      expect(
        utils.convertBufferToString([
          Buffer.from("abc"),
          5,
          "b",
          [[Buffer.from("abc"), 4]],
        ])
      ).to.eql(["abc", 5, "b", [["abc", 4]]]);
    });

    it("should convert values of plain objects", () => {
      expect(
        utils.convertBufferToString(
          {
            a: Buffer.from("abc"),
            b: 5,
            c: [Buffer.from("abc"), { d: Buffer.from("abc") }],
          },
          "utf8"
        )
      ).to.eql({ a: "abc", b: 5, c: ["abc", { d: "abc" }] });
    });

    it("should leave non-plain objects untouched", () => {
      const date = new Date(0);

      expect(utils.convertBufferToString(date, "utf8")).to.equal(date);
    });

    it("should keep special keys as own properties", () => {
      const input: Record<string, unknown> = { a: Buffer.from("abc") };
      Object.defineProperty(input, "__proto__", {
        value: Buffer.from("x"),
        configurable: true,
        enumerable: true,
        writable: true,
      });

      const res = utils.convertBufferToString(input, "utf8") as Record<
        string,
        unknown
      >;

      expect(Object.getPrototypeOf(res)).to.equal(Object.prototype);
      expect(Object.getOwnPropertyDescriptor(res, "__proto__")?.value).to.equal(
        "x"
      );
      expect(res.a).to.equal("abc");
    });
  });

  describe(".wrapMultiResult", () => {
    it("should return correctly", () => {
      expect(utils.wrapMultiResult(null)).to.eql(null);
      expect(utils.wrapMultiResult([1, 2])).to.eql([
        [null, 1],
        [null, 2],
      ]);

      const error = new Error("2");
      expect(utils.wrapMultiResult([1, 2, error])).to.eql([
        [null, 1],
        [null, 2],
        [error],
      ]);
    });
  });

  describe(".isInt", () => {
    it("should return correctly", () => {
      expect(utils.isInt(2)).to.eql(true);
      expect(utils.isInt("2231")).to.eql(true);
      expect(utils.isInt("s")).to.eql(false);
      expect(utils.isInt("1s")).to.eql(false);
      expect(utils.isInt(false)).to.eql(false);
    });
  });

  describe(".packObject", () => {
    it("should return correctly", () => {
      expect(utils.packObject([1, 2])).to.eql({ 1: 2 });
      expect(utils.packObject([1, "2"])).to.eql({ 1: "2" });
      expect(utils.packObject([1, "2", "abc", "def"])).to.eql({
        1: "2",
        abc: "def",
      });
    });
  });

  describe(".timeout", () => {
    it("should return a callback", (done) => {
      let invoked = false;
      const wrappedCallback1 = utils.timeout(() => {
        invoked = true;
      }, 0);
      wrappedCallback1();

      let invokedTimes = 0;
      var wrappedCallback2 = utils.timeout(function (err) {
        expect(err.message).to.match(/timeout/);
        invokedTimes += 1;
        wrappedCallback2();
        setTimeout(() => {
          expect(invoked).to.eql(true);
          expect(invokedTimes).to.eql(1);
          done();
        }, 0);
      }, 0);
    });
  });

  describe(".convertObjectToArray", () => {
    it("should return correctly", () => {
      const nullObject = Object.create(null);
      nullObject.abc = "def";
      expect(utils.convertObjectToArray(nullObject)).to.eql(["abc", "def"]);
      expect(utils.convertObjectToArray({ 1: 2 })).to.eql(["1", 2]);
      expect(utils.convertObjectToArray({ 1: "2" })).to.eql(["1", "2"]);
      expect(utils.convertObjectToArray({ 1: "2", abc: "def" })).to.eql([
        "1",
        "2",
        "abc",
        "def",
      ]);
    });
  });

  describe(".convertMapToArray", () => {
    it("should return correctly", () => {
      expect(utils.convertMapToArray(new Map([["1", 2]]))).to.eql(["1", 2]);
      expect(utils.convertMapToArray(new Map([[1, 2]]))).to.eql([1, 2]);
      expect(
        utils.convertMapToArray(
          new Map<number | string, string>([
            [1, "2"],
            ["abc", "def"],
          ])
        )
      ).to.eql([1, "2", "abc", "def"]);
    });
  });

  describe(".defaults", () => {
    it("should assign source properties if missing on `object`", () => {
      const actual = utils.defaults({ a: 1 }, { a: 2, b: 2 });

      expect(actual).to.eql({ a: 1, b: 2 });
    });

    it("should accept multiple sources", () => {
      const expected = { a: 1, b: 2, c: 3 };
      let actual = utils.defaults({ a: 1, b: 2 }, { b: 3 }, { c: 3 });

      expect(actual).to.eql(expected);

      actual = utils.defaults({ a: 1, b: 2 }, { b: 3, c: 3 }, { c: 2 });
      expect(actual).to.eql(expected);
    });

    it("should not overwrite `null` values", () => {
      const actual = utils.defaults({ a: null }, { a: 1 });

      expect((actual as any).a).to.eql(null);
    });

    it("should overwrite `undefined` values", () => {
      const actual = utils.defaults({ a: undefined }, { a: 1 });

      expect((actual as any).a).to.eql(1);
    });

    it("should assign `undefined` values", () => {
      const source = { a: undefined, b: 1 };
      const actual = utils.defaults({}, source);

      expect(actual).to.eql({ a: undefined, b: 1 });
    });

    it("should assign inherited enumerable source properties", () => {
      const source = Object.create({ a: 1 });
      source.b = 2;

      const actual = utils.defaults({}, source);

      expect(actual).to.eql({ a: 1, b: 2 });
    });

    it("should assign properties that shadow those on `Object.prototype`", () => {
      const objectProto = Object.prototype;
      const object = {
        constructor: objectProto.constructor,
        hasOwnProperty: objectProto.hasOwnProperty,
        isPrototypeOf: objectProto.isPrototypeOf,
        propertyIsEnumerable: objectProto.propertyIsEnumerable,
        toLocaleString: objectProto.toLocaleString,
        toString: objectProto.toString,
        valueOf: objectProto.valueOf,
      };

      const source = {
        constructor: 1,
        hasOwnProperty: 2,
        isPrototypeOf: 3,
        propertyIsEnumerable: 4,
        toLocaleString: 5,
        toString: 6,
        valueOf: 7,
      };

      expect(utils.defaults({}, source)).to.eql({ ...source });
      expect(utils.defaults({}, object, source)).to.eql({ ...object });
    });

    it("should be used as a iteratee", () => {
      const array = [{ b: 1 }, { c: 2 }, { d: 3 }];
      const source = { a: 4 };

      array.forEach((...args: any[]) => utils.defaults(source, ...args));

      expect(source).to.eql({ a: 4, b: 1, c: 2, d: 3 });
    });

    it("should not throw an error when a source is `undefined`", () => {
      const source = undefined;
      const actual = utils.defaults({ a: 1 }, source);

      expect(actual).to.eql({ a: 1 });
    });

    it("should not throw an error when a source is `null`", () => {
      const source = null;
      const actual = utils.defaults({ a: 1 }, source);

      expect(actual).to.eql({ a: 1 });
    });
  });

  describe(".isArguments", () => {
    it("should return `true` for `arguments` objects", () => {
      const args = (function () {
        return arguments;
      })();

      const strictArgs = (function () {
        "use strict";
        return arguments;
      })();

      expect(utils.isArguments(args)).to.eql(true);
      expect(utils.isArguments(strictArgs)).to.eql(true);
    });

    it("should return `false` for non `arguments` objects", () => {
      const symbol = Symbol("test-symbol");
      const slice = Array.prototype.slice;
      const falsey = [undefined, null, false, 0, NaN, ""];
      const stubFalse = () => false;
      const expected = falsey.map(stubFalse);
      const actual = falsey.map((value, index) =>
        index ? utils.isArguments(value) : utils.isArguments()
      );

      expect(actual).to.eql(expected);

      expect(utils.isArguments([1, 2, 3])).to.eql(false);
      expect(utils.isArguments(true)).to.eql(false);
      expect(utils.isArguments(new Date())).to.eql(false);
      expect(utils.isArguments(new Error())).to.eql(false);
      expect(utils.isArguments(slice)).to.eql(false);
      expect(utils.isArguments({ 0: 1, callee: utils.noop, length: 1 })).to.eql(
        false
      );
      expect(utils.isArguments(1)).to.eql(false);
      expect(utils.isArguments(/x/)).to.eql(false);
      expect(utils.isArguments("a")).to.eql(false);
      expect(utils.isArguments(symbol)).to.eql(false);
    });
  });

  describe(".toArg", () => {
    it("should return correctly", () => {
      expect(utils.toArg(null)).to.eql("");
      expect(utils.toArg(undefined)).to.eql("");
      expect(utils.toArg("abc")).to.eql("abc");
      expect(utils.toArg(123)).to.eql("123");
    });
  });

  describe(".toError", () => {
    it("returns errors unchanged and wraps other values", () => {
      const error = new Error("original");

      expect(utils.toError(error)).to.equal(error);
      expect(utils.toError("failure")).to.be.instanceOf(Error);
      expect(utils.toError("failure").message).to.equal("failure");
    });
  });

  describe(".optimizeErrorStack", () => {
    it("should return correctly", () => {
      const error = new Error();
      const res = utils.optimizeErrorStack(
        error,
        new Error().stack + "\n@",
        __dirname
      );
      expect(res.stack.split("\n").pop()).to.eql("@");
    });
  });

  describe(".parseURL", () => {
    it("should return correctly", () => {
      expect(utils.parseURL("/tmp.sock")).to.eql({ path: "/tmp.sock" });
      expect(utils.parseURL("127.0.0.1")).to.eql({ host: "127.0.0.1" });
      expect(utils.parseURL("6379")).to.eql({ port: "6379" });
      expect(utils.parseURL("127.0.0.1:6379")).to.eql({
        host: "127.0.0.1",
        port: "6379",
      });
      // TODO(next major): Consider rejecting protocol-relative Redis URLs early
      // and requiring redis:// or rediss:// instead. Keep this behavior in 5.x
      // for backward compatibility.
      expect(utils.parseURL("//service-redis:6379")).to.eql({
        host: "service-redis",
        port: "6379",
      });
      expect(utils.parseURL("//pi.local:6379?family=4")).to.eql({
        host: "pi.local",
        port: "6379",
        family: 4,
      });
      expect(utils.parseURL("//127.0.0.1:6379/4?key=value")).to.eql({
        host: "127.0.0.1",
        port: "6379",
        db: "4",
        key: "value",
      });
      expect(utils.parseURL("127.0.0.1:6379?db=2&key=value")).to.eql({
        host: "127.0.0.1",
        port: "6379",
        db: "2",
        key: "value",
      });
      expect(
        utils.parseURL("redis://user:pass@127.0.0.1:6380/4?key=value")
      ).to.eql({
        host: "127.0.0.1",
        port: "6380",
        db: "4",
        username: "user",
        password: "pass",
        key: "value",
      });
      expect(
        utils.parseURL("redis://user:pass:word@127.0.0.1:6380/4?key=value")
      ).to.eql({
        host: "127.0.0.1",
        port: "6380",
        db: "4",
        username: "user",
        password: "pass:word",
        key: "value",
      });
      expect(utils.parseURL("redis://:authpassword@127.0.0.1:6380/4")).to.eql({
        host: "127.0.0.1",
        port: "6380",
        db: "4",
        username: "",
        password: "authpassword",
      });
      expect(utils.parseURL("redis://user@127.0.0.1:6380/4?key=value")).to.eql({
        host: "127.0.0.1",
        port: "6380",
        db: "4",
        username: "user",
        password: "",
        key: "value",
      });
      expect(utils.parseURL("redis://127.0.0.1/")).to.eql({
        host: "127.0.0.1",
      });
      expect(
        utils.parseURL("rediss://user:pass@127.0.0.1:6380/4?key=value")
      ).to.eql({
        host: "127.0.0.1",
        port: "6380",
        db: "4",
        username: "user",
        password: "pass",
        key: "value",
      });
      expect(utils.parseURL("redis://127.0.0.1/?family=6")).to.eql({
        host: "127.0.0.1",
        family: 6,
      });
      expect(utils.parseURL("redis://127.0.0.1/?family=IPv6")).to.eql({
        host: "127.0.0.1",
        family: "IPv6",
      });
      expect(utils.parseURL("REDIS://127.0.0.1:6379/0")).to.eql({
        host: "127.0.0.1",
        port: "6379",
        db: "0",
      });
      expect(utils.parseURL("redis://[::1]:6379/0")).to.eql({
        host: "::1",
        port: "6379",
        db: "0",
      });
      expect(utils.parseURL("[::1]:6379")).to.eql({
        host: "::1",
        port: "6379",
      });
      expect(utils.parseURL("/tmp/redis.sock?key=value")).to.eql({
        path: "/tmp/redis.sock",
        key: "value",
      });
      expect(utils.parseURL("/tmp/redis.sock?path=/other.sock")).to.eql({
        path: "/tmp/redis.sock",
      });
    });

    it("should convert numeric options in the query string", () => {
      const options = [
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
      for (const option of options) {
        expect(utils.parseURL(`redis://localhost?${option}=2`)).to.eql({
          host: "localhost",
          [option]: 2,
        });
      }
      expect(utils.parseURL("/tmp/redis.sock?connectTimeout=0")).to.eql({
        path: "/tmp/redis.sock",
        connectTimeout: 0,
      });
    });

    it("should convert boolean options in the query string", () => {
      const options = [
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
      for (const option of options) {
        for (const value of [true, false]) {
          expect(utils.parseURL(`redis://localhost?${option}=${value}`)).to.eql(
            { host: "localhost", [option]: value }
          );
        }
      }
    });

    it("should keep other query string values as strings", () => {
      for (const query of [
        "connectTimeout=",
        "connectTimeout=abc",
        "connectTimeout=5s",
        "connectTimeout=1.5",
        "connectTimeout=-1",
        "maxRetriesPerRequest=null",
        "lazyConnect=1",
        "lazyConnect=TRUE",
        "lazyConnect=",
        "username=123",
        "password=true",
        "connectionName=123",
        "keyPrefix=123",
        "name=123",
        "db=2",
        "tls=false",
        "enableTLSForSentinelMode=false",
        "tls=RedisCloudFixed",
        "unknownOption=123",
        "unknownOption=false",
      ]) {
        const [key, value] = query.split("=");
        expect(utils.parseURL(`redis://localhost?${query}`)).to.eql({
          host: "localhost",
          [key]: value,
        });
      }
      expect(utils.parseURL("redis://123:456@localhost")).to.eql({
        host: "localhost",
        username: "123",
        password: "456",
      });
    });
  });

  describe(".resolveTLSProfile", () => {
    it("should leave options alone when no tls profile is set", () => {
      [
        { host: "localhost", port: 6379 },
        { host: "localhost", port: 6379, tls: true },
        { host: "localhost", port: 6379, tls: false },
        { host: "localhost", port: 6379, tls: "foo" },
        { host: "localhost", port: 6379, tls: {} },
        { host: "localhost", port: 6379, tls: { ca: "foo" } },
        { host: "localhost", port: 6379, tls: { profile: "foo" } },
      ].forEach((options) => {
        expect(utils.resolveTLSProfile(options)).to.eql(options);
      });
    });

    it("should have redis.com profiles defined", () => {
      expect(TLSProfiles).to.have.property("RedisCloudFixed");
      expect(TLSProfiles).to.have.property("RedisCloudFlexible");
    });

    it("should read profile from options.tls.profile", () => {
      const input = {
        host: "localhost",
        port: 6379,
        tls: { profile: "RedisCloudFixed" },
      };
      const expected = {
        host: "localhost",
        port: 6379,
        tls: TLSProfiles.RedisCloudFixed,
      };

      expect(utils.resolveTLSProfile(input)).to.eql(expected);
    });

    it("should read profile from options.tls", () => {
      const input = {
        host: "localhost",
        port: 6379,
        tls: "RedisCloudFixed",
      };
      const expected = {
        host: "localhost",
        port: 6379,
        tls: TLSProfiles.RedisCloudFixed,
      };

      expect(utils.resolveTLSProfile(input)).to.eql(expected);
    });

    it("supports extra options when using options.tls.profile", () => {
      const input = {
        host: "localhost",
        port: 6379,
        tls: { profile: "RedisCloudFixed", key: "foo" },
      };
      const expected = {
        host: "localhost",
        port: 6379,
        tls: {
          ...TLSProfiles.RedisCloudFixed,
          key: "foo",
        },
      };

      expect(utils.resolveTLSProfile(input)).to.eql(expected);
    });
  });

  describe(".sample", () => {
    it("should return a random value", () => {
      let stub = sinon.stub(Math, "random").callsFake(() => 0);
      expect(utils.sample([1, 2, 3])).to.eql(1);
      expect(utils.sample([1, 2, 3], 1)).to.eql(2);
      expect(utils.sample([1, 2, 3], 2)).to.eql(3);
      stub.restore();

      stub = sinon.stub(Math, "random").callsFake(() => 0.999999);
      expect(utils.sample([1, 2, 3])).to.eql(3);
      expect(utils.sample([1, 2, 3], 1)).to.eql(3);
      expect(utils.sample([1, 2, 3], 2)).to.eql(3);
      stub.restore();
    });
  });

  describe(".shuffle", () => {
    function compareArray(arr1, arr2) {
      if (arr1.length !== arr2.length) {
        return false;
      }
      arr1.sort();
      arr2.sort();
      for (let i = 0; i < arr1.length; i++) {
        if (arr1[i] !== arr2[i]) {
          return false;
        }
      }
      return true;
    }
    function testShuffle(arr) {
      const origin = arr.slice(0);
      expect(compareArray(origin, utils.shuffle(arr))).to.eql(true);
    }
    it("contains all items", () => {
      testShuffle([1]);
      testShuffle([1, 2]);
      testShuffle([2, 1]);
      testShuffle([1, 1, 1]);
      testShuffle([1, 2, 3]);
      testShuffle([3, -1, 0, 2, -1]);
      testShuffle(["a", "b", "d", "c"]);
      testShuffle(["c", "b"]);
    });

    it("mutates the original array", () => {
      const arr = [3, 7];
      const ret = utils.shuffle(arr);
      expect(arr === ret).to.eql(true);
    });

    it("shuffles the array", () => {
      const arr = [1, 2, 3, 4];
      const copy = arr.slice(0);
      // eslint-disable-next-line no-constant-condition
      while (true) {
        utils.shuffle(copy);
        for (let i = 0; i < copy.length; i++) {
          if (arr[i] !== copy[i]) {
            return;
          }
        }
      }
    });
  });
});
