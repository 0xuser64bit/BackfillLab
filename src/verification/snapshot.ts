import { type Client, escapeIdentifier } from "pg";
import { qualifyTableName } from "../scenario/scenario.ts";

/** A user table, with columns in ordinal order. */
export interface TableShape {
  /** Qualified as `schema.table`. */
  readonly name: string;
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly string[];
  /** Column types as `format_type` writes them, in column order. */
  readonly types: readonly string[];
  /** Primary key columns in key order; empty when the table has none. */
  readonly primaryKey: readonly string[];
  /** Partitioned tables are read with their partitions; others without children. */
  readonly partitioned: boolean;
}

/** A table as it is compared. */
export interface ComparedTable extends TableShape {
  /** Columns compared by value. */
  readonly comparedColumns: readonly string[];
  /**
   * Columns whose values differ between clean runs but whose NULL-ness does
   * not (for example `migrated_at = now()`): compared as NULL or not NULL.
   */
  readonly nullnessColumns: readonly string[];
}

export type ExclusionReason = "configured" | "nondeterministic";

/** A table or column left out of comparisons (fully or partly), and why. */
export interface Exclusion {
  readonly table: string;
  /** Undefined when the whole table is excluded. */
  readonly column?: string;
  readonly reason: ExclusionReason;
  readonly detail?: string;
}

export interface ComparisonPlan {
  readonly tables: readonly ComparedTable[];
  readonly exclusions: readonly Exclusion[];
  /** Tables never compared, wherever they appear. */
  readonly ignoredTables: readonly string[];
  /** Configured tables and columns that match nothing in the clean run. */
  readonly unmatched: readonly string[];
}

/** What a compared table looks like in one database. */
export type TableState =
  | { readonly kind: "present"; readonly rows: number; readonly digest: string }
  | { readonly kind: "missing" }
  /** The table exists but cannot be read as planned (for example, a column is gone). */
  | { readonly kind: "unreadable"; readonly reason: string };

export type Fingerprints = ReadonlyMap<string, TableState>;

export interface ComparisonSettings {
  /** Qualified table names. */
  readonly ignoreTables: readonly string[];
  /** Column names by qualified table name. */
  readonly ignoreColumns: Readonly<Record<string, readonly string[]>>;
}

/**
 * Session settings that change how values are written as text, or which
 * rows a query sees. Every connection that fingerprints, diffs or checks
 * data pins them, so a backfill that changes database or role defaults
 * (which the owning role may do) cannot make different data compare equal,
 * and row-level security can never silently hide rows: a query it would
 * filter fails instead.
 */
export const VERIFICATION_SESSION_SQL = [
  "SET TIME ZONE 'UTC'",
  "SET DateStyle = 'ISO, MDY'",
  "SET IntervalStyle = 'postgres'",
  "SET extra_float_digits = 1",
  "SET bytea_output = 'hex'",
  "SET row_security = off",
  "SET lock_timeout = '60s'",
  // Database or role settings the backfill may have changed must not end
  // or time out verification sessions.
  "SET statement_timeout = 0",
  "SET idle_session_timeout = 0",
  "SET idle_in_transaction_session_timeout = 0",
].join("; ");

/** Pins the settings in {@link VERIFICATION_SESSION_SQL} on a connection. */
export async function prepareVerificationSession(
  client: Client,
): Promise<void> {
  await client.query(VERIFICATION_SESSION_SQL);
}

/** True when two table states are identical. */
export function sameState(
  a: TableState | undefined,
  b: TableState | undefined,
): boolean {
  if (a?.kind === "present" && b?.kind === "present") {
    return a.rows === b.rows && a.digest === b.digest;
  }
  return a?.kind === b?.kind && a?.kind === "missing";
}

