import { randomInt } from "node:crypto";
import { appendFile, mkdir, stat, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { type Command, InvalidArgumentError, Option } from "commander";
import { runAll } from "../../engine/run.ts";
import { renderHtml } from "../../reporting/html.ts";
import { renderJUnit } from "../../reporting/junit.ts";
import { renderMarkdown } from "../../reporting/markdown.ts";
import {
  buildReport,
  displayPath,
  type RunReport,
} from "../../reporting/report.ts";
import { renderTerminal } from "../../reporting/terminal.ts";
import { discoverScenarioFiles, loadScenario } from "../../scenario/load.ts";
import type { Scenario } from "../../scenario/scenario.ts";
import { BackfillLabError, ExitCode } from "../../shared/errors.ts";
import { MAX_SEED, parseSeed } from "../../shared/random.ts";
import type { ProgramContext } from "../program.ts";
import { createLinePrefixer, createProgress } from "../progress.ts";

interface RunCommandOptions {
  readonly seed?: number;
  readonly trials?: number;
  readonly exhaustive?: boolean;
  readonly trial?: readonly string[];
  readonly parallel?: number;
  readonly image?: string;
  readonly bail?: boolean;
  readonly json?: string;
  readonly html?: string;
  readonly junit?: string;
  readonly markdown?: string;
  readonly verbose?: boolean;
  readonly color: boolean;
}

export function registerRunCommand(
  program: Command,
  context: ProgramContext,
): void {
  program
    .command("run")
    .description(
      "Run scenarios: interrupt the backfill at every kind of commit boundary and verify the result.",
    )
    .argument(
      "[scenarios...]",
      "scenario files or directories (default: every *.scenario.ts below the current directory)",
    )
    .option(
      "--seed <seed>",
      "seed for data generation and fault selection (default: random, printed in the report)",
      integer("seed", 0, MAX_SEED, parseSeed),
    )
    .option(
      "--trials <count>",
      "fault trials per scenario (overrides faults.trials)",
      integer("trials", 0, 1000),
    )
    .option("--exhaustive", "inject every fault kind at every commit")
    .option(
      "--trial <id...>",
      "run only these trials, for example crash@3 rerun (the clean run always runs)",
    )
    .option(
      "--parallel <count>",
      "trials to run at the same time",
      integer("parallel", 1, 32),
    )
    .option("--image <image>", "PostgreSQL Docker image for every scenario")
    .option("--bail", "stop after the first scenario that fails")
    .option("--json <file>", 'write a JSON report ("-" for stdout)')
    .option("--html <file>", "write a self-contained HTML report")
    .option("--junit <file>", "write JUnit XML for CI test reporting")
    .option("--markdown <file>", "write a Markdown summary")
    .option("--verbose", "show every trial and stream backfill output")
    .addOption(new Option("--no-color", "disable colors"))
    .action(async (files: string[], options: RunCommandOptions) => {
      await runCommand(files, options, context);
    });
}

async function runCommand(
  files: readonly string[],
  options: RunCommandOptions,
  context: ProgramContext,
): Promise<void> {
  const { output } = context;
  const toStdout = [
    options.json,
    options.html,
    options.junit,
    options.markdown,
  ].filter((file) => file === "-");
  if (toStdout.length > 1) {
    throw new BackfillLabError(
      'Only one report can be written to stdout ("-"); write the others to files.',
      { code: "RUN_STDOUT_CONFLICT", exitCode: ExitCode.Usage },
    );
  }
  const scenarios = await loadScenarios(files, context.cwd);
  const seed = options.seed ?? randomInt(0, 1_000_000);
  // A report on stdout must stay parseable: everything else goes to stderr.
  const write = toStdout.length > 0 ? output.writeErr : output.writeOut;
  const progress = createProgress({
    write: output.writeErr,
    interactive: context.interactive,
  });
  const backfillOutput = createLinePrefixer((text) => {
    progress.clear();
    output.writeErr(text);
  });
  const startedAt = context.now();
  const started = performance.now();

  let outcome: Awaited<ReturnType<typeof runAll>>;
  try {
    outcome = await runAll({
      scenarios,
      seed,
      environment: context.environment.variables,
      parallelism:
        options.parallel ?? Math.max(1, Math.min(4, availableParallelism())),
      ...(options.trials === undefined ? {} : { trialBudget: options.trials }),
      ...(options.exhaustive === true ? { exhaustive: true } : {}),
      ...(options.trial === undefined ? {} : { only: options.trial }),
      ...(options.image === undefined ? {} : { image: options.image }),
      ...(options.bail === true ? { bail: true } : {}),
      startServer: context.startServer,
      onEvent: progress.onEvent,
      ...(options.verbose === true
        ? {
            onOutput: (trial, stream, text) => {
              backfillOutput.write(`${trial} ${stream}`, text);
            },
          }
        : {}),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
  } catch (error) {
    if (context.signal?.aborted === true) {
      throw new BackfillLabError(
        "Interrupted. Every disposable database and container was removed.",
        { code: "RUN_INTERRUPTED", exitCode: ExitCode.Interrupted },
      );
    }
    throw error;
  } finally {
    backfillOutput.flush();
    progress.clear();
  }

  const report = buildReport({
    results: outcome.results,
    version: context.version,
    seed,
    startedAt,
    durationMs: Math.round(performance.now() - started),
    postgres: outcome.servers,
    cwd: context.cwd,
  });
  write(
    renderTerminal(report, {
      color: options.color && context.color,
      verbose: options.verbose === true,
    }),
  );
  await writeReports(report, options, context);

  if (!report.passed) {
    const { summary } = report;
    throw new BackfillLabError(
      `${summary.failed + summary.errored} of ${summary.scenarios} ${summary.scenarios === 1 ? "scenario" : "scenarios"} failed.`,
      // The report above already says what failed.
      { code: "RUN_FAILED", alreadyReported: true },
    );
  }
}

async function writeReports(
  report: RunReport,
  options: RunCommandOptions,
  context: ProgramContext,
): Promise<void> {
  const outputs: [string, string | undefined, () => string][] = [
    ["JSON report", options.json, () => `${JSON.stringify(report, null, 2)}\n`],
    ["HTML report", options.html, () => renderHtml(report)],
    ["JUnit report", options.junit, () => renderJUnit(report)],
    ["Markdown summary", options.markdown, () => renderMarkdown(report)],
  ];
  // Write every report that can be written, then report the ones that
  // could not: one unwritable path should not cost the others.
  const failures: string[] = [];
  const attempt = async (
    what: string,
    target: string,
    task: () => Promise<void>,
  ) => {
    try {
      await task();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failures.push(
        `the ${what} to ${displayPath(context.cwd, target)} (${reason})`,
      );
    }
  };
  for (const [what, file, render] of outputs) {
    if (file === undefined) {
      continue;
    }
    if (file === "-") {
      context.output.writeOut(render());
      continue;
    }
    const target = path.resolve(context.cwd, file);
    await attempt(what, target, async () => {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, render());
      context.output.writeErr(`Wrote ${displayPath(context.cwd, target)}\n`);
    });
  }
  const summary = context.environment.stepSummary;
  if (summary !== undefined) {
    await attempt("GitHub job summary", summary, () =>
      appendFile(summary, renderMarkdown(report)),
    );
  }
  if (failures.length > 0) {
    throw new BackfillLabError(`Could not write ${failures.join("; ")}.`, {
      code: "RUN_REPORT_FAILED",
    });
  }
}

/** Loads the named scenario files and directories, or discovers them. */
async function loadScenarios(
  arguments_: readonly string[],
  cwd: string,
): Promise<Scenario[]> {
  const files: string[] = [];
  if (arguments_.length === 0) {
    files.push(...(await discoverScenarioFiles(cwd)));
  }
  for (const argument of arguments_) {
    const absolute = path.resolve(cwd, argument);
    const isDirectory = await stat(absolute).then(
      (entry) => entry.isDirectory(),
      () => false,
    );
    if (isDirectory) {
      const found = await discoverScenarioFiles(absolute);
      if (found.length === 0) {
        throw new BackfillLabError(`No *.scenario.ts files in ${argument}.`, {
          code: "RUN_NO_SCENARIOS",
          exitCode: ExitCode.Usage,
        });
      }
      files.push(...found.map((file) => path.join(absolute, file)));
    } else {
      files.push(absolute);
    }
  }
  if (files.length === 0) {
    throw new BackfillLabError(
      "No scenarios found: no *.scenario.ts files below the current directory. Create one with `backfilllab init`.",
      { code: "RUN_NO_SCENARIOS", exitCode: ExitCode.Usage },
    );
  }

  const scenarios: Scenario[] = [];
  for (const file of [
    ...new Set(files.map((file) => path.resolve(cwd, file))),
  ]) {
    scenarios.push(await loadScenario(file, cwd));
  }
  const names = new Map<string, string>();
  for (const scenario of scenarios) {
    const other = names.get(scenario.name);
    if (other !== undefined) {
      throw new BackfillLabError(
        `Two scenarios are named "${scenario.name}" (${other} and ${scenario.file}). Give one a different name.`,
        { code: "RUN_DUPLICATE_SCENARIO", exitCode: ExitCode.Usage },
      );
    }
    names.set(scenario.name, scenario.file);
  }
  return scenarios;
}

/** A Commander parser for an integer option within bounds. */
function integer(
  name: string,
  min: number,
  max: number,
  parse: (text: string) => number | undefined = (text) =>
    /^\d+$/.test(text) ? Number(text) : undefined,
): (text: string) => number {
  return (text) => {
    const value = parse(text);
    if (value === undefined || value < min || value > max) {
      throw new InvalidArgumentError(
        `${name} must be a whole number from ${min} to ${max}.`,
      );
    }
    return value;
  };
}
