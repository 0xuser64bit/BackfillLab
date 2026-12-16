import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { DEFAULT_POSTGRES_IMAGE } from "../database/server.ts";
import { BackfillLabError, ExitCode } from "../shared/errors.ts";
import { splitCommandLine } from "./command-line.ts";
import { FAULT_KINDS, type FaultKind } from "./definition.ts";
import {
  type Invariant,
  type PreparedStep,
  qualifyTableName,
  RESERVED_VARIABLE,
  type Scenario,
  type WorkloadSettings,
} from "./scenario.ts";

const DEFAULTS = {
  timeoutMs: 60_000,
  trials: 8,
  maxRestarts: 3,
  workers: 2,
  pauseMs: 5,
} as const;

const TOP_LEVEL_KEYS = [
  "name",
  "description",
  "schema",
  "seed",
  "backfill",
  "invariants",
  "faults",
  "rerun",
  "concurrentWrites",
  "compare",
  "limits",
  "postgres",
] as const;

type Plain = Record<string, unknown>;

/** Reads a file as UTF-8; injectable for tests. */
export type ReadText = (file: string) => string;

/**
 * Validates a scenario definition (the default export of a scenario file),
 * applies defaults and reads every referenced SQL file. Reports every
 * problem at once, each with its path in the definition.
 */
export function validateScenario(
  input: unknown,
  file: string,
  readText: ReadText = (target) => readFileSync(target, "utf8"),
): Scenario {
  const issues = new Issues(file);
  const directory = path.dirname(file);
  const context: Context = { issues, directory, readText };

  if (!isPlainObject(input)) {
    issues.add(
      "",
      "the default export must be a scenario object (use defineScenario({...}))",
    );
    return issues.fail();
  }
  const definition = input;
  rejectUnknownKeys(context, "", definition, TOP_LEVEL_KEYS);

  const scenario: Scenario = {
    name:
      optionalString(context, "name", definition["name"]) ?? defaultName(file),
    description: optionalString(
      context,
      "description",
      definition["description"],
    ),
    file,
    directory,
    schema: steps(context, "schema", definition["schema"], true),
    seed: steps(context, "seed", definition["seed"], false),
    backfill: backfill(context, definition["backfill"]),
    invariants: invariants(context, definition["invariants"]),
    faults: faults(context, definition["faults"]),
    rerun: optionalBoolean(context, "rerun", definition["rerun"]) ?? true,
    concurrentWrites: concurrentWrites(context, definition["concurrentWrites"]),
    compare: compare(context, definition["compare"]),
    limits: limits(context, definition["limits"]),
    postgres: postgres(context, definition["postgres"]),
  };

  issues.throwIfAny();
  return scenario;
}

interface Context {
  readonly issues: Issues;
  readonly directory: string;
  readonly readText: ReadText;
}

class Issues {
  readonly #file: string;
  readonly #messages: string[] = [];

  constructor(file: string) {
    this.#file = file;
  }

  add(at: string, message: string): void {
    this.#messages.push(at === "" ? message : `${at}: ${message}`);
  }

  throwIfAny(): void {
    if (this.#messages.length > 0) {
      this.fail();
    }
  }

  fail(): never {
    throw new BackfillLabError(
      `Invalid scenario ${this.#file}:\n${this.#messages.map((message) => `  - ${message}`).join("\n")}`,
      { code: "SCENARIO_INVALID", exitCode: ExitCode.Usage },
    );
  }
}

function defaultName(file: string): string {
  return path.basename(file).replace(/(\.scenario)?\.(m?[jt]s)$/, "");
}

function isPlainObject(value: unknown): value is Plain {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(
  context: Context,
  at: string,
  value: Plain,
  known: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!known.includes(key)) {
      const suggestion = closest(key, known);
      context.issues.add(
        join(at, key),
        `unknown setting${suggestion === undefined ? "" : ` (did you mean "${suggestion}"?)`}`,
      );
    }
  }
}

function join(at: string, key: string | number): string {
  if (typeof key === "number") {
    return `${at}[${key}]`;
  }
  return at === "" ? key : `${at}.${key}`;
}

function optionalString(
  context: Context,
  at: string,
  value: unknown,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.trim() === "") {
    context.issues.add(at, "must be a non-empty string");
    return undefined;
  }
  return value;
}

function requiredString(context: Context, at: string, value: unknown): string {
  if (value === undefined) {
    context.issues.add(at, "is required");
    return "";
  }
  return optionalString(context, at, value) ?? "";
}

function optionalBoolean(
  context: Context,
  at: string,
  value: unknown,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    context.issues.add(at, "must be true or false");
    return undefined;
  }
  return value;
}

