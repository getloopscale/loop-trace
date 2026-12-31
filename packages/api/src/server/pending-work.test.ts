import { describe, expect, it } from "vitest";

import { PendingWork } from "./pending-work.js";

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (err: Error) => void } {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("PendingWork", () => {
  it("settles at once when nothing is running", async () => {
    await expect(new PendingWork().settled()).resolves.toBeUndefined();
  });

  it("settles only after every tracked piece of work has finished", async () => {
    const pending = new PendingWork();
    const first = deferred();
    const second = deferred();
    pending.track(first.promise);
    pending.track(second.promise);

    let settled = false;
    const waiting = pending.settled().then(() => {
      settled = true;
    });
    first.resolve();
    await first.promise;
    await Promise.resolve();
    expect(settled).toBe(false);

    second.resolve();
    await waiting;
    expect(settled).toBe(true);
    expect(pending.size).toBe(0);
  });

  it("counts a failed piece of work as finished and leaves the failure to the caller", async () => {
    const pending = new PendingWork();
    const work = deferred();
    const tracked = pending.track(work.promise);
    const caught = tracked.catch((err: unknown) => (err as Error).message);
    work.reject(new Error("enqueue failed"));

    await expect(pending.settled()).resolves.toBeUndefined();
    await expect(caught).resolves.toBe("enqueue failed");
    expect(pending.size).toBe(0);
  });

  it("waits for work tracked while it was already waiting", async () => {
    const pending = new PendingWork();
    const first = deferred();
    const later = deferred();
    pending.track(first.promise);

    let settled = false;
    const waiting = pending.settled().then(() => {
      settled = true;
    });
    pending.track(later.promise);
    first.resolve();
    await first.promise;
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);

    later.resolve();
    await waiting;
    expect(settled).toBe(true);
  });
});
