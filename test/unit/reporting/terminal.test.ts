import { describe, expect, it } from "vitest";
import { renderTerminal } from "../../../src/reporting/terminal.ts";
import {
  attempt,
  divergedTrial,
  erroredScenario,
  faultTrial,
  notReachedTrial,
  report,
  scenario,
  trial,
} from "../../support/results.ts";

const plain = { color: false } as const;

describe("renderTerminal", () => {
  it("shows a passing run compactly", () => {
    expect(renderTerminal(report(scenario()), plain)).toBe(
      [
        "BackfillLab 1.2.3 · seed 42 · PostgreSQL 18.7",
        "",
        "✓ PASS  prices  backfills/prices.scenario.ts · 2 trials · 2.3s",
        "    clean run, 1 fault trial: all passed",
        "",
        "PASSED  1 scenario passed · 2 trials passed · 2.5s",
        "",
      ].join("\n"),
    );
  });

  it("shows what failed, a sample row, the likely cause and how to reproduce it", () => {
    const lines = renderTerminal(
      report(scenario({ trials: [trial(), divergedTrial()] })),
      plain,
    ).split("\n");

    expect(lines).toEqual(
      expect.arrayContaining([
        "✗ FAIL  prices  backfills/prices.scenario.ts · 2 trials · 2.3s",
        "    ✓ clean    clean run: 5 commits, 34 rows written",
        "    ✗ crash@3  process killed after commit 3, 1 restart",
        "               the final state differs from the clean run in 1 table (public.products)",
        "  crash@3",
        "    public.products: 10 rows changed (10 changed differently)",
        "      id=1  changed  price: expected 125.00, got 12500.00 (originally 1.25)",
        "  Likely causes",
        "    ● Work is applied twice after a restart (crash@3)",
        "  Reproduce  backfilllab run backfills/prices.scenario.ts --seed 42 --trial crash@3",
        "FAILED  1 of 1 scenario failed · 1 of 2 trials failed · 2.5s",
      ]),
    );
    expect(lines.every((line) => line.length <= 100)).toBe(true);
  });

  it("shows the violating rows of a failed invariant and what a failed run printed", () => {
    const broken = faultTrial("crash", 2, {
      passed: false,
      failures: [
        { check: "execution", message: "failed (exit 1) after 2 attempts" },
        {
          check: "invariant",
          message: 'invariant "prices are positive" failed: 2 rows violate it',
        },
      ],
      invariants: [
        {
          name: "prices are positive",
          kind: "violations",
          status: "failed",
          message: "2 rows violate it",
          violations: 2,
          samples: [
            { id: "7", price: "-1.00" },
            { id: "8", price: null },
          ],
        },
        {
          name: "order total is unchanged",
          kind: "preserved",
          status: "failed",
          message: "the result changed",
          before: "1250.00",
          after: "1300.00",
        },
      ],
      execution: {
        outcome: "failed",
        attempts: [
          attempt({
            struck: true,
            commits: 2,
            result: { exitCode: null, signal: "SIGKILL", killed: true },
          }),
          attempt({
            attempt: 2,
            commits: 0,
            result: {
              exitCode: 1,
              stderr: "connecting…\nError: duplicate key value\n",
            },
          }),
        ],
      },
    });

    const text = renderTerminal(
      report(scenario({ trials: [trial(), broken] })),
      plain,
    );

    expect(text).toContain(
      [
        "  crash@2",
        '    invariant "prices are positive": 2 rows violate it',
        "      id=7  price=-1.00",
        "      id=8  price=NULL",
        '    invariant "order total is unchanged": the result changed',
        "      before: 1250.00",
        "      after:  1300.00",
        "    last attempt (exit 1) printed:",
        "      connecting…",
        "      Error: duplicate key value",
      ].join("\n"),
    );
  });

  it("colors only when asked to", () => {
    const failing = report(scenario({ trials: [trial(), divergedTrial()] }));

    expect(renderTerminal(failing, plain)).not.toContain("\u001b[");
    expect(renderTerminal(failing, { color: true })).toContain(
      "\u001b[31m\u001b[1m✗ FAIL\u001b[22m\u001b[39m",
    );
  });

  it("shows why a scenario could not be tested, and counts it as failed", () => {
    const lines = renderTerminal(report(erroredScenario()), plain).split("\n");

    expect(lines).toEqual(
      expect.arrayContaining([
        "✗ FAIL  prices  backfills/prices.scenario.ts · 0 trials · 2.3s",
        '    seed step seed.sql failed: relation "missing" does not exist',
        "FAILED  1 of 1 scenario failed · 0 trials passed · 2.5s",
      ]),
    );
  });

  it("counts faults that were never reached apart from passes", () => {
    const text = renderTerminal(
      report(scenario({ trials: [trial(), notReachedTrial("crash", 9)] })),
      plain,
    );

    expect(text).toContain(
      "    clean run, 1 fault trial: no failures, 1 not reached (crash@9)",
    );
    expect(text).toContain(
      "PASSED  1 scenario passed · 1 of 2 trials passed, 1 not reached · 2.5s",
    );
  });

  it("lists every trial when verbose, and exclusions even without it", () => {
    const verbose = report(
      scenario({
        comparison: {
          tables: [],
          exclusions: [
            {
              table: "public.products",
              column: "updated_at",
              reason: "nondeterministic",
            },
          ],
          ignoredTables: [],
          unmatched: [],
        },
      }),
    );
    const text = renderTerminal(verbose, { color: false, verbose: true });
    const compact = renderTerminal(verbose, plain);

    expect(text).toContain("    ✓ crash@3  process killed after commit 3");
    expect(text).toContain(
      "  not compared: public.products.updated_at (nondeterministic)",
    );
    expect(compact).not.toContain("    ✓ crash@3");
    expect(compact).toContain(
      "  not compared: public.products.updated_at (nondeterministic)",
    );
  });

  it("shows the statement a fault struck on in failing trial details", () => {
    const timedOut = faultTrial("statement-timeout", 2, {
      passed: false,
      failures: [{ check: "state", message: "differs" }],
      fault: {
        kind: "statement-timeout",
        commit: 2,
        struck: true,
        atMs: 40,
        trigger: "UPDATE products SET price = price * 100 WHERE id = ANY($1)",
      },
    });

    const text = renderTerminal(
      report(scenario({ trials: [trial(), timedOut] })),
      plain,
    );

    expect(text).toContain(
      [
        "  statement-timeout@2",
        "    fault struck on:",
        "      UPDATE products SET price = price * 100 WHERE id = ANY($1)",
      ].join("\n"),
    );
  });

  it("shows observed server and application errors and invariant errors", () => {
    const failed = trial({
      id: "concurrent",
      kind: "concurrent",
      passed: false,
      failures: [{ check: "execution", message: "application workload error" }],
      invariants: [
        {
          name: "broken check",
          kind: "assert",
          status: "error",
          message: "must return one row with one boolean column",
        },
      ],
      observations: {
        ...trial().observations,
        errors: [{ code: "57014", message: "statement timeout", count: 1 }],
        workload: {
          statements: 3,
          failedStatements: 1,
          errors: [{ code: "55P03", message: "lock timeout", count: 1 }],
        },
      },
    });

    const text = renderTerminal(
      report(scenario({ trials: [trial(), failed] })),
      plain,
    );

    expect(text).toContain(
      [
        '    invariant "broken check": must return one row with one boolean column',
        "    observed:",
        "      1× 57014: statement timeout",
        "      application: 1× 55P03: lock timeout",
      ].join("\n"),
    );
  });

  it("details only the first three failing trials", () => {
    const many = report(
      scenario({
        trials: [
          trial(),
          ...[1, 2, 3, 4, 5].map((commit) => ({
            ...divergedTrial(),
            id: `crash@${commit}`,
          })),
        ],
      }),
    );

    const lines = renderTerminal(many, plain).split("\n");

    expect(lines).toContain("  crash@3");
    expect(lines).not.toContain("  crash@4");
    expect(lines).toContain(
      "    … 2 more failing trials: details in the HTML or JSON report (--html, --json).",
    );
  });
});
