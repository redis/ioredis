import { expect } from "chai";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { createDiagnosticChannel } from "../../lib/utils/diagnostics";

describe("connection diagnostics", () => {
  it("removes only the specified listener from the ready channel", () => {
    const name = "ioredis:connection:ready";
    const ready = createDiagnosticChannel(name);
    const clients: number[] = [];
    const events: unknown[] = [];
    const onReady = (event: { clientId: number }) =>
      clients.push(event.clientId);
    const observe = (event: unknown) => events.push(event);

    subscribe(name, observe);
    ready.subscribe(onReady);
    try {
      if (ready.hasSubscribers) ready.publish({ clientId: 1, createTimeMs: 5 });
      ready.unsubscribe(onReady);
      if (ready.hasSubscribers) ready.publish({ clientId: 2 });
    } finally {
      ready.unsubscribe(onReady);
      unsubscribe(name, observe);
    }
    expect(clients).to.eql([1]);
    expect(events).to.eql([{ clientId: 1, createTimeMs: 5 }, { clientId: 2 }]);
  });
});
