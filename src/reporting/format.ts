import type { TableComparison } from "../verification/compare.ts";
import type { RowSample } from "../verification/snapshot.ts";
import type { TrialReport } from "./report.ts";

/** `850ms`, `4.2s`, `2m 05s`. Rounds before choosing the unit. */
export function formatDuration(ms: number): string {
  if (Math.round(ms) < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const tenths = Math.round(ms / 100);
  if (tenths < 600) {
    return `${(tenths / 10).toFixed(1)}s`;
  }
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

export function plural(count: number, singular: string, many?: string): string {
  return `${count} ${count === 1 ? singular : (many ?? `${singular}s`)}`;
}

const FAULT_PHRASES = {
  crash: "process killed after commit",
  "ambiguous-commit": "connections dropped after commit",
  "connection-loss": "connections dropped before commit",
  "statement-timeout": "statement cancelled by statement timeout at commit",
  "lock-timeout": "statement cancelled by lock timeout at commit",
} as const;

/** What happened in a trial, in a few words. */
export function describeTrial(trial: TrialReport): string {
  const restarts = trial.execution.attempts.length - 1;
  const restarted = restarts > 0 ? `, ${plural(restarts, "restart")}` : "";
  switch (trial.kind) {
    case "clean":
      return `clean run: ${plural(trial.execution.commits, "commit")}, ${plural(trial.execution.rowsWritten, "row")} written`;
    case "rerun":
      return `second run on the finished result: ${plural(trial.execution.commits, "commit")}`;
    case "concurrent": {
      const statements = trial.observations.workload?.statements ?? 0;
      return `with application writes: ${plural(statements, "statement")} ran alongside`;
    }
    case "fault": {
      const fault = trial.fault;
      if (fault === undefined) {
        return "fault trial";
      }
      if (!fault.struck) {
        return `${FAULT_PHRASES[fault.kind]} ${fault.commit}: never reached (the backfill made ${plural(trial.execution.commits, "commit")})`;
      }
      return `${FAULT_PHRASES[fault.kind]} ${fault.commit}${restarted}`;
    }
  }
}

/** One line per differing table, for example "public.products: 10 changed (10 diverged)". */
export function describeTable(table: TableComparison): string {
  switch (table.status) {
    case "same":
      return `${table.table}: same`;
    case "unexpected":
      return `${table.table}: table exists only in this trial`;
    case "missing":
      return `${table.table}: table is missing`;
    case "different": {
      const parts: string[] = [];
      const difference = table.difference;
      if (difference !== undefined) {
        const diverged = difference.changed - difference.notApplied;
        if (difference.changed > 0) {
          const causes = [
            ...(difference.notApplied > 0
              ? [`${difference.notApplied} not applied`]
              : []),
            ...(diverged > 0 ? [`${diverged} changed differently`] : []),
          ];
          parts.push(
            `${plural(difference.changed, "row")} changed (${causes.join(", ")})`,
          );
        }
        if (difference.missing > 0) {
          parts.push(`${plural(difference.missing, "row")} missing`);
        }
        if (difference.extra > 0) {
          parts.push(`${plural(difference.extra, "extra row")}`);
        }
        if (difference.missingColumns.length > 0) {
          parts.push(
            `missing ${plural(difference.missingColumns.length, "column")}: ${difference.missingColumns.join(", ")}`,
          );
        }
      }
      for (const change of table.typeChanges ?? []) {
        parts.push(
          `${change.column} is ${change.actual}, expected ${change.expected}`,
        );
      }
      if ((table.extraColumns ?? []).length > 0) {
        parts.push(
          `extra ${plural(table.extraColumns?.length ?? 0, "column")}: ${table.extraColumns?.join(", ")}`,
        );
      }
      if (table.unreadable !== undefined && parts.length === 0) {
        parts.push(`cannot be read: ${table.unreadable}`);
      }
      return `${table.table}: ${parts.join("; ") || "contents differ"}`;
    }
  }
}

/** A value as shown in reports. */
export function showValue(value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return "NULL";
  }
  return value.length > 60 ? `${value.slice(0, 57)}…` : value;
}

/** Sample rows as short lines: "id=1  price: 125.00 → 12500.00 (was 1.25)". */
export function describeSample(sample: RowSample): string {
  const prefix =
    sample.kind === "missing"
      ? "missing row"
      : sample.kind === "extra"
        ? "extra row"
        : sample.cause === "not-applied"
          ? "not applied"
          : "changed";
  const columns = sample.columns
    .slice(0, 4)
    .map((column) => {
      if (sample.kind === "missing") {
        return `${column.column}=${showValue(column.expected)}`;
      }
      if (sample.kind === "extra") {
        return `${column.column}=${showValue(column.actual)}`;
      }
      const original =
        column.original === undefined
          ? ""
          : ` (originally ${showValue(column.original)})`;
      return `${column.column}: expected ${showValue(column.expected)}, got ${showValue(column.actual)}${original}`;
    })
    .join("; ");
  const more =
    sample.columns.length > 4 ? ` (+${sample.columns.length - 4} more)` : "";
  return `${sample.key}  ${prefix}  ${columns}${more}`;
}
