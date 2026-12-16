import { setTimeout as sleep } from "node:timers/promises";
import type { Client } from "pg";
import type { WorkloadSettings } from "../scenario/scenario.ts";
import type { Random } from "../shared/random.ts";

export interface WorkloadStatistics {
  /** Statements that completed successfully. */
  readonly statements: number;
  /** Statements that failed, including errors beyond the distinct list cap. */
  readonly failedStatements: number;
  /** Failed statements by SQLSTATE and message, at most 20 distinct entries. */
  readonly errors: readonly {
    readonly code: string;
    readonly message: string;
    readonly count: number;
  }[];
}

export interface Workload {
  /** Stops every worker after its current statement. */
  stop(): Promise<WorkloadStatistics>;
}

const MAX_DISTINCT_ERRORS = 20;

/**
 * Keeps one slow workload statement from stalling the trial: a statement
 * blocked by the backfill's locks fails with SQLSTATE 55P03 (recorded as an
 * error) instead of waiting indefinitely.
 */
const WORKLOAD_SESSION_SQL =
  "SET statement_timeout = '30s'; SET lock_timeout = '10s'";

/**
 * Simulates application traffic: each worker runs weighted-random statements
 * on its own connection, straight to the database (not through the fault
 * proxy, so its commits are not counted as the backfill's).
 *
 * Every worker gets its own derived statement sequence and a seeded
 * `random()` session, all fixed before it connects: the same seed runs the
 * same statements on the same rows in every worker, and only the timing
 * between workers and the backfill varies.
 */
export async function startWorkload(options: {
  readonly settings: WorkloadSettings;
  readonly connect: () => Promise<Client>;
  readonly random: Random;
}): Promise<Workload> {
  const { settings, random } = options;
  const totalWeight = settings.statements.reduce(
    (sum, statement) => sum + statement.weight,
    0,
  );
  const pick = (picks: Random): string => {
    let roll = picks.next() * totalWeight;
    for (const statement of settings.statements) {
      roll -= statement.weight;
      if (roll < 0) {
        return statement.sql;
      }
    }
    return settings.statements.at(-1)?.sql ?? "SELECT 1";
  };

  let statements = 0;
  let failedStatements = 0;
  const errors = new Map<
    string,
    { code: string; message: string; count: number }
  >();
  const record = (error: unknown): void => {
    const code = (error as { code?: unknown }).code?.toString() ?? "connection";
    const message = error instanceof Error ? error.message : String(error);
    const key = `${code}\u0000${message}`;
    const existing = errors.get(key);
    if (existing !== undefined) {
      existing.count += 1;
    } else if (errors.size < MAX_DISTINCT_ERRORS) {
      errors.set(key, { code, message, count: 1 });
    }
  };

  // Errors on an idle connection reappear on its next query, where they
  // are recorded: the listener only keeps them from crashing the process.
  const ignore = (): void => undefined;
  // Drawn before connecting, so the order connections open in cannot
  // change which worker gets which seed. setseed() takes -1 to 1.
  const sessionSeeds = Array.from(
    { length: settings.workers },
    () => random.next() * 2 - 1,
  );
  const connections = await Promise.allSettled(
    sessionSeeds.map(async (sessionSeed) => {
      const client = await options.connect();
      client.on("error", ignore);
      try {
        await client.query(WORKLOAD_SESSION_SQL);
        await client.query("SELECT setseed($1)", [sessionSeed]);
      } catch (error) {
        await client.end().catch(ignore);
        throw error;
      }
      return client;
    }),
  );
  const clients = connections.flatMap((connection) =>
    connection.status === "fulfilled" ? [connection.value] : [],
  );
  const failed = connections.find(
    (connection) => connection.status === "rejected",
  );
  if (failed !== undefined) {
    await Promise.all(clients.map((client) => client.end().catch(ignore)));
    throw failed.reason;
  }

  // Fork the statement sequences before any worker starts, so the order in
  // which connections or queries finish cannot change who runs what.
  const pickers = clients.map((_, index) => random.fork(`worker:${index}`));
  const stopping = new AbortController();
  const workers = clients.map(async (client, index) => {
    const picks = pickers[index];
    if (picks === undefined) {
      await client.end().catch(ignore);
      return;
    }
    try {
      while (!stopping.signal.aborted) {
        try {
          await client.query(pick(picks));
          statements += 1;
        } catch (error) {
          failedStatements += 1;
          record(error);
          // Without a SQLSTATE the connection itself is broken.
          if ((error as { code?: unknown }).code === undefined) {
            return;
          }
        }
        if (settings.pauseMs > 0) {
          await sleep(settings.pauseMs, undefined, {
            signal: stopping.signal,
          }).catch(ignore);
        }
      }
    } finally {
      await client.end().catch(ignore);
    }
  });

  return {
    async stop() {
      stopping.abort();
      await Promise.all(workers);
      return {
        statements,
        failedStatements,
        errors: [...errors.values()],
      };
    },
  };
}
