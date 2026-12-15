import { describe, expect, it } from "vitest";
import { renderJUnit } from "../../../src/reporting/junit.ts";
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

const failing = () => scenario({ trials: [trial(), divergedTrial()] });

describe("renderJUnit", () => {
  it("has one suite per scenario and one case per trial", () => {
    const xml = renderJUnit(report(failing()));

    expect(xml).toContain(
      '<testsuites name="BackfillLab" tests="2" failures="1" errors="0" skipped="0" time="2.500">',
    );
    expect(xml).toContain(
      '<testsuite name="prices" tests="2" failures="1" errors="0" skipped="0" time="2.300">',
    );
    expect(xml).toContain(
      '<testcase name="clean" classname="prices" file="backfills/prices.scenario.ts" time="0.150"></testcase>',
    );
    expect(xml).toContain(
      '<failure message="the final state differs from the clean run in 1 table (public.products)" type="state">',
    );
    expect(xml).toContain(
      "Reproduce: backfilllab run backfills/prices.scenario.ts --seed 42 --trial crash@3",
    );
  });

  it("reports unreached faults as skipped", () => {
    const xml = renderJUnit(
      report(scenario({ trials: [trial(), notReachedTrial("crash", 9)] })),
    );

    expect(xml).toContain(
      '<testsuites name="BackfillLab" tests="2" failures="0" errors="0" skipped="1"',
    );
    expect(xml).toContain(
      '<testsuite name="prices" tests="2" failures="0" errors="0" skipped="1"',
    );
    expect(xml).toContain(
      '<skipped message="process killed after commit 9: never reached (the backfill made 5 commits)"/>',
    );
  });

  it("reports a scenario that could not run as one errored case", () => {
    const xml = renderJUnit(report(erroredScenario()));

    expect(xml).toContain(
      '<testsuite name="prices" tests="1" failures="0" errors="1" skipped="0"',
    );
    expect(xml).toContain(
      '<testcase name="setup" classname="prices" file="backfills/prices.scenario.ts" time="0">',
    );
    expect(xml).toContain(
      '<error message="seed step seed.sql failed: relation &quot;missing&quot; does not exist" type="SCENARIO_SETUP_FAILED">',
    );
  });

  it("totals the cases of every suite", () => {
    const xml = renderJUnit(
      report(erroredScenario({ name: "broken" }), failing()),
    );

    expect(xml).toContain(
      '<testsuites name="BackfillLab" tests="3" failures="1" errors="1" skipped="0"',
    );
    expect(xml.match(/<testcase /g)).toHaveLength(3);
  });

  it("removes characters XML cannot hold and escapes the rest, in attributes and text", () => {
    const xml = renderJUnit(
      report(
        scenario({
          name: 'a & "b" <c>\u0001\uFFFE',
          trials: [
            trial(),
            faultTrial("crash", 3, {
              passed: false,
              failures: [{ check: "execution", message: "failed (exit 1)" }],
              execution: {
                attempts: [
                  attempt({
                    result: { exitCode: 1, stderr: "x < y && \u001bz\uFFFF" },
                  }),
                ],
              },
            }),
          ],
        }),
      ),
    );

    expect(xml).toContain('name="a &amp; &quot;b&quot; &lt;c&gt;"');
    expect(xml).toContain("<system-err>x &lt; y &amp;&amp; z</system-err>");
    for (const forbidden of ["\u0001", "\u001b", "\uFFFE", "\uFFFF"]) {
      expect(xml).not.toContain(forbidden);
    }
  });
});