function optionalInteger(
  context: Context,
  at: string,
  value: unknown,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    context.issues.add(
      at,
      `must be a whole number from ${minimum} to ${maximum}`,
    );
    return undefined;
  }
  return value;
}

function optionalObject(
  context: Context,
  at: string,
  value: unknown,
  known: readonly string[],
): Plain | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isPlainObject(value)) {
    context.issues.add(at, "must be an object");
    return undefined;
  }
  rejectUnknownKeys(context, at, value, known);
  return value;
}

function stringArray(context: Context, at: string, value: unknown): string[] {
  if (value === undefined) {
    return [];
  }
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== "string" || item.trim() === "")
  ) {
    context.issues.add(at, "must be a list of non-empty strings");
    return [];
  }
  return value as string[];
}

function stringRecord(
  context: Context,
  at: string,
  value: unknown,
): Record<string, string> {
  if (value === undefined) {
    return {};
  }
  if (
    !isPlainObject(value) ||
    Object.values(value).some((item) => typeof item !== "string")
  ) {
    context.issues.add(at, "must map names to string values");
    return {};
  }
  return value as Record<string, string>;
}

function command(
  context: Context,
  at: string,
  value: unknown,
): [string, ...string[]] | undefined {
  let words: string[] | undefined;
  if (typeof value === "string") {
    words = splitCommandLine(value);
    if (words === undefined) {
      context.issues.add(at, "has an unterminated quote");
      return undefined;
    }
  } else if (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string")
  ) {
    words = value as string[];
  } else {
    context.issues.add(
      at,
      value === undefined
        ? "is required"
        : 'must be a command line or a list of words, for example "node backfill.ts"',
    );
    return undefined;
  }
  const [executable, ...args] = words;
  if (executable === undefined || executable === "") {
    context.issues.add(at, "must not be empty");
    return undefined;
  }
  return [executable, ...args];
}

function readSqlFile(
  context: Context,
  at: string,
  relative: string,
): PreparedStep | undefined {
  const absolute = path.resolve(context.directory, relative);
  try {
    return {
      kind: "sql",
      sql: context.readText(absolute),
      source: path.relative(context.directory, absolute) || relative,
    };
  } catch (error) {
    const reason =
      error instanceof Error && "code" in error && error.code === "ENOENT"
        ? "file not found"
        : "file could not be read";
    context.issues.add(at, `${reason}: ${absolute}`);
    return undefined;
  }
}

function steps(
  context: Context,
  at: string,
  value: unknown,
  required: boolean,
): PreparedStep[] {
  if (value === undefined) {
    if (required) {
      context.issues.add(
        at,
        'is required: a .sql file, { sql: "..." } or { command: [...] }',
      );
    }
    return [];
  }
  const list = Array.isArray(value) ? value : [value];
  if (required && list.length === 0) {
    context.issues.add(at, "must contain at least one step");
  }
  const prepared: PreparedStep[] = [];
  list.forEach((item: unknown, index) => {
    const here = Array.isArray(value) ? join(at, index) : at;
    const step = setupStep(context, here, item);
    if (step !== undefined) {
      prepared.push(step);
    }
  });
  return prepared;
}

function setupStep(
  context: Context,
  at: string,
  value: unknown,
): PreparedStep | undefined {
  if (typeof value === "string") {
    if (value.trim() === "") {
      context.issues.add(at, "must not be empty");
      return undefined;
    }
    return readSqlFile(context, at, value);
  }
  if (!isPlainObject(value)) {
    context.issues.add(
      at,
      'must be a .sql file path, { sql: "..." }, { file: "..." } or { command: [...] }',
    );
    return undefined;
  }
  const kinds = ["sql", "file", "command"].filter((key) => key in value);
  if (kinds.length !== 1) {
    context.issues.add(
      at,
      'must have exactly one of "sql", "file" or "command"',
    );
    return undefined;
  }
  if ("sql" in value) {
    rejectUnknownKeys(context, at, value, ["sql"]);
    const sql = requiredString(context, join(at, "sql"), value["sql"]);
    return sql === "" ? undefined : { kind: "sql", sql, source: "inline SQL" };
  }
  if ("file" in value) {
    rejectUnknownKeys(context, at, value, ["file"]);
    const file = requiredString(context, join(at, "file"), value["file"]);
    return file === ""
      ? undefined
      : readSqlFile(context, join(at, "file"), file);
  }
  rejectUnknownKeys(context, at, value, ["command", "env"]);
  const words = command(context, join(at, "command"), value["command"]);
  const env = environment(context, join(at, "env"), value["env"]);
  return words === undefined
    ? undefined
    : { kind: "command", command: words, env, source: words.join(" ") };
}

