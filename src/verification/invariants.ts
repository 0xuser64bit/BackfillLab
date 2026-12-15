import type { Client, CustomTypesConfig, QueryConfig, QueryResult } from "pg";
import type { Invariant, InvariantKind } from "../scenario/scenario.ts";

export type InvariantStatus = "passed" | "failed" | "error" | "skipped";

export interface InvariantResult {
  readonly name: string;
  readonly kind: InvariantKind;
  readonly status: InvariantStatus;
  /** Why it failed, errored or was skipped. */
  readonly message?: string;
  /** For failed `violations` checks: how many rows violate it. */
  readonly violations?: number;
  /** For failed `violations` checks: the first offending rows, as text. */
  readonly samples?: readonly Readonly<Record<string, string | null>>[];
  /** For `preserved` checks that changed: the result before and after. */
  readonly before?: string;
  readonly after?: string;
}

/** A `preserved` query's result before the backfill ran, or why it failed. */
export type PreservedValue =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly error: string };

export interface EvaluationOptions {
  /** `preserved` results captured before the backfill, by invariant name. */
  readonly preserved: ReadonlyMap<string, PreservedValue>;
  /** The trial ran with concurrent application writes. */
  readonly concurrentWrites: boolean;
  /** Longest a single invariant query may run. */
  readonly statementTimeoutMs: number;
}

const SAMPLE_ROWS = 5;
const MAX_VALUE_LENGTH = 2000;
const BOOLEAN_OID = 16;
const COUNT_COLUMN = "backfilllab_violation_count";

/** Every value as PostgreSQL's own text, so reports show exactly what is stored. */
const RAW_TYPES = {
  getTypeParser: () => (value: string) => value,
} as unknown as CustomTypesConfig;

/**
 * Runs `preserved` queries on the database as it was before the backfill,
 * so trials can check the same queries return the same results afterwards.
 */
export async function capturePreserved(
  client: Client,
  invariants: readonly Invariant[],
  statementTimeoutMs: number,
): Promise<Map<string, PreservedValue>> {
  const values = new Map<string, PreservedValue>();
  for (const invariant of invariants) {
    if (invariant.kind !== "preserved") {
      continue;
    }
    try {
      const result = await readOnly(client, statementTimeoutMs, {
        text: statement(invariant.sql),
        rowMode: "array",
      });
      values.set(invariant.name, { ok: true, value: serialize(result) });
    } catch (error) {
      values.set(invariant.name, { ok: false, error: describeError(error) });
    }
  }
  return values;
}

/** Evaluates every invariant against a trial's final state. */
export async function evaluateInvariants(
  client: Client,
  invariants: readonly Invariant[],
  options: EvaluationOptions,
): Promise<InvariantResult[]> {
  const results: InvariantResult[] = [];
  for (const invariant of invariants) {
    results.push(await evaluate(client, invariant, options));
  }
  return results;
}

async function evaluate(
  client: Client,
  invariant: Invariant,
  options: EvaluationOptions,
): Promise<InvariantResult> {
  const base = { name: invariant.name, kind: invariant.kind } as const;
  if (options.concurrentWrites && invariant.kind === "preserved") {
    return {
      ...base,
      status: "skipped",
      message: "application writes change the data during this trial",
    };
  }
  if (options.concurrentWrites && invariant.skipUnderConcurrentWrites) {
    return {
      ...base,
      status: "skipped",
      message: "skipUnderConcurrentWrites is set",
    };
  }
  try {
    switch (invariant.kind) {
      case "violations":
        return await checkViolations(client, invariant, options, base);
      case "assert":
        return await checkAssertion(client, invariant, options, base);
      case "preserved":
        return await checkPreserved(client, invariant, options, base);
    }
  } catch (error) {
    return { ...base, status: "error", message: describeError(error) };
  }
}

type Base = { readonly name: string; readonly kind: InvariantKind };

async function checkViolations(
  client: Client,
  invariant: Invariant,
  options: EvaluationOptions,
  base: Base,
): Promise<InvariantResult> {
  // The window count is computed before LIMIT, so one query returns both
  // the total and the first rows, however many rows violate the invariant.
  const result = await readOnly(client, options.statementTimeoutMs, {
    text: `SELECT count(*) OVER () AS ${COUNT_COLUMN}, violation.*
             FROM (
${statement(invariant.sql)}
) AS violation
            LIMIT ${SAMPLE_ROWS}`,
  });
  const first = result.rows[0] as Record<string, string | null> | undefined;
  if (first === undefined) {
    return { ...base, status: "passed" };
  }
  const violations = Number(first[COUNT_COLUMN]);
  const columns = result.fields
    .map((field) => field.name)
    .filter((name) => name !== COUNT_COLUMN);
  const samples = (result.rows as Record<string, string | null>[]).map((row) =>
    Object.fromEntries(
      columns.map((column) => [column, truncate(row[column] ?? null)]),
    ),
  );
  return {
    ...base,
    status: "failed",
    message: `${violations} ${violations === 1 ? "row violates" : "rows violate"} it`,
    violations,
    samples,
  };
}

