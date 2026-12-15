import { describe, expect, it } from "vitest";
import { renderMarkdown } from "../../../src/reporting/markdown.ts";
import {
  divergedTrial,
  erroredScenario,
  notReachedTrial,
  report,
  scenario,
  trial,
} from "../../support/results.ts";

describe("renderMarkdown", () => {
  it("summarizes a passing run in a table", () => {
    expect(renderMarkdown(report(scenario()))).toBe(
      [
        "## ✅ BackfillLab: safe to resume",
        "",
        "1 scenario · 2/2 trials passed · seed `42` · 2.5s",
        "",
        "| Scenario | Result | Trials | Time |",
        "| --- | --- | --- | --- |",
        "| prices | ✅ passed | 2 | 2.3s |",
        "",
      ].join("\n"),
    );
  });

  it("counts faults that were never reached apart from passes", () => {
    expect(
      renderMarkdown(
        report(scenario({ trials: [trial(), notReachedTrial()] })),
      ),
    ).toContain("1 scenario · 1/2 trials passed (1 not reached) · seed `42`");
  });

  it("lists failing trials with a sample, the likely cause and a reproduce command", () => {
    const markdown = renderMarkdown(
      report(scenario({ trials: [trial(), divergedTrial()] })),
    );

    expect(markdown).toContain("## ❌ BackfillLab: unsafe under interruption");
    expect(markdown).toContain("| prices | ❌ 1 failed | 2 | 2.3s |");
    expect(markdown).toContain(
      "- **`crash@3`** — process killed after commit 3, 1 restart",
    );
    expect(markdown).toContain(
      "  - public.products: 10 rows changed (10 changed differently), e.g. `id=1  changed  price: expected 125.00, got 12500.00 (originally 1.25)`",
    );
    expect(markdown).toContain("> **Work is applied twice after a restart.**");
    expect(markdown).toContain(
      "```sh\nbackfilllab run backfills/prices.scenario.ts --seed 42 --trial crash@3\n```",
    );
  });

  it("keeps table cells intact and shows scenario errors", () => {
    const markdown = renderMarkdown(report(erroredScenario({ name: "a|b" })));

    expect(markdown).toContain("| a\\|b | ⚠️ error | 0 |");
    expect(markdown).toContain(
      '```text\nseed step seed.sql failed: relation "missing" does not exist\n```',
    );
  });
});
