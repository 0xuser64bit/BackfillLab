import { FAULT_KINDS, type FaultKind } from "../scenario/definition.ts";
import { createRandom } from "../shared/random.ts";

/** A trial to run after the clean runs. */
export type PlannedTrial =
  | {
      readonly id: string;
      readonly kind: "fault";
      readonly fault: { readonly kind: FaultKind; readonly commit: number };
    }
  | { readonly id: "rerun"; readonly kind: "rerun" }
  | { readonly id: "concurrent"; readonly kind: "concurrent" };

export interface TrialPlanInput {
  /** Write commits the clean run made. */
  readonly commits: number;
  readonly trials: number;
  readonly kinds: readonly FaultKind[];
  readonly rerun: boolean;
  readonly concurrentWrites: boolean;
  readonly seed: number;
  /** Separates the random choices of scenarios that share a seed. */
  readonly scenario: string;
  /** Every fault kind at every commit, ignoring `trials`. */
  readonly exhaustive: boolean;
}

/** The id of a fault trial, for example `crash@3`. */
export function faultTrialId(kind: FaultKind, commit: number): string {
  return `${kind}@${commit}`;
}

/** Parses a fault trial id; undefined when it is not one. */
export function parseFaultTrialId(
  id: string,
): { readonly kind: FaultKind; readonly commit: number } | undefined {
  const match = /^([a-z-]+)@([1-9]\d{0,8})$/.exec(id);
  const kind = FAULT_KINDS.find((candidate) => candidate === match?.[1]);
  return kind === undefined || match?.[2] === undefined
    ? undefined
    : { kind, commit: Number(match[2]) };
}

/**
 * Chooses which faults to inject, deterministically from the seed.
 *
 * Commit positions are tried in this order: the first, the last, the middle,
 * the second, the second to last (where off-by-one and resume bugs live),
 * then the rest at random. Each position gets a different fault kind than
 * the one before it, and later rounds give every position the kinds it has
 * not had yet, until the budget is spent or every combination is planned.
 */
export function planTrials(input: TrialPlanInput): PlannedTrial[] {
  const random = createRandom(input.seed, `plan:${input.scenario}`);
  const total = input.commits * input.kinds.length;
  const budget = input.exhaustive ? total : Math.min(input.trials, total);
  const kinds = random.shuffle(input.kinds);

  const anchors = [
    1,
    input.commits,
    Math.ceil(input.commits / 2),
    2,
    input.commits - 1,
  ].filter((commit) => commit >= 1 && commit <= input.commits);
  const rest = Array.from(
    { length: input.commits },
    (_, index) => index + 1,
  ).filter((commit) => !anchors.includes(commit));
  const positions = [...new Set(anchors), ...random.shuffle(rest)];

  const chosen: { kind: FaultKind; commit: number }[] = [];
  for (let round = 0; chosen.length < budget; round += 1) {
    for (const [index, commit] of positions.entries()) {
      if (chosen.length >= budget) {
        break;
      }
      const kind = kinds[(index + round) % kinds.length] as FaultKind;
      chosen.push({ kind, commit });
    }
  }

  chosen.sort(
    (a, b) =>
      a.commit - b.commit ||
      FAULT_KINDS.indexOf(a.kind) - FAULT_KINDS.indexOf(b.kind),
  );
  const planned: PlannedTrial[] = chosen.map((fault) => ({
    id: faultTrialId(fault.kind, fault.commit),
    kind: "fault",
    fault,
  }));
  if (input.rerun) {
    planned.push({ id: "rerun", kind: "rerun" });
  }
  if (input.concurrentWrites) {
    planned.push({ id: "concurrent", kind: "concurrent" });
  }
  return planned;
}