function environment(
  context: Context,
  at: string,
  value: unknown,
): Record<string, string> {
  const variables = stringRecord(context, at, value);
  for (const name of Object.keys(variables)) {
    if (RESERVED_VARIABLE.test(name)) {
      context.issues.add(
        join(at, name),
        "is set by BackfillLab to point at the disposable database and cannot be overridden",
      );
    }
  }
  return variables;
}

function backfill(context: Context, value: unknown): Scenario["backfill"] {
  const at = "backfill";
  const fallback: Scenario["backfill"] = {
    command: ["node"],
    cwd: context.directory,
    env: {},
    inheritEnv: [],
    timeoutMs: DEFAULTS.timeoutMs,
  };
  if (value === undefined) {
    context.issues.add(
      at,
      'is required, for example { command: "node backfill.ts" }',
    );
    return fallback;
  }
  const settings = optionalObject(context, at, value, [
    "command",
    "cwd",
    "env",
    "inheritEnv",
    "timeoutMs",
  ]);
  if (settings === undefined) {
    return fallback;
  }
  const words = command(context, join(at, "command"), settings["command"]);
  const cwdSetting = optionalString(context, join(at, "cwd"), settings["cwd"]);
  const cwd = path.resolve(context.directory, cwdSetting ?? ".");
  if (cwdSetting !== undefined && !isDirectory(cwd)) {
    context.issues.add(join(at, "cwd"), `directory not found: ${cwd}`);
  }
  const inheritEnv = stringArray(
    context,
    join(at, "inheritEnv"),
    settings["inheritEnv"],
  );
  for (const name of inheritEnv) {
    if (RESERVED_VARIABLE.test(name)) {
      context.issues.add(
        join(at, "inheritEnv"),
        `${name} is set by BackfillLab to point at the disposable database and cannot be inherited`,
      );
    }
  }
  return {
    command: words ?? fallback.command,
    cwd,
    env: environment(context, join(at, "env"), settings["env"]),
    inheritEnv,
    timeoutMs:
      optionalInteger(
        context,
        join(at, "timeoutMs"),
        settings["timeoutMs"],
        100,
        86_400_000,
      ) ?? DEFAULTS.timeoutMs,
  };
}

function isDirectory(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

function invariants(context: Context, value: unknown): Invariant[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    context.issues.add("invariants", "must be a list");
    return [];
  }
  const names = new Set<string>();
  const result: Invariant[] = [];
  value.forEach((item: unknown, index) => {
    const at = join("invariants", index);
    if (!isPlainObject(item)) {
      context.issues.add(at, "must be an object");
      return;
    }
    rejectUnknownKeys(context, at, item, [
      "name",
      "violations",
      "assert",
      "preserved",
      "skipUnderConcurrentWrites",
    ]);
    const name = requiredString(context, join(at, "name"), item["name"]);
    if (name !== "" && names.has(name)) {
      context.issues.add(
        join(at, "name"),
        `duplicates another invariant's name "${name}"`,
      );
    }
    names.add(name);
    const kinds = (["violations", "assert", "preserved"] as const).filter(
      (kind) => kind in item,
    );
    const [kind] = kinds;
    if (kinds.length !== 1 || kind === undefined) {
      context.issues.add(
        at,
        'must have exactly one of "violations", "assert" or "preserved"',
      );
      return;
    }
    const sql = requiredString(context, join(at, kind), item[kind]);
    const skip =
      optionalBoolean(
        context,
        join(at, "skipUnderConcurrentWrites"),
        item["skipUnderConcurrentWrites"],
      ) ?? false;
    if (name !== "" && sql !== "") {
      result.push({ name, kind, sql, skipUnderConcurrentWrites: skip });
    }
  });
  return result;
}

function faults(context: Context, value: unknown): Scenario["faults"] {
  const settings = optionalObject(context, "faults", value, [
    "trials",
    "kinds",
    "maxRestarts",
  ]);
  let kinds: FaultKind[] = [...FAULT_KINDS];
  if (settings?.["kinds"] !== undefined) {
    const listed = stringArray(context, "faults.kinds", settings["kinds"]);
    const unknown = listed.filter(
      (kind) => !(FAULT_KINDS as readonly string[]).includes(kind),
    );
    if (unknown.length > 0) {
      context.issues.add(
        "faults.kinds",
        `unknown fault kind ${unknown.map((kind) => `"${kind}"`).join(", ")}; use ${FAULT_KINDS.map((kind) => `"${kind}"`).join(", ")}`,
      );
    } else if (listed.length === 0) {
      context.issues.add("faults.kinds", "must list at least one fault kind");
    } else {
      kinds = [...new Set(listed as FaultKind[])];
    }
  }
  return {
    trials:
      optionalInteger(
        context,
        "faults.trials",
        settings?.["trials"],
        0,
        1_000,
      ) ?? DEFAULTS.trials,
    kinds,
    maxRestarts:
      optionalInteger(
        context,
        "faults.maxRestarts",
        settings?.["maxRestarts"],
        0,
        20,
      ) ?? DEFAULTS.maxRestarts,
  };
}

