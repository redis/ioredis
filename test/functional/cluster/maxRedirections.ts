import * as calculateSlot from "../../../lib/utils/calculateSlot";
import MockServer from "../../helpers/mock_server";
import { expect } from "chai";
import { Cluster, ReplyError } from "../../../lib";

describe("cluster:maxRedirections", () => {
  it("should return error when reached max redirection", (done) => {
    let redirectTimes = 0;
    const argvHandler = function (argv) {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return [
          [0, 1, ["127.0.0.1", 30001]],
          [2, 16383, ["127.0.0.1", 30002]],
        ];
      } else if (argv[0] === "get" && argv[1] === "foo") {
        redirectTimes += 1;
        return new Error("ASK " + calculateSlot("foo") + " 127.0.0.1:30001");
      }
    };
    new MockServer(30001, argvHandler);
    new MockServer(30002, argvHandler);

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      maxRedirections: 5,
    });
    cluster.get("foo", function (err) {
      expect(redirectTimes).to.eql(6);
      expect(err.message).to.match(/Too many Cluster redirections/);
      cluster.disconnect();
      done();
    });
  });

  it("should return the original error with maxRedirections: 0", (done) => {
    const wrongType =
      "WRONGTYPE Operation against a key holding the wrong kind of value";
    new MockServer(30001, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return [[0, 16383, ["127.0.0.1", 30001]]];
      } else if (argv[0] === "get" && argv[1] === "foo") {
        return new Error(wrongType);
      }
    });

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      maxRedirections: 0,
    });
    cluster.get("foo", function (err) {
      expect(err).to.be.instanceOf(ReplyError);
      expect(err.message).to.eql(wrongType);
      cluster.disconnect();
      done();
    });
  });

  it("should return the original error after a MOVED when maxRedirections is 1", (done) => {
    const wrongType =
      "WRONGTYPE Operation against a key holding the wrong kind of value";
    new MockServer(30001, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return [[0, 16383, ["127.0.0.1", 30001]]];
      }
      if (argv[0] === "get" && argv[1] === "foo") {
        return new Error("MOVED " + calculateSlot("foo") + " 127.0.0.1:30002");
      }
    });
    new MockServer(30002, (argv) => {
      if (argv[0] === "cluster" && argv[1] === "SLOTS") {
        return [
          [0, 16381, ["127.0.0.1", 30001]],
          [16382, 16383, ["127.0.0.1", 30002]],
        ];
      }
      if (argv[0] === "get" && argv[1] === "foo") {
        return new Error(wrongType);
      }
    });

    const cluster = new Cluster([{ host: "127.0.0.1", port: "30001" }], {
      maxRedirections: 1,
    });
    cluster.get("foo", function (err) {
      expect(err).to.be.instanceOf(ReplyError);
      expect(err.message).to.eql(wrongType);
      cluster.disconnect();
      done();
    });
  });
});