/** Lists ordinary and partitioned tables outside system schemas. */
export async function listTables(client: Client): Promise<TableShape[]> {
  const { rows } = await client.query<{
    schema: string;
    table: string;
    columns: string[];
    types: string[];
    primary_key: string[];
    partitioned: boolean;
  }>(
    `SELECT n.nspname AS schema,
            c.relname AS table,
            array(SELECT a.attname::text FROM pg_attribute a
                   WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   ORDER BY a.attnum) AS columns,
            array(SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a
                   WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
                   ORDER BY a.attnum) AS types,
            array(SELECT a.attname::text
                    FROM pg_index i
                    CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, position)
                    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
                   WHERE i.indrelid = c.oid AND i.indisprimary
                     AND k.position <= i.indnkeyatts
                   ORDER BY k.position) AS primary_key,
            c.relkind = 'p' AS partitioned
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p')
        AND NOT c.relispartition
        AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        AND n.nspname NOT LIKE 'pg\\_toast%'
        AND n.nspname NOT LIKE 'pg\\_temp%'
      ORDER BY 1, 2`,
  );
  return rows.map((row) => ({
    name: `${row.schema}.${row.table}`,
    schema: row.schema,
    table: row.table,
    columns: row.columns,
    types: row.types,
    primaryKey: row.primary_key,
    partitioned: row.partitioned,
  }));
}

/**
 * Decides what to compare: every table of the clean run, minus configured
 * exclusions and minus what differs between two clean runs (values that
 * depend on time, randomness or ordering, not on the backfill's logic).
 */
export async function planComparison(
  baseline: Client,
  calibration: Client | undefined,
  settings: ComparisonSettings,
): Promise<ComparisonPlan> {
  const ignoredTables = [
    ...new Set(settings.ignoreTables.map(qualifyTableName)),
  ];
  const baselineTables = await listTables(baseline);
  const calibrationTables =
    calibration === undefined ? undefined : await listTables(calibration);
  const exclusions: Exclusion[] = [];
  const tables: ComparedTable[] = [];

  const known = new Set(
    [...baselineTables, ...(calibrationTables ?? [])].map(
      (shape) => shape.name,
    ),
  );
  const unmatched = ignoredTables.filter((name) => !known.has(name));
  for (const [name, columns] of Object.entries(settings.ignoreColumns)) {
    const shape = baselineTables.find((candidate) => candidate.name === name);
    for (const column of columns) {
      if (shape === undefined || !shape.columns.includes(column)) {
        unmatched.push(`${name}.${column}`);
      }
    }
  }

  for (const shape of baselineTables) {
    if (ignoredTables.includes(shape.name)) {
      exclusions.push({ table: shape.name, reason: "configured" });
      continue;
    }
    const ignoredColumns = new Set(settings.ignoreColumns[shape.name] ?? []);
    for (const column of shape.columns.filter((name) =>
      ignoredColumns.has(name),
    )) {
      exclusions.push({ table: shape.name, column, reason: "configured" });
    }
    const candidates = shape.columns.filter(
      (name) => !ignoredColumns.has(name),
    );
    // Ignoring a key column (for example an id a retried INSERT draws anew
    // from a sequence) means rows cannot be matched by key: the table is
    // then compared as a multiset of its remaining columns.
    const keyless = shape.primaryKey.some((column) =>
      ignoredColumns.has(column),
    );
    const compared = keyless ? { ...shape, primaryKey: [] } : shape;
    if (calibration === undefined || calibrationTables === undefined) {
      tables.push({
        ...compared,
        comparedColumns: candidates,
        nullnessColumns: [],
      });
      continue;
    }

    const other = calibrationTables.find(
      (candidate) => candidate.name === shape.name,
    );
    const calibrated = await calibrateTable(
      baseline,
      calibration,
      compared,
      other === undefined || !keyless ? other : { ...other, primaryKey: [] },
      candidates,
    );
    if (typeof calibrated === "string") {
      exclusions.push({
        table: shape.name,
        reason: "nondeterministic",
        detail: calibrated,
      });
      continue;
    }
    exclusions.push(...calibrated.exclusions);
    tables.push(calibrated.table);
  }

  for (const shape of calibrationTables ?? []) {
    if (
      !ignoredTables.includes(shape.name) &&
      !baselineTables.some((candidate) => candidate.name === shape.name)
    ) {
      exclusions.push({
        table: shape.name,
        reason: "nondeterministic",
        detail: "the table exists in only one clean run",
      });
    }
  }
  exclusions.sort((a, b) =>
    a.table < b.table ? -1 : a.table > b.table ? 1 : 0,
  );
  return { tables, exclusions, ignoredTables, unmatched };
}

/**
 * Compares a table between two clean runs. Returns why the whole table
 * cannot be compared, or the table as it will be compared and the columns
 * that were left out.
 */