function concurrentWrites(
  context: Context,
  value: unknown,
): WorkloadSettings | undefined {
  const at = "concurrentWrites";
  const settings = optionalObject(context, at, value, [
    "statements",
    "workers",
    "pauseMs",
  ]);
  if (settings === undefined) {
    return undefined;
  }
  const statements: { sql: string; weight: number }[] = [];
  const list = settings["statements"];
  if (!Array.isArray(list) || list.length === 0) {
    context.issues.add(
      join(at, "statements"),
      "must be a non-empty list of SQL statements",
    );
  } else {
    list.forEach((item: unknown, index) => {
      const here = join(join(at, "statements"), index);
      if (typeof item === "string" && item.trim() !== "") {
        statements.push({ sql: item, weight: 1 });
        return;
      }
      if (!isPlainObject(item)) {
        context.issues.add(
          here,
          'must be SQL text or { sql: "...", weight: 1 }',
        );
        return;
      }
      rejectUnknownKeys(context, here, item, ["sql", "weight"]);
      const sql = requiredString(context, join(here, "sql"), item["sql"]);
      const weight = item["weight"] ?? 1;
      if (
        typeof weight !== "number" ||
        !(weight > 0) ||
        !Number.isFinite(weight)
      ) {
        context.issues.add(join(here, "weight"), "must be a positive number");
        return;
      }
      if (sql !== "") {
        statements.push({ sql, weight });
      }
    });
  }
  return {
    statements,
    workers:
      optionalInteger(
        context,
        join(at, "workers"),
        settings["workers"],
        1,
        32,
      ) ?? DEFAULTS.workers,
    pauseMs:
      optionalInteger(
        context,
        join(at, "pauseMs"),
        settings["pauseMs"],
        0,
        60_000,
      ) ?? DEFAULTS.pauseMs,
  };
}

function compare(context: Context, value: unknown): Scenario["compare"] {
  const settings = optionalObject(context, "compare", value, [
    "ignoreTables",
    "ignoreColumns",
  ]);
  const ignoreTables = stringArray(
    context,
    "compare.ignoreTables",
    settings?.["ignoreTables"],
  ).map(qualifyTableName);
  const ignoreColumns: Record<string, string[]> = {};
  const columns = settings?.["ignoreColumns"];
  if (columns !== undefined) {
    if (!isPlainObject(columns)) {
      context.issues.add(
        "compare.ignoreColumns",
        "must map table names to lists of column names",
      );
    } else {
      for (const [table, names] of Object.entries(columns)) {
        ignoreColumns[qualifyTableName(table)] = stringArray(
          context,
          join("compare.ignoreColumns", table),
          names,
        );
      }
    }
  }
  return { ignoreTables, ignoreColumns };
}

function limits(context: Context, value: unknown): Scenario["limits"] {
  const settings = optionalObject(context, "limits", value, [
    "maxRowsPerCommit",
    "maxTransactionDurationMs",
    "forbidBlockingLocks",
  ]);
  return {
    maxRowsPerCommit: optionalInteger(
      context,
      "limits.maxRowsPerCommit",
      settings?.["maxRowsPerCommit"],
      1,
      Number.MAX_SAFE_INTEGER,
    ),
    maxTransactionDurationMs: optionalInteger(
      context,
      "limits.maxTransactionDurationMs",
      settings?.["maxTransactionDurationMs"],
      1,
      86_400_000,
    ),
    forbidBlockingLocks:
      optionalBoolean(
        context,
        "limits.forbidBlockingLocks",
        settings?.["forbidBlockingLocks"],
      ) ?? false,
  };
}

function postgres(context: Context, value: unknown): Scenario["postgres"] {
  const settings = optionalObject(context, "postgres", value, ["image"]);
  return {
    image:
      optionalString(context, "postgres.image", settings?.["image"]) ??
      DEFAULT_POSTGRES_IMAGE,
  };
}

/** The known word nearest to `word` (edit distance at most 3), for typo hints. */
function closest(word: string, known: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = 4;
  for (const candidate of known) {
    const distance = editDistance(word.toLowerCase(), candidate.toLowerCase());
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const substitution =
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      current.push(
        Math.min(
          (previous[j] ?? 0) + 1,
          (current[j - 1] ?? 0) + 1,
          substitution,
        ),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}
