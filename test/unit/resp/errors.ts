import { strict as assert } from "assert";
import { BlobError, SimpleError } from "../../../lib/resp/errors";

describe("resp errors", () => {
  it("exposes the error code of a SimpleError", () => {
    const message =
      "NOGROUP No such key 'mystream' or consumer group 'mygroup'";
    const err = new SimpleError(message);
    assert.equal(err.code, "NOGROUP");
    assert.equal(err.name, "ReplyError");
    assert.equal(err.message, message);
  });

  it("exposes the error code of a BlobError", () => {
    const message =
      "WRONGTYPE Operation against a key holding the wrong kind of value";
    const err = new BlobError(message);
    assert.equal(err.code, "WRONGTYPE");
    assert.equal(err.name, "ReplyError");
    assert.equal(err.message, message);
  });

  it("uses the whole message as the code when it has no space", () => {
    assert.equal(new SimpleError("ERROR").code, "ERROR");
    assert.equal(new BlobError("ERROR").code, "ERROR");
  });

  it("has an empty code for an empty message", () => {
    assert.equal(new SimpleError("").code, "");
    assert.equal(new BlobError("").code, "");
  });
});
