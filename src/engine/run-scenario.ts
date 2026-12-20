import type { Client } from "pg";
import type { DatabaseManager, ManagedDatabase } from "../database/manager.ts";
import type { CommitRecord } from "../runner/proxy.ts";
import {
  type FaultKind,
  isStatementFaultKind,
} from "../scenario/definition.ts";
import type { Scenario } from "../scenario/scenario.ts";
import { mapWithLimit } from "../shared/concurrency.ts";
import { BackfillLabError, ExitCode } from "../shared/errors.ts";
import { formatDuration, plural } from "../shared/format.ts";
import { createRandom } from "../shared/random.ts";
import { compareWithBaseline } from "../verification/compare.ts";
import {
  capturePreserved,
  evaluateInvariants,
  type PreservedValue,
} from "../verification/invariants.ts";
import {
  type ComparisonPlan,
  type Fingerprints,
  fingerprintTables,
  planComparison,
  prepareVerificationSession,
  sameState,
} from "../verification/snapshot.ts";
import { type BackfillExecution, executeBackfill } from "./execute.ts";
import { type PlannedTrial, parseFaultTrialId, planTrials } from "./plan.ts";
import type { ScenarioResult, TrialFailure, TrialResult } from "./result.ts";
import { applySetup } from "./setup.ts";
import { startWorkload, type WorkloadStatistics } from "./workload.ts";

type TrialFault = { readonly kind: FaultKind; readonly commit: number };

/** Longest a single invariant query may run. */
const INVARIANT_TIMEOUT_MS = 60_000;

export type RunEvent =
  | {
      readonly type: "phase";
      readonly scenario: string;
      readonly phase: "setup" | "clean-runs" | "trials" | "cleanup";
      readonly trials?: number;
    }
  | {
      readonly type: "trial-finished";
      readonly scenario: string;
      readonly trial: TrialResult;
      readonly finished: number;
      readonly total: number;
    };

export interface ScenarioRunOptions {
  readonly manager: DatabaseManager;
  readonly scenario: Scenario;
  readonly seed: number;
  /** The environment BackfillLab runs with (for allow-listed variables). */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** Trials run at the same time. */
  readonly parallelism: number;
  /** Overrides the scenario's `faults.trials`. */
  readonly trialBudget?: number;
  /** Every fault kind at every commit. */
  readonly exhaustive?: boolean;
  /** Only these trial ids (the clean run always runs). */
  readonly only?: readonly string[];
  readonly onEvent?: (event: RunEvent) => void;
  readonly onOutput?: (
    trial: string,
    stream: "stdout" | "stderr",
    text: string,
  ) => void;
  readonly signal?: AbortSignal;
}

/**
 * Tests one scenario end to end (ADR 0012, ADR 0014):
 *
 * 1. builds a template database from the schema and seed, and freezes it;
 * 2. runs the backfill twice without faults (baseline and calibration) to
 *    learn the expected final state and which columns are nondeterministic;
 * 3. runs every planned trial on its own copy of the template, injecting
 *    one fault each and restarting the backfill after failures;
 * 4. compares each trial's final state with the baseline and evaluates the
 *    scenario's invariants and limits.
 *
 * Scenario problems (setup failures, invalid trial ids) are reported in the
 * result; only bugs and interruptions throw.
 */
export async function runScenario(
  options: ScenarioRunOptions,
): Promise<ScenarioResult> {
  const started = performance.now();
  const { scenario } = options;
  const databases: ManagedDatabase[] = [];
  const clients: Client[] = [];
  const result = (
    fields: Omit<
      ScenarioResult,
      "name" | "description" | "file" | "seed" | "durationMs"
    >,
  ): ScenarioResult => ({
    name: scenario.name,
    description: scenario.description,
    file: scenario.file,
    seed: options.seed,
    durationMs: Math.round(performance.now() - started),
    ...fields,
  });

  try {
    return await runPhases(options, databases, clients, result);
  } catch (error) {
    if (options.signal?.aborted === true) {
      throw new BackfillLabError("Interrupted.", {
        code: "RUN_INTERRUPTED",
        cause: error,
      });
    }
    if (error instanceof BackfillLabError) {
      return result({
        passed: false,
        error: { code: error.code, message: error.message },
        trials: [],
        notes: [],
      });
    }
    throw error;
  } finally {
    options.onEvent?.({
      type: "phase",
      scenario: scenario.name,
      phase: "cleanup",
    });
    await Promise.all(clients.map((client) => client.end().catch(() => {})));
    // Try every drop; a failed one is retried when the manager closes, which
    // drops everything it created, so it must not hide the run's result.
    for (const database of databases) {
      await options.manager.dropDatabase(database).catch(() => undefined);
    }
  }
}

