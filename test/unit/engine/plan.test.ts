import { describe, expect, it } from "vitest";
import {
  faultTrialId,
  parseFaultTrialId,
  planTrials,
  type TrialPlanInput,
} from "../../../src/engine/plan.ts";
import { FAULT_KINDS } from "../../../src/scenario/definition.ts";

const INPUT: TrialPlanInput = {
  commits: 20,
  trials: 8,
  kinds: FAULT_KINDS,
  rerun: false,
  concurrentWrites: false,
  seed: 42,
  scenario: "prices",
  exhaustive: false,
};

function faults(input: Partial<TrialPlanInput> = {}) {
  return planTrials({ ...INPUT, ...input }).flatMap((trial) =>
    trial.kind === "fault" ? [trial.fault] : [],
  );
}

describe("planTrials", () => {
  it("is reproducible from the seed and changes with it", () => {
    expect(planTrials(INPUT)).toEqual(planTrials(INPUT));
    expect(planTrials({ ...INPUT, seed: 43 })).not.toEqual(planTrials(INPUT));
  });

  it("always covers the first, second, middle, second-to-last and last commits", () => {
    const commits = new Set(faults().map((fault) => fault.commit));

    for (const anchor of [1, 2, 10, 19, 20]) {
      expect(commits).toContain(anchor);
    }
  });

  it("spends exactly the budget on distinct faults, sorted by commit", () => {
    const planned = faults({ trials: 12 });

    expect(planned).toHaveLength(12);
    expect(
      new Set(planned.map((fault) => faultTrialId(fault.kind, fault.commit)))
        .size,
    ).toBe(12);
    expect(planned.map((fault) => fault.commit)).toEqual(
      [...planned.map((fault) => fault.commit)].sort((a, b) => a - b),
    );
  });

  it("uses every fault kind when the budget allows", () => {
    expect(new Set(faults().map((fault) => fault.kind))).toEqual(
      new Set(FAULT_KINDS),
    );
  });

  it("plans every kind at every commit when exhaustive, whatever the budget", () => {
    const planned = faults({ commits: 4, trials: 1, exhaustive: true });

    expect(planned).toHaveLength(FAULT_KINDS.length * 4);
    expect(
      new Set(planned.map((fault) => faultTrialId(fault.kind, fault.commit)))
        .size,
    ).toBe(FAULT_KINDS.length * 4);
  });

  it("orders faults at the same commit by fault kind", () => {
    expect(
      faults({ commits: 1, exhaustive: true }).map((fault) => fault.kind),
    ).toEqual([...FAULT_KINDS]);
  });

  it("caps the budget at the number of possible faults", () => {
    expect(faults({ commits: 2, trials: 100, kinds: ["crash"] })).toEqual([
      { kind: "crash", commit: 1 },
      { kind: "crash", commit: 2 },
    ]);
  });

  it("plans no faults when the clean run made no commits or none are wanted", () => {
    expect(faults({ commits: 0 })).toEqual([]);
    expect(faults({ trials: 0 })).toEqual([]);
  });

  it("appends the rerun and concurrent trials", () => {
    const planned = planTrials({
      ...INPUT,
      trials: 1,
      rerun: true,
      concurrentWrites: true,
    });

    expect(planned.map((trial) => trial.id).slice(-2)).toEqual([
      "rerun",
      "concurrent",
    ]);
  });
});

describe("fault trial ids", () => {
  it("round-trip", () => {
    for (const kind of FAULT_KINDS) {
      expect(parseFaultTrialId(faultTrialId(kind, 17))).toEqual({
        kind,
        commit: 17,
      });
    }
  });

  it.each([
    "crash",
    "crash@0",
    "crash@-1",
    "crash@01",
    "explode@3",
    "crash@1x",
    "rerun",
  ])("rejects %j", (id) => {
    expect(parseFaultTrialId(id)).toBeUndefined();
  });
});
