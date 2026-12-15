import {
  describeSample,
  describeTable,
  describeTrial,
  formatDuration,
  plural,
} from "./format.ts";
import type { RunReport } from "./report.ts";

/**
 * Renders a short Markdown summary, for CI job summaries and pull request
 * comments: the verdict, a table of scenarios, and what failed.
 */
export function renderMarkdown(report: RunReport): string {
  const { summary } = report;
  const lines = [
    `## ${report.passed ? "✅ BackfillLab: safe to resume" : "❌ BackfillLab: unsafe under interruption"}`,
    "",
    `${plural(summary.scenarios, "scenario")} · ${summary.trials - summary.failedTrials - summary.notReachedTrials}/${summary.trials} trials passed${summary.notReachedTrials > 0 ? ` (${summary.notReachedTrials} not reached)` : ""} · seed \`${report.seed}\` · ${formatDuration(report.durationMs)}`,
    "",
    "| Scenario | Result | Trials | Time |",
    "| --- | --- | --- | --- |",
    ...report.scenarios.map((scenario) => {
      const failed = scenario.trials.filter((trial) => !trial.passed).length;
      const result =
        scenario.error !== undefined
          ? "⚠️ error"
          : scenario.passed
            ? "✅ passed"
            : `❌ ${failed} failed`;
      return `| ${cell(scenario.name)} | ${result} | ${scenario.trials.length} | ${formatDuration(scenario.durationMs)} |`;
    }),
  ];

  for (const scenario of report.scenarios) {
    if (scenario.passed) {
      continue;
    }
    lines.push("", `### ${scenario.name}`, "");
    if (scenario.error !== undefined) {
      lines.push("```text", scenario.error.message, "```");
      continue;
    }
    for (const trial of scenario.trials.filter(
      (candidate) => !candidate.passed,
    )) {
      lines.push(`- **\`${trial.id}\`** — ${describeTrial(trial)}`);
      for (const failure of trial.failures) {
        lines.push(`  - ${failure.message}`);
      }
      for (const table of trial.state?.tables ?? []) {
        const sample = table.difference?.samples[0];
        lines.push(
          `  - ${describeTable(table)}${sample === undefined ? "" : `, e.g. \`${describeSample(sample)}\``}`,
        );
      }
    }
    for (const hint of scenario.hints) {
      lines.push("", `> **${hint.title}.** ${hint.detail}`);
    }
    const first = scenario.trials.find((trial) => !trial.passed);
    if (first !== undefined) {
      lines.push("", "Reproduce locally:", "", "```sh", first.reproduce, "```");
    }
  }
  return `${lines.join("\n")}\n`;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|");
}