type ResultBuilder = (
  fields: Omit<
    ScenarioResult,
    "name" | "description" | "file" | "seed" | "durationMs"
  >,
) => ScenarioResult;

async function runPhases(
  options: ScenarioRunOptions,
  databases: ManagedDatabase[],
  clients: Client[],
  result: ResultBuilder,
): Promise<ScenarioResult> {
  const { manager, scenario, seed } = options;
  const emit = (phase: "setup" | "clean-runs" | "trials", trials?: number) =>
    options.onEvent?.({
      type: "phase",
      scenario: scenario.name,
      phase,
      ...(trials === undefined ? {} : { trials }),
    });
  const create = async (
    source: ManagedDatabase | undefined,
    kind: "template" | "reference" | "trial",
  ) => {
    const database =
      source === undefined
        ? await manager.createDatabase(kind)
        : await manager.cloneDatabase(source, kind);
    databases.push(database);
    return database;
  };
  // Verification reads as the server's superuser: row-level security, and
  // settings the backfill's role may change, cannot affect what it sees.
  const connect = async (database: ManagedDatabase) => {
    const client = await manager.connect(database, "admin");
    clients.push(client);
    // Errors reappear on the next query; this keeps an idle client's
    // error (a terminated session) from crashing the process.
    client.on("error", () => undefined);
    await prepareVerificationSession(client);
    return client;
  };
  const release = async (client: Client) => {
    clients.splice(clients.indexOf(client), 1);
    await client.end();
  };
  const execute = (
    database: ManagedDatabase,
    trial: string,
    extra: Partial<Parameters<typeof executeBackfill>[0]> = {},
  ) =>
    executeBackfill({
      manager,
      database,
      scenario,
      trial,
      maxAttempts: 1,
      environment: options.environment,
      ...(options.onOutput === undefined
        ? {}
        : {
            onOutput: (stream, text) => options.onOutput?.(trial, stream, text),
          }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...extra,
    });

  // 1. The template every trial starts from.
  emit("setup");
  const template = await create(undefined, "template");
  await applySetup({
    manager,
    database: template,
    scenario,
    seed,
    environment: options.environment,
    ...(options.onOutput === undefined
      ? {}
      : {
          onOutput: (stream, text) => options.onOutput?.("setup", stream, text),
        }),
  });
  // Freezing also ends any session a setup command left behind.
  await manager.freezeDatabase(template);
  options.signal?.throwIfAborted();

  // 2. Two clean runs: the expected state, and what varies between runs.
  emit("clean-runs");
  const [reference, baselineDatabase, calibrationDatabase] = [
    await create(template, "reference"),
    await create(template, "trial"),
    await create(template, "trial"),
  ];
  // Values `preserved` invariants compare with, read from an untouched copy
  // of exactly what every trial starts from.
  const original = await connect(reference);
  const preserved = await capturePreserved(
    original,
    scenario.invariants,
    INVARIANT_TIMEOUT_MS,
  );
  // Both runs settle before anything is cleaned up, even if one throws.
  const runs = await Promise.allSettled([
    execute(baselineDatabase, "clean"),
    execute(calibrationDatabase, "calibration"),
  ]);
  const baseline = settledValue(runs[0]);
  const calibration = settledValue(runs[1]);
  options.signal?.throwIfAborted();
  const notes: string[] = [];
  // Once per scenario, from the clean run every other trial is compared
  // with: trials repeat its statements, and the count stays independent of
  // the trial budget.
  const uncounted = uncountedCommitsNote(scenario, baseline.commits);
  if (uncounted !== undefined) {
    notes.push(uncounted);
  }

  if (baseline.outcome !== "completed") {
    const clean = await verifyClean(baseline, baselineDatabase);
    notes.push(
      "No other trials ran because the backfill failed without any fault.",
    );
    return result({ passed: false, trials: [clean], notes });
  }
  const consistentFailure: TrialFailure[] =
    calibration.outcome === "completed"
      ? []
      : [
          {
            check: "execution",
            message: `a second clean run ${describeOutcome(calibration, scenario.backfill.timeoutMs)}, so the backfill does not behave the same way twice`,
          },
        ];

  // The rerun starts from the finished baseline, which must have no
  // connections while it is copied.
  const plannedTrials = selectTrials(options, baseline.commits.length, notes);
  const rerunDatabase = plannedTrials.some((trial) => trial.kind === "rerun")
    ? await create(baselineDatabase, "trial")
    : undefined;

  if (baseline.statistics.connections === 0) {
    throw new BackfillLabError(
      `Scenario "${scenario.name}": the backfill never connected to the database BackfillLab provided. It must connect with DATABASE_URL or the libpq variables (PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE), never with a connection string of its own.`,
      { code: "SCENARIO_NOT_CONNECTED" },
    );
  }

  const expected = await connect(baselineDatabase);
  const calibrationClient = await connect(calibrationDatabase);
  const plan = await planComparison(
    expected,
    calibration.outcome === "completed" ? calibrationClient : undefined,
    scenario.compare,
  );
  await release(calibrationClient);
  for (const name of plan.unmatched) {
    notes.push(
      `compare settings name ${name}, which the clean run does not have.`,
    );
  }
  await manager.dropDatabase(calibrationDatabase);
  databases.splice(databases.indexOf(calibrationDatabase), 1);
  const fingerprints = await fingerprintTables(expected, plan);
  if (baseline.commits.length === 0) {
    const before = await fingerprintTables(original, plan);
    const changed = plan.tables.filter(
      (table) =>
        !sameState(before.get(table.name), fingerprints.get(table.name)),
    );
    if (changed.length > 0) {
      throw new BackfillLabError(
        `Scenario "${scenario.name}": the backfill changed ${changed.map((table) => table.name).join(", ")}, but none of its statements was a write BackfillLab can interrupt. Writes made inside a function called with SELECT are invisible to it: call a procedure with CALL, or send the batch's statements directly.`,
        { code: "SCENARIO_WRITES_NOT_SEEN" },
      );
    }
  }

  const cleanTrial = await verifyClean(baseline, baselineDatabase);
  const clean: TrialResult = {
    ...cleanTrial,
    failures: [...consistentFailure, ...cleanTrial.failures],
    passed: cleanTrial.passed && consistentFailure.length === 0,
  };
  if (consistentFailure.length > 0) {
    notes.push(
      "No other trials ran because two clean runs of the backfill ended differently.",
    );
    return result({ passed: false, comparison: plan, trials: [clean], notes });
  }
  if (!clean.passed) {
    // Every other trial would only repeat the clean run's failures.
    notes.push(
      "No other trials ran because the clean run already fails its checks: fix that first, then interruptions can be judged.",
    );
    return result({ passed: false, comparison: plan, trials: [clean], notes });
  }

  // 3–4. Every trial on its own copy, verified as soon as it finishes.
  emit("trials", plannedTrials.length);
  let finished = 0;
  const trials = await mapWithLimit(
    plannedTrials,
    options.parallelism,
    async (planned) => {
      options.signal?.throwIfAborted();
      const database =
        planned.kind === "rerun" && rerunDatabase !== undefined
          ? rerunDatabase
          : await create(template, "trial");
      const trial = await runTrial(planned, database);
      await manager.dropDatabase(database);
      databases.splice(databases.indexOf(database), 1);
      finished += 1;
      options.onEvent?.({
        type: "trial-finished",
        scenario: scenario.name,
        trial,
        finished,
        total: plannedTrials.length,
      });
      return trial;
    },
  );

  const notReached = trials.filter(
    (trial) => trial.fault !== undefined && !trial.fault.struck,
  );
  if (notReached.length > 0) {
    notes.push(notReachedNote(notReached, baseline.commits.length));
  }

  const all = [clean, ...trials];
  return result({
    passed: all.every((trial) => trial.passed),
    comparison: plan,
    trials: all,
    notes,
  });

  async function verifyClean(
    execution: BackfillExecution,
    database: ManagedDatabase,
  ): Promise<TrialResult> {
    const client = await connect(database);
    try {
      return await verify({
        id: "clean",
        kind: "clean",
        execution,
        client,
        stateSkipped:
          "this is the clean run every other trial is compared with",
      });
    } finally {
      await release(client);
    }
  }

  async function runTrial(
    planned: PlannedTrial,
    database: ManagedDatabase,
  ): Promise<TrialResult> {
    if (
      planned.kind === "concurrent" &&
      scenario.concurrentWrites !== undefined
    ) {
      const workload = await startWorkload({
        settings: scenario.concurrentWrites,
        connect: () => manager.connect(database, "app"),
        random: createRandom(seed, `workload:${scenario.name}`),
      });
      let execution: BackfillExecution;
      let statistics: WorkloadStatistics;
      try {
        execution = await execute(database, planned.id);
      } finally {
        statistics = await workload.stop();
      }
      return verifyTrial(planned, database, execution, statistics);
    }
    const execution = await execute(
      database,
      planned.id,
      planned.kind === "fault"
        ? {
            fault: {
              ...planned.fault,
              trigger: triggerFor(planned.fault, baseline.commits),
            },
            maxAttempts: 1 + scenario.faults.maxRestarts,
          }
        : {},
    );
    return verifyTrial(planned, database, execution, undefined);
  }

  async function verifyTrial(
    planned: PlannedTrial,
    database: ManagedDatabase,
    execution: BackfillExecution,
    workload: WorkloadStatistics | undefined,
  ): Promise<TrialResult> {
    const client = await connect(database);
    try {
      if (planned.kind === "concurrent") {
        return await verify({
          id: planned.id,
          kind: "concurrent",
          execution,
          client,
          stateSkipped:
            "application writes change the data, so it cannot equal the clean run",
          ...(workload === undefined ? {} : { workload }),
        });
      }
      return await verify({
        id: planned.id,
        kind: planned.kind,
        execution,
        client,
        comparison: {
          plan,
          baseline: fingerprints,
          expected,
          // A rerun starts from the clean run's result, not the seed data.
          original: planned.kind === "rerun" ? expected : original,
        },
        ...(planned.kind === "fault" ? { fault: planned.fault } : {}),
      });
    } finally {
      await release(client);
    }
  }

  async function verify(input: {
    readonly id: string;
    readonly kind: TrialResult["kind"];
    readonly execution: BackfillExecution;
    readonly client: Client;
    readonly fault?: TrialFault;
    readonly comparison?: {
      readonly plan: ComparisonPlan;
      readonly baseline: Fingerprints;
      readonly expected: Client;
      readonly original: Client;
    };
    readonly stateSkipped?: string;
    readonly workload?: WorkloadStatistics;
  }): Promise<TrialResult> {
    return verifyExecution({
      ...input,
      scenario,
      preserved,
    });
  }
}

/**
 * The statement a fault trial strikes on, from the clean run's commits:
 * connection loss waits for the statement that made the commit durable;
 * statement-error faults target the transaction's first write statement, so
 * the error hits inside the batch.
 */
function triggerFor(
  fault: TrialFault,
  commits: readonly CommitRecord[],
): string {
  const commit = commits[fault.commit - 1];
  if (commit === undefined) {
    return "";
  }
  return isStatementFaultKind(fault.kind)
    ? commit.firstWrite || commit.trigger
    : commit.trigger;
}

/** Unwraps a settled promise, rethrowing its rejection. */
function settledValue<T>(outcome: PromiseSettledResult<T>): T {
  if (outcome.status === "rejected") {
    throw outcome.reason;
  }
  return outcome.value;
}

function notReachedNote(
  trials: readonly TrialResult[],
  commits: number,
): string {
  const ids = trials.map((trial) => trial.id);
  const list =
    ids.length === 1
      ? ids[0]
      : `${ids.slice(0, -1).join(", ")} and ${ids.at(-1)}`;
  return ids.length === 1
    ? `The fault in ${list} was never reached: that run of the backfill made fewer write commits than the clean run's ${commits}, so it says nothing about that commit.`
    : `The faults in ${list} were never reached: those runs of the backfill made fewer write commits than the clean run's ${commits}, so they say nothing about those commits.`;
}

function selectTrials(
  options: ScenarioRunOptions,
  commits: number,
  notes: string[],
): PlannedTrial[] {
  const { scenario } = options;
  const kinds = scenario.faults.kinds;
  if (commits === 0 && scenario.faults.trials > 0) {
    notes.push(
      "The clean run made no write commits, so there was nothing to interrupt.",
    );
  }
  const planned = planTrials({
    commits,
    trials: options.trialBudget ?? scenario.faults.trials,
    kinds,
    rerun: scenario.rerun,
    concurrentWrites: scenario.concurrentWrites !== undefined,
    seed: options.seed,
    scenario: scenario.name,
    exhaustive: options.exhaustive === true,
  });
  if (options.only === undefined) {
    return planned;
  }

  const selected: PlannedTrial[] = [];
  for (const id of new Set(options.only)) {
    if (id === "clean") {
      continue;
    }
    const existing = planned.find((trial) => trial.id === id);
    if (existing !== undefined) {
      selected.push(existing);
      continue;
    }
    const fault = parseFaultTrialId(id);
    if (fault !== undefined && fault.commit <= commits) {
      selected.push({ id, kind: "fault", fault });
      continue;
    }
    const known = [
      "clean",
      ...(scenario.rerun ? ["rerun"] : []),
      ...(scenario.concurrentWrites === undefined ? [] : ["concurrent"]),
    ];
    throw new BackfillLabError(
      `Scenario "${scenario.name}" has no trial "${id}". Trials are ${known.join(", ")}, or a fault as <kind>@<commit> with a commit from 1 to ${commits}, for example crash@1.`,
      { code: "RUN_UNKNOWN_TRIAL", exitCode: ExitCode.Usage },
    );
  }
  return selected;
}

/** Describes how an execution ended, for failure messages. */
export function describeOutcome(
  execution: BackfillExecution,
  timeoutMs: number,
): string {
  const last = execution.attempts.at(-1);
  switch (execution.outcome) {
    case "completed":
      return "completed";
    case "not-started":
      return `could not be started: ${last?.result.spawnError ?? "unknown error"}`;
    case "timed-out":
      return `timed out after ${formatTimeout(timeoutMs)}${execution.attempts.length > 1 ? ` on attempt ${execution.attempts.length}` : ""}`;
    case "interrupted":
      return "was interrupted";
    case "failed": {
      const status =
        last?.result.exitCode !== null && last?.result.exitCode !== undefined
          ? `exit status ${last.result.exitCode}`
          : `signal ${last?.result.signal ?? "unknown"}`;
      return execution.attempts.length > 1
        ? `still failed after ${execution.attempts.length - 1} ${execution.attempts.length === 2 ? "restart" : "restarts"} (${status})`
        : `failed (${status})`;
    }
  }
}

function formatTimeout(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${ms}ms`;
}

async function verifyExecution(input: {
  readonly id: string;
  readonly kind: TrialResult["kind"];
  readonly execution: BackfillExecution;
  readonly client: Client;
  readonly scenario: Scenario;
  readonly preserved: ReadonlyMap<string, PreservedValue>;
  readonly fault?: TrialFault;
  readonly comparison?: {
    readonly plan: ComparisonPlan;
    readonly baseline: Fingerprints;
    readonly expected: Client;
    readonly original: Client;
  };
  readonly stateSkipped?: string;
  readonly workload?: WorkloadStatistics;
}): Promise<TrialResult> {
  const { execution, scenario } = input;
  const failures: TrialFailure[] = [];

  if (execution.outcome !== "completed") {
    failures.push({
      check: "execution",
      message: `the backfill ${describeOutcome(execution, scenario.backfill.timeoutMs)}`,
    });
  }

  const state =
    input.comparison === undefined
      ? undefined
      : await compareWithBaseline({
          ...input.comparison,
          actual: input.client,
        });
  if (state !== undefined && !state.matches) {
    const differing = state.tables.filter((table) => table.status !== "same");
    failures.push({
      check: "state",
      message: `the final state differs from the clean run in ${differing.length} ${differing.length === 1 ? "table" : "tables"} (${differing.map((table) => table.table).join(", ")})`,
    });
  }

  const invariants = await evaluateInvariants(
    input.client,
    scenario.invariants,
    {
      preserved: input.preserved,
      concurrentWrites: input.kind === "concurrent",
      statementTimeoutMs: INVARIANT_TIMEOUT_MS,
    },
  );
  for (const invariant of invariants) {
    if (invariant.status === "failed" || invariant.status === "error") {
      failures.push({
        check: "invariant",
        message: `invariant "${invariant.name}" ${invariant.status === "failed" ? "failed" : "could not be evaluated"}: ${invariant.message ?? ""}`,
      });
    }
  }

  failures.push(...checkLimits(scenario, execution));
  if (input.workload !== undefined) {
    const first = input.workload.errors[0];
    if (input.workload.statements === 0) {
      failures.push({
        check: "execution",
        message: `the application workload never completed a statement${first === undefined ? "" : ` (${first.code}: ${first.message})`}, so nothing ran concurrently`,
      });
    } else if (input.workload.failedStatements > 0) {
      failures.push({
        check: "execution",
        message: `the application workload had ${plural(input.workload.failedStatements, "failed statement")} while the backfill ran${first === undefined ? "" : ` (first: ${first.code}: ${first.message})`}`,
      });
    }
  }

  const statistics = execution.statistics;
  return {
    id: input.id,
    kind: input.kind,
    ...(input.fault === undefined
      ? {}
      : {
          fault: {
            kind: input.fault.kind,
            commit: input.fault.commit,
            struck: execution.strike !== undefined,
            ...(execution.strike === undefined
              ? {}
              : { atMs: execution.strike.atMs }),
            ...(execution.strike?.trigger === undefined
              ? {}
              : { trigger: execution.strike.trigger }),
          },
        }),
    passed: failures.length === 0,
    failures,
    execution: {
      outcome: execution.outcome,
      attempts: execution.attempts,
      ...summarizeCommits(execution.commits),
      durationMs: execution.durationMs,
    },
    ...(state === undefined ? {} : { state }),
    ...(input.stateSkipped === undefined
      ? {}
      : { stateSkipped: input.stateSkipped }),
    invariants,
    observations: {
      connections: statistics.connections,
      statements: statistics.statements,
      errors: statistics.errors.map((error) => ({ ...error })),
      schemaChanges: statistics.schemaChanges,
      blockingLocks: statistics.blockingLocks,
      protocolErrors: statistics.protocolErrors,
      ...(input.workload === undefined ? {} : { workload: input.workload }),
    },
  };
}

/**
 * Commit and row totals for a trial. An uncounted commit adds the rows
 * PostgreSQL did report for it, a lower bound: the totals are exact only
 * when `uncountedCommits` is 0, and a lower bound otherwise.
 */
export function summarizeCommits(
  commits: readonly CommitRecord[],
): Pick<
  TrialResult["execution"],
  "commits" | "rowsWritten" | "largestCommit" | "uncountedCommits"
> {
  return {
    commits: commits.length,
    rowsWritten: commits.reduce((sum, commit) => sum + commit.rowsWritten, 0),
    largestCommit: Math.max(0, ...commits.map((commit) => commit.rowsWritten)),
    uncountedCommits: commits.filter((commit) => !commit.rowCountKnown).length,
  };
}

const UNCOUNTED_WRITES =
  "statements whose row counts PostgreSQL does not fully report (data-modifying CTEs, TRUNCATE, CLUSTER, CALL, DO or REFRESH MATERIALIZED VIEW)";

/**
 * Says that `maxRowsPerCommit` could not check some of the clean run's
 * commits, or undefined when it checked them all (or is not set). An
 * uncounted commit whose lower bound already breaks the limit was checked:
 * it failed.
 */
export function uncountedCommitsNote(
  scenario: Pick<Scenario, "limits">,
  commits: readonly CommitRecord[],
): string | undefined {
  const limit = scenario.limits.maxRowsPerCommit;
  if (limit === undefined) {
    return undefined;
  }
  const unchecked = commits.filter(
    (commit) => !commit.rowCountKnown && commit.rowsWritten <= limit,
  ).length;
  if (unchecked === 0) {
    return undefined;
  }
  const total = commits.length;
  const [who, them] = unchecked === 1 ? ["it", "it"] : ["they", "them"];
  const reason = `${who} wrote through ${UNCOUNTED_WRITES}, and the rows reported for ${them} stay within the limit.`;
  if (unchecked === total) {
    const which =
      total === 1
        ? "the clean run's only write commit"
        : `any of the clean run's ${total} write commits`;
    return `maxRowsPerCommit could not check ${which}: ${reason}`;
  }
  const checked = total - unchecked;
  return `maxRowsPerCommit could not check ${unchecked} of the clean run's ${total} write commits: ${reason} The other ${checked} ${checked === 1 ? "was" : "were"} checked.`;
}

