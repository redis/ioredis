import { expect } from "chai";
import * as sinon from "sinon";
import DelayQueue from "../../../lib/cluster/DelayQueue";

describe("DelayQueue", () => {
  afterEach(() => {
    sinon.restore();
  });

  it("cancels pending timers and invokes onCancel on clear()", () => {
    const clock = sinon.useFakeTimers();
    const queue = new DelayQueue();
    const item = sinon.spy();
    const onCancel = sinon.spy();

    queue.push("clusterdown", item, { timeout: 500, onCancel });
    queue.clear();

    expect(onCancel.callCount).to.equal(1);

    clock.tick(1000);
    expect(item.callCount).to.equal(0);
  });

  it("ignores an in-flight callback completion after clear() and allows reuse", () => {
    const clock = sinon.useFakeTimers();
    const queue = new DelayQueue();
    const firstItem = sinon.spy();
    const firstCancel = sinon.spy();
    const secondItem = sinon.spy();
    let finishFirstCallback: (() => void) | undefined;

    queue.push("clusterdown", firstItem, {
      timeout: 100,
      callback: (done: () => void) => {
        finishFirstCallback = done;
      },
      onCancel: firstCancel,
    });

    clock.tick(100);
    expect(finishFirstCallback).to.be.a("function");

    // Clear while the async callback is still in flight, then schedule a fresh bucket timer.
    queue.clear();
    expect(firstCancel.callCount).to.equal(1);

    queue.push("clusterdown", secondItem, {
      timeout: 200,
      callback: (done: () => void) => done(),
    });

    // Late completion of the pre-clear callback must not drop or execute the new batch.
    finishFirstCallback!();
    expect(firstItem.callCount).to.equal(0);
    expect(secondItem.callCount).to.equal(0);

    clock.tick(200);
    expect(secondItem.callCount).to.equal(1);
  });
});