async function checkAssertion(
  client: Client,
  invariant: Invariant,
  options: EvaluationOptions,
  base: Base,
): Promise<InvariantResult> {
  const result = await readOnly(client, options.statementTimeoutMs, {
    text: statement(invariant.sql),
    rowMode: "array",
  });
  const row = result.rows[0] as (string | null)[] | undefined;
  if (
    result.rows.length !== 1 ||
    result.fields.length !== 1 ||
    result.fields[0]?.dataTypeID !== BOOLEAN_OID
  ) {
    return {
      ...base,
      status: "error",
      message: `must return one row with one boolean column, got ${result.rows.length} ${result.rows.length === 1 ? "row" : "rows"} with ${result.fields.length} ${result.fields.length === 1 ? "column" : "columns"}`,
    };
  }
  const value = row?.[0] ?? null;
  if (value === "t") {
    return { ...base, status: "passed" };
  }
  return {
    ...base,
    status: "failed",
    message: value === null ? "returned NULL" : "returned false",
  };
}

async function checkPreserved(
  client: Client,
  invariant: Invariant,
  options: EvaluationOptions,
  base: Base,
): Promise<InvariantResult> {
  const before = options.preserved.get(invariant.name);
  if (before === undefined) {
    return {
      ...base,
      status: "error",
      message: "no value was captured before the backfill",
    };
  }
  if (!before.ok) {
    return {
      ...base,
      status: "error",
      message: `failed before the backfill: ${before.error}`,
    };
  }
  const result = await readOnly(client, options.statementTimeoutMs, {
    text: statement(invariant.sql),
    rowMode: "array",
  });
  const after = serialize(result);
  if (after === before.value) {
    return { ...base, status: "passed" };
  }
  return {
    ...base,
    status: "failed",
    message: "the result changed",
    before: truncate(before.value) ?? "",
    after: truncate(after) ?? "",
  };
}

/**
 * Runs one query in a read-only transaction with a statement timeout, so an
 * invariant cannot change the state it checks or hang the run. The extended
 * protocol refuses multiple statements, so nothing can run after a lone
 * COMMIT either. Row-level security is off: a query it would filter fails
 * instead of silently seeing fewer rows. Values come back as PostgreSQL's
 * own text. The client must not be inside a transaction already.
 */
async function readOnly(
  client: Client,
  timeoutMs: number,
  query: { readonly text: string; readonly rowMode?: "array" },
): Promise<QueryResult> {
  await client.query("BEGIN READ ONLY");
  let result: QueryResult;
  try {
    await client.query(
      `SET LOCAL statement_timeout = ${Math.max(1, Math.round(timeoutMs))}; SET LOCAL row_security = off`,
    );
    // `queryMode` is supported by pg but missing from its type definitions.
    const config: QueryConfig & {
      readonly rowMode?: "array";
      readonly queryMode: "extended";
    } = { ...query, types: RAW_TYPES, queryMode: "extended" };
    result = await client.query(config);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  await client.query("ROLLBACK");
  return result;
}

/**
 * Accepts a trailing semicolon (and a comment after it), which is natural to
 * write but invalid in a subquery.
 */
function statement(sql: string): string {
  return sql.trim().replace(/;\s*(--[^\n]*)?$/, "");
}

/**
 * Stable text for a result: column names and rows. Rows are compared as a
 * multiset, because an UPDATE moves rows and changes the order a query
 * without ORDER BY returns them in.
 */
function serialize(result: QueryResult): string {
  return JSON.stringify({
    columns: result.fields.map((field) => field.name),
    rows: (result.rows as unknown[])
      .map((row) => JSON.stringify(row))
      .sort()
      .map((row) => JSON.parse(row) as unknown),
  });
}

function truncate(value: string | null): string | null {
  if (value === null || value.length <= MAX_VALUE_LENGTH) {
    return value;
  }
  return `${value.slice(0, MAX_VALUE_LENGTH)}… (${value.length} characters)`;
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string"
      ? `${error.message} (SQLSTATE ${code})`
      : error.message;
  }
  return String(error);
}
