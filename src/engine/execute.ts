import type { DatabaseManager, ManagedDatabase } from "../database/manager.ts";
import { buildChildEnvironment } from "../runner/environment.ts";
import {
  type CommandResult,
  type RunningCommand,
  startCommand,
} from "../runner/process.ts";
import {
  type CommitRecord,
  type FaultStrike,
  type ProxyFault,
  type ProxyStatistics,
  startFaultProxy,
} from "../runner/proxy.ts";
import type { Scenario } from "../scenario/scenario.ts";

/** How a backfill execution ended, over all its attempts. */
export type ExecutionOutcome =
  /** The last attempt exited with status 0. */
  | "completed"
  /** Every attempt failed and no restarts were left. */
  | "failed"
  /** An attempt ran longer than `backfill.timeoutMs`. */
  | "timed-out"
  /** The command could not be started at all. */
  | "not-started"
  /** The run was interrupted (Ctrl+C). */
  | "interrupted";

export interface AttemptRecord {
  /** 1-based. */
  readonly attempt: number;
  readonly result: CommandResult;
  /** Write commits this attempt made. */
  readonly commits: number;
  /** The fault struck during this attempt. */
  readonly struck: boolean;
}

export interface BackfillExecution {
  readonly outcome: ExecutionOutcome;
  readonly attempts: readonly AttemptRecord[];
  readonly commits: readonly CommitRecord[];
  readonly strike: FaultStrike | undefined;
  readonly statistics: ProxyStatistics;
  readonly durationMs: number;
}

export interface ExecuteOptions {
  readonly manager: DatabaseManager;
  readonly database: ManagedDatabase;
  readonly scenario: Scenario;
  readonly trial: string;
  readonly fault?: ProxyFault;
  /** 1 for clean runs; 1 + `faults.maxRestarts` for fault trials. */
  readonly maxAttempts: number;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  readonly signal?: AbortSignal;
}

/**
 * Runs the backfill command against one database through the fault proxy,
 * restarting it after a failed attempt (as an operator would) until it
 * completes or runs out of restarts.
 */
export async function executeBackfill(
  options: ExecuteOptions,
): Promise<BackfillExecution> {
  const { manager, database, scenario } = options;
  const started = performance.now();
  let running: RunningCommand | undefined;
  const proxy = await startFaultProxy({
    upstream: { host: manager.server.host, port: manager.server.port },
    ...(options.fault === undefined ? {} : { fault: options.fault }),
    onCrash: () => running?.kill(),
  });
  const abort = () => running?.kill();
  const aborted = () => options.signal?.aborted === true;
  options.signal?.addEventListener("abort", abort);

  const attempts: AttemptRecord[] = [];
  let outcome: ExecutionOutcome = "failed";
  try {
    for (let attempt = 1; attempt <= options.maxAttempts; attempt += 1) {
      if (aborted()) {
        outcome = "interrupted";
        break;
      }
      proxy.beginAttempt(attempt);
      const commitsBefore = proxy.commits.length;
      const struckBefore = proxy.strike !== undefined;
      running = startCommand(
        {
          command: scenario.backfill.command,
          cwd: scenario.backfill.cwd,
          env: buildChildEnvironment({
            parent: options.environment,
            inherit: scenario.backfill.inheritEnv,
            variables: scenario.backfill.env,
            connection: {
              host: "127.0.0.1",
              port: proxy.port,
              user: manager.appRole.name,
              password: manager.appRole.password,
              database: database.name,
            },
            trial: options.trial,
            attempt,
          }),
          timeoutMs: scenario.backfill.timeoutMs,
        },
        options.onOutput === undefined ? {} : { onOutput: options.onOutput },
      );
      const result = await running.result;
      running = undefined;
      // Every connection of this attempt must be gone (its transaction
      // committed or rolled back, its locks released) before the next
      // attempt starts or the state is verified.
      proxy.severAll();
      await manager.waitForBackendsToExit(
        proxy.backendPids(),
        undefined,
        options.database,
      );

      attempts.push({
        attempt,
        result,
        commits: proxy.commits.length - commitsBefore,
        struck: !struckBefore && proxy.strike !== undefined,
      });

      if (aborted()) {
        outcome = "interrupted";
        break;
      }
      if (result.spawnError !== undefined) {
        outcome = "not-started";
        break;
      }
      if (result.timedOut) {
        outcome = "timed-out";
        break;
      }
      if (result.exitCode === 0) {
        outcome = "completed";
        break;
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", abort);
    await proxy.close();
  }

  const statistics = proxy.statistics();
  if (statistics.internalError !== undefined) {
    throw statistics.internalError;
  }
  return {
    outcome,
    attempts,
    commits: proxy.commits,
    strike: proxy.strike,
    statistics,
    durationMs: Math.round(performance.now() - started),
  };
}