async function calibrateTable(
  baseline: Client,
  calibration: Client,
  shape: TableShape,
  other: TableShape | undefined,
  candidates: readonly string[],
): Promise<
  string | { table: ComparedTable; exclusions: readonly Exclusion[] }
> {
  if (other === undefined) {
    return "the table exists in only one clean run";
  }
  if (signature(other) !== signature(shape)) {
    return "its columns differ between two clean runs";
  }
  const [a, b] = await Promise.all([
    columnDigests(baseline, shape, candidates),
    columnDigests(calibration, shape, candidates),
  ]);
  if (a.rows !== b.rows) {
    return `row count differs between two clean runs (${a.rows} vs ${b.rows})`;
  }
  const drifting = candidates.filter(
    (column) => a.values.get(column) !== b.values.get(column),
  );
  const keys = drifting.filter((column) => shape.primaryKey.includes(column));
  if (keys.length > 0) {
    return `primary key values differ between two clean runs (${keys.join(", ")})`;
  }
  const nullnessDrifts = (column: string) =>
    a.nullness.get(column) !== b.nullness.get(column);

  const table: ComparedTable = {
    ...shape,
    comparedColumns: candidates.filter((column) => !drifting.includes(column)),
    nullnessColumns: drifting.filter((column) => !nullnessDrifts(column)),
  };
  // Columns can each hold the same values while rows pair them up
  // differently (possible without a primary key): compare whole rows too.
  const [first, second] = await Promise.all([
    fingerprint(baseline, table),
    fingerprint(calibration, table),
  ]);
  if (!sameState(first, second)) {
    return "rows differ between two clean runs";
  }
  return {
    table,
    exclusions: drifting.map((column) => ({
      table: shape.name,
      column,
      reason: "nondeterministic",
      ...(nullnessDrifts(column)
        ? {}
        : { detail: "compared only as NULL or not NULL" }),
    })),
  };
}

function signature(shape: TableShape): string {
  return JSON.stringify([shape.columns, shape.types, shape.primaryKey]);
}

/**
 * Digests of each column's values and NULL-ness. With a primary key, each
 * value is digested with its row's key, so a value moving to another row
 * counts as a difference; without one, a column is digested as a multiset.
 */
async function columnDigests(
  client: Client,
  shape: TableShape,
  columns: readonly string[],
): Promise<{
  rows: number;
  values: Map<string, string>;
  nullness: Map<string, string>;
}> {
  const key = shape.primaryKey.length > 0 ? `${keyText(shape)} || ':' || ` : "";
  const selections = columns.flatMap((column, index) => {
    const name = escapeIdentifier(column);
    return [
      `${sumDigest(`md5(${key}coalesce(md5(${name}::text), 'null'))`)} AS v${index}`,
      `${sumDigest(`md5(${key}(${name} IS NULL)::text)`)} AS n${index}`,
    ];
  });
  const { rows } = await client.query<
    { row_count: string } & Record<string, string>
  >(
    `SELECT count(*)::text AS row_count${selections.length > 0 ? `, ${selections.join(", ")}` : ""}
       FROM ${source(shape)}`,
  );
  const row = rows[0];
  const values = new Map<string, string>();
  const nullness = new Map<string, string>();
  columns.forEach((column, index) => {
    values.set(column, row?.[`v${index}`] ?? "");
    nullness.set(column, row?.[`n${index}`] ?? "");
  });
  return { rows: Number(row?.row_count ?? 0), values, nullness };
}

/** Fingerprints every compared table: row count plus a multiset digest of its rows. */
export async function fingerprintTables(
  client: Client,
  plan: ComparisonPlan,
): Promise<Map<string, TableState>> {
  const fingerprints = new Map<string, TableState>();
  for (const table of plan.tables) {
    fingerprints.set(table.name, await fingerprint(client, table));
  }
  return fingerprints;
}

/** SQLSTATEs that mean "this database's table does not match the plan". */
const UNREADABLE = new Set([
  "42703", // undefined_column
  "42P01", // undefined_table
  "42501", // insufficient_privilege, including row-level security
  "42804", // datatype_mismatch
  "42883", // undefined_function
]);

/** The message of an error that means a table cannot be read as planned. */
export function unreadableReason(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" &&
    UNREADABLE.has(code) &&
    error instanceof Error
    ? error.message
    : undefined;
}

