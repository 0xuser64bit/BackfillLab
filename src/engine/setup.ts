import type { Client } from "pg";
import type { DatabaseManager, ManagedDatabase } from "../database/manager.ts";
import { buildChildEnvironment } from "../runner/environment.ts";
import { describeCommandResult, startCommand } from "../runner/process.ts";
import type { PreparedStep, Scenario } from "../scenario/scenario.ts";
import { BackfillLabError } from "../shared/errors.ts";

/** Longest a single setup command (for example a migration tool) may run. */
const SETUP_COMMAND_TIMEOUT_MS = 10 * 60_000;

export interface SetupOptions {
  readonly manager: DatabaseManager;
  readonly database: ManagedDatabase;
  readonly scenario: Scenario;
  readonly seed: number;
  /** The environment BackfillLab runs with, for the allow-listed variables. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly onOutput?: (stream: "stdout" | "stderr", text: string) => void;
}

/**
 * Creates the schema and seed data in a fresh database, as the application
 * role. Every SQL step runs in one session that is seeded once with
 * `setseed()`, so `random()` continues one reproducible sequence across
 * steps; parallel query is off in it, so seeded values always land on the
 * same rows.
 */
export async function applySetup(options: SetupOptions): Promise<void> {
  const { scenario } = options;
  const client = await options.manager.connect(options.database, "app");
  // A broken session surfaces as a failed step; this only keeps an idle
  // session's error from crashing the process.
  client.on("error", () => undefined);
  try {
    await client.query("SET max_parallel_workers_per_gather = 0");
    await client.query("SELECT setseed($1)", [postgresSeed(options.seed)]);
    for (const step of scenario.schema) {
      await applyStep(options, client, step, "schema");
    }
    for (const step of scenario.seed) {
      await applyStep(options, client, step, "seed");
    }
  } finally {
    await client.end();
  }
}

/** PostgreSQL's `setseed` takes a value in [-1, 1]. */
export function postgresSeed(seed: number): number {
  return seed / 2 ** 32;
}

async function applyStep(
  options: SetupOptions,
  client: Client,
  step: PreparedStep,
  phase: "schema" | "seed",
): Promise<void> {
  if (step.kind === "sql") {
    try {
      await client.query(step.sql);
    } catch (error) {
      throw new BackfillLabError(
        `Scenario "${options.scenario.name}": ${phase} step ${step.source} failed: ${describeSqlError(error, step.sql)}`,
        { code: "SCENARIO_SETUP_FAILED", cause: error },
      );
    }
    return;
  }

  const { manager, database, scenario } = options;
  const environment = {
    ...buildChildEnvironment({
      parent: options.environment,
      inherit: scenario.backfill.inheritEnv,
      variables: step.env,
      connection: {
        host: manager.server.host,
        port: manager.server.port,
        user: manager.appRole.name,
        password: manager.appRole.password,
        database: database.name,
      },
      trial: "setup",
      attempt: 1,
    }),
    BACKFILLLAB_SEED: String(options.seed),
  };
  const running = startCommand(
    {
      command: step.command,
      cwd: scenario.directory,
      env: environment,
      timeoutMs: SETUP_COMMAND_TIMEOUT_MS,
    },
    options.onOutput === undefined ? {} : { onOutput: options.onOutput },
  );
  const result = await running.result;
  if (result.exitCode !== 0) {
    const output = (result.stderr || result.stdout).trim().split("\n");
    const tail = output.slice(-15).join("\n");
    throw new BackfillLabError(
      `Scenario "${scenario.name}": ${phase} step ${step.source} failed (${describeCommandResult(result)})${tail === "" ? "" : `:\n${tail}`}`,
      { code: "SCENARIO_SETUP_FAILED" },
    );
  }
}

/** A PostgreSQL error with the line it points at, when it points at one. */
export function describeSqlError(error: unknown, sql: string): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  const { code, position } = error as { code?: unknown; position?: unknown };
  let text = error.message;
  if (typeof code === "string") {
    text += ` (SQLSTATE ${code})`;
  }
  const offset = typeof position === "string" ? Number(position) : Number.NaN;
  if (Number.isInteger(offset) && offset > 0) {
    const line = sql.slice(0, offset - 1).split("\n").length;
    const source = sql.split("\n")[line - 1]?.trim() ?? "";
    text += ` at line ${line}: ${source}`;
  }
  return text;
}
