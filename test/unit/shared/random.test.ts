import { describe, expect, it } from "vitest";
import {
  createRandom,
  MAX_SEED,
  parseSeed,
} from "../../../src/shared/random.ts";

function take(seed: number, stream: string, count: number): number[] {
  const random = createRandom(seed, stream);
  return Array.from({ length: count }, () => random.next());
}

describe("createRandom", () => {
  it("repeats the same sequence for the same seed and stream", () => {
    expect(take(42, "plan", 20)).toEqual(take(42, "plan", 20));
  });

  it("gives independent sequences for other seeds and streams", () => {
    const base = take(42, "plan", 5);

    expect(take(43, "plan", 5)).not.toEqual(base);
    expect(take(42, "workload", 5)).not.toEqual(base);
  });

  it("returns numbers in [0, 1) and integers within inclusive bounds", () => {
    const random = createRandom(7);
    const integers = new Set<number>();
    for (let index = 0; index < 2000; index += 1) {
      const value = random.next();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
      integers.add(random.integer(3, 6));
    }

    expect([...integers].sort()).toEqual([3, 4, 5, 6]);
  });

  it("shuffles into a permutation without changing its input", () => {
    const items = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8]);

    const shuffled = createRandom(1).shuffle(items);

    expect([...shuffled].sort()).toEqual([...items]);
    expect(shuffled).not.toEqual(items);
    expect(createRandom(1).shuffle(items)).toEqual(shuffled);
  });

  it("forks independent, reproducible streams", () => {
    const first = createRandom(42, "workload");
    const second = createRandom(42, "workload");
    const workerA = first.fork("worker:0");
    const workerB = first.fork("worker:1");
    const againA = second.fork("worker:0");
    const againB = second.fork("worker:1");

    expect(Array.from({ length: 5 }, () => workerA.next())).toEqual(
      Array.from({ length: 5 }, () => againA.next()),
    );
    expect(Array.from({ length: 5 }, () => workerB.next())).toEqual(
      Array.from({ length: 5 }, () => againB.next()),
    );
    expect(createRandom(42, "workload").fork("worker:0").next()).not.toBe(
      createRandom(42, "workload").fork("worker:1").next(),
    );
  });

  it("can leave any item where it was, as an unbiased shuffle must", () => {
    // A biased shuffle (Sattolo's algorithm, an off-by-one in the swap
    // range) never leaves the first item in place.
    const firstStays = Array.from({ length: 200 }, (_, seed) =>
      createRandom(seed).shuffle([0, 1, 2, 3]),
    ).filter((shuffled) => shuffled[0] === 0);

    expect(firstStays.length).toBeGreaterThan(0);
  });
});

describe("parseSeed", () => {
  it.each([
    ["0", 0],
    ["482913", 482_913],
    [String(MAX_SEED), MAX_SEED],
  ])("accepts %s", (text, seed) => {
    expect(parseSeed(text)).toBe(seed);
  });

  it.each([
    "",
    "-1",
    "1.5",
    "abc",
    "0x10",
    String(MAX_SEED + 1),
    "12345678901",
  ])("rejects %j", (text) => {
    expect(parseSeed(text)).toBeUndefined();
  });
});