async function fingerprint(
  client: Client,
  table: ComparedTable,
): Promise<TableState> {
  if (!(await tableExists(client, table))) {
    return { kind: "missing" };
  }
  try {
    const { rows } = await client.query<{ rows: string; digest: string }>(
      `SELECT count(*)::text AS rows, ${sumDigest(rowDigest(table))} AS digest
         FROM ${source(table)}`,
    );
    return {
      kind: "present",
      rows: Number(rows[0]?.rows ?? 0),
      digest: rows[0]?.digest ?? "",
    };
  } catch (error) {
    const reason = unreadableReason(error);
    if (reason === undefined) {
      throw error;
    }
    return { kind: "unreadable", reason };
  }
}

/** One differing row, with the compared columns that differ. */
export interface RowSample {
  readonly kind: "missing" | "extra" | "changed";
  /** Primary key as `id=42`, or a row digest prefix for keyless tables. */
  readonly key: string;
  /**
   * For changed rows: `not-applied` when the row still holds its original
   * value where the clean run changed it, `diverged` otherwise.
   */
  readonly cause?: "not-applied" | "diverged";
  readonly columns: readonly {
    readonly column: string;
    readonly expected: string | null;
    readonly actual: string | null;
    readonly original?: string | null;
  }[];
}

export interface TableDifference {
  readonly table: string;
  readonly expectedRows: number;
  readonly actualRows: number;
  /** Rows of the clean run that are absent. */
  readonly missing: number;
  /** Rows absent from the clean run. */
  readonly extra: number;
  /** Rows present in both with different values. */
  readonly changed: number;
  /** Changed rows that still hold their original value. */
  readonly notApplied: number;
  /** Compared columns the trial's table does not have (they read as NULL). */
  readonly missingColumns: readonly string[];
  readonly samples: readonly RowSample[];
}

/**
 * Compares one table between the clean run (`expected`) and a trial
 * (`actual`), row by row. `original` is the seeded state before any
 * backfill ran, used to tell "change not applied" from "changed differently".
 */
export async function diffTable(
  expected: Client,
  actual: Client,
  original: Client,
  table: ComparedTable,
  sampleSize = 5,
): Promise<TableDifference> {
  // Columns a database lacks read as NULL: the original has no value yet for
  // a column the backfill adds, and a trial may lack one it failed to add.
  const [expectedColumns, actualColumns, originalColumns] = await Promise.all([
    columnsOf(expected, table),
    columnsOf(actual, table),
    columnsOf(original, table),
  ]);
  const [expectedRows, actualRows, originalRows] = await Promise.all([
    rowDigests(expected, table, expectedColumns),
    rowDigests(actual, table, actualColumns),
    rowDigests(original, table, originalColumns),
  ]);

  // Only counts and the first few keys of each kind are kept, so a table
  // with millions of differences costs no more memory than its digests.
  const missing = new Bucket(sampleSize);
  const extra = new Bucket(sampleSize);
  const changed = new Bucket(sampleSize);
  let notApplied = 0;
  const causes = new Map<string, "not-applied" | "diverged">();
  for (const [key, digest] of expectedRows) {
    const other = actualRows.get(key);
    if (other === undefined) {
      missing.add(key, digest.count);
    } else if (other.digest !== digest.digest) {
      const cause =
        originalRows.get(key)?.digest === other.digest
          ? "not-applied"
          : "diverged";
      if (cause === "not-applied") {
        notApplied += 1;
      }
      if (changed.add(key, 1)) {
        causes.set(key, cause);
      }
    } else if (other.count < digest.count) {
      missing.add(key, digest.count - other.count);
    }
  }
  for (const [key, digest] of actualRows) {
    const other = expectedRows.get(key);
    if (other === undefined) {
      extra.add(key, digest.count);
    } else if (other.digest === digest.digest && other.count < digest.count) {
      extra.add(key, digest.count - other.count);
    }
  }

  const sampleKeys = [...changed.keys, ...missing.keys, ...extra.keys];
  const [expectedValues, actualValues, originalValues] = await Promise.all([
    rowValues(expected, table, expectedColumns, sampleKeys),
    rowValues(actual, table, actualColumns, sampleKeys),
    rowValues(original, table, originalColumns, changed.keys),
  ]);

  const columns = [...table.comparedColumns, ...table.nullnessColumns];
  const describe = (key: string, kind: RowSample["kind"]): RowSample => {
    const wanted = expectedValues.get(key);
    const got = actualValues.get(key);
    const before = originalValues.get(key);
    const differing = columns.flatMap((column, index) => {
      const expectedValue = wanted?.[index] ?? null;
      const actualValue = got?.[index] ?? null;
      const byNullness = index >= table.comparedColumns.length;
      const same = byNullness
        ? (expectedValue === null) === (actualValue === null)
        : expectedValue === actualValue;
      if (kind === "changed" && same) {
        return [];
      }
      return [
        {
          column,
          expected: kind === "extra" ? null : expectedValue,
          actual: kind === "missing" ? null : actualValue,
          ...(before === undefined ? {} : { original: before[index] ?? null }),
        },
      ];
    });
    const cause = causes.get(key);
    return {
      kind,
      key: displayKey(table, key),
      ...(cause === undefined ? {} : { cause }),
      columns: differing,
    };
  };

  return {
    table: table.name,
    expectedRows: count(expectedRows),
    actualRows: count(actualRows),
    missing: missing.total,
    extra: extra.total,
    changed: changed.total,
    notApplied,
    missingColumns:
      actualColumns === undefined
        ? []
        : columns.filter((column) => !actualColumns.has(column)),
    samples: [
      ...changed.keys.map((key) => describe(key, "changed")),
      ...missing.keys.map((key) => describe(key, "missing")),
      ...extra.keys.map((key) => describe(key, "extra")),
    ],
  };
}

