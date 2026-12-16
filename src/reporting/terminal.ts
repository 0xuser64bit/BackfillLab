import {
  describeSample,
  describeTable,
  describeTrial,
  formatDuration,
  plural,
} from "./format.ts";
import type { RunReport, ScenarioReport, TrialReport } from "./report.ts";

export interface TerminalOptions {
  readonly color: boolean;
  /** Show every trial, not only failing ones. */
  readonly verbose?: boolean;
}

/** Failing trials whose differences are shown in full; the rest are listed. */
const DETAILED_FAILURES = 3;
const SAMPLE_LINES = 3;

/** Renders a run for a terminal: what failed, why, and how to reproduce it. */
export function renderTerminal(
  report: RunReport,
  options: TerminalOptions,
): string {
  const style = styler(options.color);
  const lines: string[] = [];
  const versions = [
    ...new Set(report.postgres.map((server) => server.version)),
  ].join(", ");
  lines.push(
    style.dim(
      `BackfillLab ${report.tool.version} · seed ${report.seed}${versions === "" ? "" : ` · PostgreSQL ${versions}`}`,
    ),
    "",
  );

  for (const scenario of report.scenarios) {
    lines.push(
      ...renderScenario(scenario, style, options.verbose === true),
      "",
    );
  }

  const { summary } = report;
  const verdict = report.passed
    ? style.green(style.bold("PASSED"))
    : style.red(style.bold("FAILED"));
  const scenarios =
    summary.failed + summary.errored === 0
      ? `${plural(summary.scenarios, "scenario")} passed`
      : `${summary.failed + summary.errored} of ${plural(summary.scenarios, "scenario")} failed`;
  const passedTrials =
    summary.trials - summary.failedTrials - summary.notReachedTrials;
  const trials = [
    summary.failedTrials > 0
      ? `${summary.failedTrials} of ${plural(summary.trials, "trial")} failed`
      : passedTrials === summary.trials
        ? `${plural(summary.trials, "trial")} passed`
        : `${passedTrials} of ${plural(summary.trials, "trial")} passed`,
    ...(summary.notReachedTrials > 0
      ? [`${summary.notReachedTrials} not reached`]
      : []),
  ].join(", ");
  lines.push(
    `${verdict}  ${scenarios} · ${trials} · ${formatDuration(report.durationMs)}`,
  );
  return `${lines.join("\n")}\n`;
}

function renderScenario(
  scenario: ScenarioReport,
  style: Styler,
  verbose: boolean,
): string[] {
  const lines: string[] = [];
  const badge = scenario.passed
    ? style.green(style.bold("✓ PASS"))
    : style.red(style.bold("✗ FAIL"));
  lines.push(
    `${badge}  ${style.bold(scenario.name)}  ${style.dim(`${scenario.file} · ${plural(scenario.trials.length, "trial")} · ${formatDuration(scenario.durationMs)}`)}`,
  );
  if (scenario.error !== undefined) {
    lines.push(
      ...indent(scenario.error.message.split("\n"), 4).map((line) =>
        style.red(line),
      ),
    );
    return lines;
  }

  const failing = scenario.trials.filter((trial) => trial.status === "failed");
  const notReached = scenario.trials.filter(
    (trial) => trial.status === "not-reached",
  );
  const shown = verbose || !scenario.passed ? scenario.trials : [];
  const width = Math.max(0, ...shown.map((trial) => trial.id.length));
  for (const trial of shown) {
    const mark =
      trial.status === "passed"
        ? style.green("✓")
        : trial.status === "failed"
          ? style.red("✗")
          : style.yellow("○");
    lines.push(
      `    ${mark} ${trial.id.padEnd(width)}  ${style.dim(describeTrial(trial))}`,
    );
    for (const failure of trial.failures) {
      lines.push(`      ${" ".repeat(width)}  ${style.red(failure.message)}`);
    }
  }
  if (!verbose && scenario.passed) {
    const faults = scenario.trials.filter((trial) => trial.kind === "fault");
    lines.push(
      style.dim(
        `    clean run, ${plural(faults.length, "fault trial")}${scenario.trials.some((trial) => trial.kind === "rerun") ? ", rerun" : ""}${scenario.trials.some((trial) => trial.kind === "concurrent") ? ", concurrent writes" : ""}: ${notReached.length === 0 ? "all passed" : `no failures, ${notReached.length} not reached (${notReached.map((trial) => trial.id).join(", ")})`}`,
      ),
    );
  }

  for (const trial of failing.slice(0, DETAILED_FAILURES)) {
    lines.push(...renderDetails(trial, style));
  }
  if (failing.length > DETAILED_FAILURES) {
    lines.push(
      "",
      style.dim(
        `    … ${plural(failing.length - DETAILED_FAILURES, "more failing trial")}: details in the HTML or JSON report (--html, --json).`,
      ),
    );
  }

  if (scenario.hints.length > 0) {
    lines.push("", `  ${style.bold("Likely causes")}`);
    for (const hint of scenario.hints) {
      lines.push(
        `    ${style.yellow("●")} ${style.bold(hint.title)} ${style.dim(`(${hint.trials.join(", ")})`)}`,
        ...wrap(hint.detail, 74).map((line) => `      ${line}`),
      );
    }
  }
  for (const note of scenario.notes) {
    lines.push(`  ${style.dim(`note: ${note}`)}`);
  }
  if (scenario.comparison !== undefined) {
    for (const exclusion of scenario.comparison.exclusions) {
      lines.push(
        style.dim(
          `  not compared: ${exclusion.table}${exclusion.column === undefined ? "" : `.${exclusion.column}`} (${exclusion.reason}${exclusion.detail === undefined ? "" : `: ${exclusion.detail}`})`,
        ),
      );
    }
  }
  const firstFailure = failing[0];
  if (firstFailure !== undefined) {
    lines.push(
      "",
      `  ${style.bold("Reproduce")}  ${style.cyan(firstFailure.reproduce)}`,
    );
  }
  return lines;
}

