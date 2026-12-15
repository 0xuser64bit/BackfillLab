import { describe, expect, it } from "vitest";
import { mapWithLimit } from "../../../src/shared/concurrency.ts";

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Lets every pending promise callback run. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("mapWithLimit", () => {
  it("keeps input order and never runs more than the limit at once", async () => {
    const gates = [1, 2, 3, 4, 5].map(() => deferred<void>());
    let running = 0;
    let peak = 0;

    const mapping = mapWithLimit([0, 1, 2, 3, 4], 2, async (index) => {
      running += 1;
      peak = Math.max(peak, running);
      await gates[index]?.promise;
      running -= 1;
      return index * 10;
    });
    // Finish them out of order.
    for (const index of [1, 0, 3, 4, 2]) {
      gates[index]?.resolve();
      await flush();
    }

    expect(await mapping).toEqual([0, 10, 20, 30, 40]);
    expect(peak).toBe(2);
  });

  it("rejects only after the calls already running have settled", async () => {
    const second = deferred<number>();
    const started: number[] = [];
    let settled = false;

    const mapping = mapWithLimit([1, 2, 3, 4], 2, async (value) => {
      started.push(value);
      if (value === 1) {
        throw new Error("boom");
      }
      return value === 2 ? second.promise : value;
    });
    const outcome = mapping.then(
      () => "resolved",
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    await flush();

    expect(settled).toBe(false);
    second.resolve(2);
    expect(await outcome).toMatchObject({ message: "boom" });
    // Nothing new started after the failure.
    expect(started).toEqual([1, 2]);
  });

  it("handles an empty list", async () => {
    expect(await mapWithLimit([], 4, async () => 1)).toEqual([]);
  });
});