/**
 * Checks the scenario's limits against one execution's observed commits.
 * `maxRowsPerCommit` compares every commit's rows; for an uncounted commit
 * they are a lower bound, so going over the limit is still a certain
 * failure.
 */
export function checkLimits(
  scenario: Pick<Scenario, "limits">,
  execution: Pick<BackfillExecution, "commits" | "statistics">,
): TrialFailure[] {
  const failures: TrialFailure[] = [];
  const limit = scenario.limits.maxRowsPerCommit;
  if (limit !== undefined) {
    const over = execution.commits.filter(
      (commit) => commit.rowsWritten > limit,
    );
    const largest = over.reduce<(typeof over)[number] | undefined>(
      (worst, commit) =>
        worst === undefined || commit.rowsWritten > worst.rowsWritten
          ? commit
          : worst,
      undefined,
    );
    if (largest !== undefined) {
      const atLeast = largest.rowCountKnown ? "" : "at least ";
      failures.push({
        check: "limit",
        message: `${over.length} ${over.length === 1 ? "commit" : "commits"} wrote more than ${limit} rows (largest: commit ${largest.index} with ${atLeast}${largest.rowsWritten} rows)`,
      });
    }
  }
  const durationLimit = scenario.limits.maxTransactionDurationMs;
  if (durationLimit !== undefined) {
    const over = execution.commits.filter(
      (commit) => commit.durationMs > durationLimit,
    );
    const longest = over.reduce<(typeof over)[number] | undefined>(
      (worst, commit) =>
        worst === undefined || commit.durationMs > worst.durationMs
          ? commit
          : worst,
      undefined,
    );
    if (longest !== undefined) {
      failures.push({
        check: "limit",
        message: `${plural(over.length, "commit")} ran longer than ${formatDuration(durationLimit)} (longest: commit ${longest.index}, ${formatDuration(longest.durationMs)})`,
      });
    }
  }
  const locks = execution.statistics.blockingLocks;
  if (scenario.limits.forbidBlockingLocks && locks.length > 0) {
    failures.push({
      check: "limit",
      message: `took locks that block application reads or writes: ${locks.map((lock) => lock.tag).join(", ")}`,
    });
  }
  return failures;
}
