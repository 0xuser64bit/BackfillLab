import type { Client } from "pg";
import {
  type ComparisonPlan,
  diffTable,
  type Fingerprints,
  fingerprintTables,
  listTables,
  sameState,
  type TableDifference,
  unreadableReason,
} from "./snapshot.ts";

export type TableComparisonStatus =
  /** Identical to the clean run. */
  | "same"
  /** Present, with different rows, values or columns. */
  | "different"
  /** Present in the clean run, absent from the trial. */
  | "missing"
  /** Absent from the clean run, present in the trial. */
  | "unexpected";

export interface TableComparison {
  readonly table: string;
  readonly status: TableComparisonStatus;
  /** Row-level detail for `different` and `missing` tables. */
  readonly difference?: TableDifference;
  /** Why the table could not be read as compared, if it could not. */
  readonly unreadable?: string;
  /** Columns the trial's table has and the clean run's does not. */
  readonly extraColumns?: readonly string[];
  /** Columns whose type differs from the clean run's. */
  readonly typeChanges?: readonly {
    readonly column: string;
    readonly expected: string;
    readonly actual: string;
  }[];
}

export interface StateComparison {
  readonly tables: readonly TableComparison[];
  /** True when every compared table is the same. */
  readonly matches: boolean;
}

/**
 * Compares a trial's final state with the clean run's: every planned table
 * by fingerprint and column types, row by row where they differ, and any
 * table the clean run does not have.
 */
export async function compareWithBaseline(options: {
  readonly plan: ComparisonPlan;
  readonly baseline: Fingerprints;
  readonly expected: Client;
  readonly actual: Client;
  readonly original: Client;
}): Promise<StateComparison> {
  const { plan, baseline, expected, actual, original } = options;
  const [states, shapes] = await Promise.all([
    fingerprintTables(actual, plan),
    listTables(actual),
  ]);
  const tables: TableComparison[] = [];

  for (const table of plan.tables) {
    const state = states.get(table.name);
    const shape = shapes.find((candidate) => candidate.name === table.name);
    const checked = [...table.comparedColumns, ...table.nullnessColumns];
    const extraColumns =
      shape?.columns.filter((column) => !table.columns.includes(column)) ?? [];
    const typeChanges = checked.flatMap((column) => {
      const expectedType = table.types[table.columns.indexOf(column)];
      const index = shape?.columns.indexOf(column) ?? -1;
      const actualType = index < 0 ? undefined : shape?.types[index];
      return expectedType === undefined ||
        actualType === undefined ||
        actualType === expectedType
        ? []
        : [{ column, expected: expectedType, actual: actualType }];
    });
    const schema = {
      ...(extraColumns.length > 0 ? { extraColumns } : {}),
      ...(typeChanges.length > 0 ? { typeChanges } : {}),
    };
    if (
      sameState(baseline.get(table.name), state) &&
      Object.keys(schema).length === 0
    ) {
      tables.push({ table: table.name, status: "same" });
      continue;
    }

    const status = state?.kind === "missing" ? "missing" : "different";
    let difference: TableDifference | undefined;
    let unreadable = state?.kind === "unreadable" ? state.reason : undefined;
    try {
      difference = await diffTable(expected, actual, original, table);
    } catch (error) {
      // Fail closed: a table that cannot be diffed is still different.
      const reason = unreadableReason(error);
      if (reason === undefined) {
        throw error;
      }
      unreadable ??= reason;
    }
    tables.push({
      table: table.name,
      status,
      ...(difference === undefined ? {} : { difference }),
      ...(unreadable === undefined ? {} : { unreadable }),
      ...schema,
    });
  }

  const known = new Set([
    ...plan.tables.map((table) => table.name),
    ...plan.ignoredTables,
    ...plan.exclusions
      .filter((exclusion) => exclusion.column === undefined)
      .map((exclusion) => exclusion.table),
  ]);
  for (const shape of shapes) {
    if (!known.has(shape.name)) {
      tables.push({ table: shape.name, status: "unexpected" });
    }
  }

  return {
    tables,
    matches: tables.every((table) => table.status === "same"),
  };
}