/** Counts differences and keeps the first `size` distinct keys. */
class Bucket {
  readonly keys: string[] = [];
  total = 0;
  readonly #size: number;

  constructor(size: number) {
    this.#size = size;
  }

  /** Returns true when the key was kept as a sample. */
  add(key: string, times: number): boolean {
    this.total += times;
    if (this.keys.length < this.#size && !this.keys.includes(key)) {
      this.keys.push(key);
      return true;
    }
    return false;
  }
}

interface Digest {
  readonly digest: string;
  readonly count: number;
}

/**
 * Row digests keyed by primary key (as JSON text). Keyless tables are keyed
 * by the row digest itself, so they compare as multisets.
 */
async function rowDigests(
  client: Client,
  table: ComparedTable,
  available: ReadonlySet<string> | undefined,
): Promise<Map<string, Digest>> {
  const result = new Map<string, Digest>();
  if (!readable(table, available)) {
    return result;
  }
  // Ordered so samples, and therefore reports, are reproducible.
  const { rows } = await client.query<{ key: string; digest: string }>(
    `SELECT ${rowKey(table, available)} AS key, ${rowDigest(table, available)} AS digest
       FROM ${source(table)}
      ORDER BY ${table.primaryKey.length > 0 ? table.primaryKey.map(escapeIdentifier).join(", ") : "2"}`,
  );
  for (const row of rows) {
    const existing = result.get(row.key);
    result.set(row.key, {
      // Rows sharing a key (a trial that lost its primary key) never match.
      digest:
        existing === undefined || existing.digest === row.digest
          ? row.digest
          : "",
      count: (existing?.count ?? 0) + 1,
    });
  }
  return result;
}

/** Text values of the compared and nullness columns, for the given row keys. */
async function rowValues(
  client: Client,
  table: ComparedTable,
  available: ReadonlySet<string> | undefined,
  keys: readonly string[],
): Promise<Map<string, (string | null)[]>> {
  const result = new Map<string, (string | null)[]>();
  if (keys.length === 0 || !readable(table, available)) {
    return result;
  }
  const columns = [...table.comparedColumns, ...table.nullnessColumns];
  const values =
    columns.length === 0
      ? "ARRAY[]::text[]"
      : `ARRAY[${columns
          .map((column) =>
            available.has(column)
              ? `${escapeIdentifier(column)}::text`
              : "NULL::text",
          )
          .join(", ")}]`;
  const key = rowKey(table, available);
  const { rows } = await client.query<{
    key: string;
    values: (string | null)[];
  }>(
    `SELECT ${key} AS key, ${values} AS values
       FROM ${source(table)}
      WHERE ${key} = ANY($1::text[])`,
    [[...new Set(keys)]],
  );
  for (const row of rows) {
    result.set(row.key, row.values);
  }
  return result;
}

