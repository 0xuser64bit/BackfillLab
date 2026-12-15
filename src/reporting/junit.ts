import { describeTable, describeTrial } from "./format.ts";
import type { RunReport, TrialReport } from "./report.ts";

/**
 * Renders JUnit XML, which CI systems show as test results: one test suite
 * per scenario and one test case per trial.
 */
export function renderJUnit(report: RunReport): string {
  const suites = report.scenarios.map((scenario) => {
    const cases =
      scenario.error === undefined
        ? scenario.trials.map((trial) =>
            testCase(scenario.name, trial, scenario.file),
          )
        : [
            `    <testcase name="setup" classname="${xml(scenario.name)}" file="${xml(scenario.file)}" time="0">\n      <error message="${xml(scenario.error.message.split("\n")[0] ?? "")}" type="${xml(scenario.error.code)}">${xml(scenario.error.message)}</error>\n    </testcase>`,
          ];
    const failures = scenario.trials.filter(
      (trial) => trial.status === "failed",
    ).length;
    const skipped = scenario.trials.filter(
      (trial) => trial.status === "not-reached",
    ).length;
    return `  <testsuite name="${xml(scenario.name)}" tests="${Math.max(1, scenario.trials.length)}" failures="${failures}" errors="${scenario.error === undefined ? 0 : 1}" skipped="${skipped}" time="${seconds(scenario.durationMs)}">\n${cases.join("\n")}\n  </testsuite>`;
  });
  const { summary } = report;
  // Each suite has a case per trial, or one "setup" case when it errored.
  const tests = report.scenarios.reduce(
    (sum, scenario) => sum + Math.max(1, scenario.trials.length),
    0,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="BackfillLab" tests="${tests}" failures="${summary.failedTrials}" errors="${summary.errored}" skipped="${summary.notReachedTrials}" time="${seconds(report.durationMs)}">
${suites.join("\n")}
</testsuites>
`;
}

function testCase(scenario: string, trial: TrialReport, file: string): string {
  const open = `    <testcase name="${xml(trial.id)}" classname="${xml(scenario)}" file="${xml(file)}" time="${seconds(trial.execution.durationMs)}">`;
  if (trial.status === "not-reached") {
    return `${open}\n      <skipped message="${xml(describeTrial(trial))}"/>\n    </testcase>`;
  }
  if (trial.passed) {
    return `${open}</testcase>`;
  }
  const details = [
    describeTrial(trial),
    ...trial.failures.map((failure) => `- ${failure.message}`),
    ...(trial.state?.tables ?? []).map((table) => `  ${describeTable(table)}`),
    `Reproduce: ${trial.reproduce}`,
  ].join("\n");
  const lastAttempt = trial.execution.attempts.at(-1);
  const output = lastAttempt?.stderr ?? "";
  return `${open}
      <failure message="${xml(trial.failures[0]?.message ?? "failed")}" type="${xml(trial.failures[0]?.check ?? "failure")}">${xml(details)}</failure>${output === "" ? "" : `\n      <system-err>${xml(output)}</system-err>`}
    </testcase>`;
}

function seconds(ms: number): string {
  return (ms / 1000).toFixed(3);
}

/** Escapes text for XML content and attributes, dropping characters XML 1.0 forbids. */
function xml(text: string): string {
  return (
    text
      // Control characters other than tab, newline and carriage return, and
      // the two noncharacters XML 1.0 forbids.
      // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point.
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
  );
}