function renderDetails(trial: TrialReport, style: Styler): string[] {
  const lines: string[] = [];
  const differing = trial.state?.tables ?? [];
  const failedInvariants = trial.invariants.filter(
    (invariant) =>
      invariant.status === "failed" || invariant.status === "error",
  );
  const lastAttempt = trial.execution.attempts.at(-1);
  const failedRun =
    trial.execution.outcome !== "completed" && lastAttempt !== undefined;
  const observed = [
    ...trial.observations.errors.map(
      (error) => `${error.count}× ${error.code}: ${error.message}`,
    ),
    ...(trial.observations.workload?.errors ?? []).map(
      (error) => `application: ${error.count}× ${error.code}: ${error.message}`,
    ),
    ...trial.observations.blockingLocks.map(
      (lock) => `blocking lock: ${lock.sql}`,
    ),
  ];
  if (
    differing.length === 0 &&
    failedInvariants.length === 0 &&
    !failedRun &&
    observed.length === 0 &&
    trial.fault?.trigger === undefined
  ) {
    return lines;
  }
  lines.push("", `  ${style.bold(trial.id)}`);
  if (trial.fault?.trigger !== undefined) {
    lines.push(
      "    fault struck on:",
      ...wrap(trial.fault.trigger, 70).map((line) =>
        style.dim(`      ${line}`),
      ),
    );
  }
  for (const table of differing) {
    lines.push(`    ${describeTable(table)}`);
    for (const sample of (table.difference?.samples ?? []).slice(
      0,
      SAMPLE_LINES,
    )) {
      lines.push(style.dim(`      ${describeSample(sample)}`));
    }
  }
  for (const invariant of failedInvariants) {
    lines.push(`    invariant "${invariant.name}": ${invariant.message ?? ""}`);
    for (const sample of (invariant.samples ?? []).slice(0, SAMPLE_LINES)) {
      lines.push(
        style.dim(
          `      ${Object.entries(sample)
            .map(([column, value]) => `${column}=${value ?? "NULL"}`)
            .join("  ")}`,
        ),
      );
    }
    if (invariant.before !== undefined) {
      lines.push(style.dim(`      before: ${invariant.before}`));
      lines.push(style.dim(`      after:  ${invariant.after ?? ""}`));
    }
  }
  if (failedRun) {
    const output = (lastAttempt.stderr || lastAttempt.stdout).trim();
    if (output !== "") {
      lines.push(
        `    last attempt (${lastAttempt.ended}) printed:`,
        ...output
          .split("\n")
          .slice(-6)
          .map((line) => style.dim(`      ${line}`)),
      );
    }
  }
  if (observed.length > 0) {
    lines.push("    observed:");
    for (const fact of observed) {
      lines.push(style.dim(`      ${fact}`));
    }
  }
  return lines;
}

function indent(lines: readonly string[], spaces: number): string[] {
  return lines.map((line) => `${" ".repeat(spaces)}${line}`);
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(/\s+/)) {
    if (line !== "" && line.length + word.length + 1 > width) {
      lines.push(line);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") {
    lines.push(line);
  }
  return lines;
}

type Styler = Record<
  "bold" | "dim" | "red" | "green" | "yellow" | "cyan",
  (text: string) => string
>;

function styler(color: boolean): Styler {
  const code =
    (open: number, close: number) =>
    (text: string): string =>
      color ? `\u001b[${open}m${text}\u001b[${close}m` : text;
  return {
    bold: code(1, 22),
    dim: code(2, 22),
    red: code(31, 39),
    green: code(32, 39),
    yellow: code(33, 39),
    cyan: code(36, 39),
  };
}