/** True when `table` exists as a table (not a view) in this database. */
async function tableExists(
  client: Client,
  table: TableShape,
): Promise<boolean> {
  const { rows } = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_class
                     WHERE oid = to_regclass($1) AND relkind IN ('r', 'p')) AS exists`,
    [qualified(table)],
  );
  return rows[0]?.exists === true;
}

/** Column names of a table, or undefined when it does not exist. */
async function columnsOf(
  client: Client,
  table: TableShape,
): Promise<Set<string> | undefined> {
  if (!(await tableExists(client, table))) {
    return undefined;
  }
  const { rows } = await client.query<{ columns: string[] }>(
    `SELECT array(SELECT attname::text FROM pg_attribute
                   WHERE attrelid = to_regclass($1) AND attnum > 0
                     AND NOT attisdropped) AS columns`,
    [qualified(table)],
  );
  return new Set(rows[0]?.columns ?? []);
}

/** Rows can be matched only when the table and its key columns exist. */
function readable(
  table: TableShape,
  available: ReadonlySet<string> | undefined,
): available is ReadonlySet<string> {
  return (
    available !== undefined &&
    table.primaryKey.every((column) => available.has(column))
  );
}

function qualified(table: TableShape): string {
  return `${escapeIdentifier(table.schema)}.${escapeIdentifier(table.table)}`;
}

/** Partitioned tables include their partitions; inheritance children are read on their own. */
function source(table: TableShape): string {
  return table.partitioned ? qualified(table) : `ONLY ${qualified(table)}`;
}

/**
 * The expressions a row is compared by: compared columns by value, nullness
 * columns by NULL-ness. A column the database lacks reads as NULL.
 */
function rowExpressions(
  table: ComparedTable,
  available?: ReadonlySet<string>,
): string[] {
  const present = (column: string) =>
    available === undefined || available.has(column);
  return [
    ...table.comparedColumns.map((column) =>
      present(column) ? escapeIdentifier(column) : "NULL",
    ),
    ...table.nullnessColumns.map((column) =>
      present(column) ? `(${escapeIdentifier(column)} IS NULL)` : "true",
    ),
  ];
}

function rowDigest(
  table: ComparedTable,
  available?: ReadonlySet<string>,
): string {
  const expressions = rowExpressions(table, available);
  return expressions.length === 0
    ? "md5('')"
    : `md5(ROW(${expressions.join(", ")})::text)`;
}

function rowKey(table: ComparedTable, available?: ReadonlySet<string>): string {
  return table.primaryKey.length === 0
    ? rowDigest(table, available)
    : keyText(table);
}

function keyText(table: TableShape): string {
  return `json_build_array(${table.primaryKey.map(escapeIdentifier).join(", ")})::text`;
}

/**
 * An order-independent digest of a multiset of md5 hashes, in constant
 * memory: the sums of the two 64-bit halves of every hash. Equal multisets
 * always give equal digests; different ones collide with negligible
 * probability. No sort is needed, whatever the table's size.
 */
function sumDigest(hash: string): string {
  const half = (start: number) =>
    `coalesce(sum(('x' || substr(${hash}, ${start}, 16))::bit(64)::bigint), 0)::text`;
  return `${half(1)} || '/' || ${half(17)}`;
}

function displayKey(table: ComparedTable, key: string): string {
  if (table.primaryKey.length === 0) {
    return `row ${key.slice(0, 8)}`;
  }
  // Numbers keep their exact text (a bigint or numeric key would otherwise
  // be rounded to the nearest double).
  const parse = JSON.parse as (
    text: string,
    reviver: (
      key: string,
      value: unknown,
      context: { source?: string },
    ) => unknown,
  ) => unknown;
  const values = parse(key, (_, value, context) =>
    typeof value === "number" && context.source !== undefined
      ? context.source
      : value,
  ) as unknown[];
  return table.primaryKey
    .map((column, index) => `${column}=${formatKeyValue(values[index])}`)
    .join(", ");
}

function formatKeyValue(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

function count(digests: ReadonlyMap<string, Digest>): number {
  let total = 0;
  for (const digest of digests.values()) {
    total += digest.count;
  }
  return total;
}
