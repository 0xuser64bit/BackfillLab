import { describe, expect, it } from "vitest";
import { escapeHtml, renderHtml } from "../../../src/reporting/html.ts";
import {
  attempt,
  DIVERGED_PRODUCTS,
  divergedTrial,
  erroredScenario,
  faultTrial,
  notReachedTrial,
  report,
  scenario,
  trial,
} from "../../support/results.ts";

const failing = () => report(scenario({ trials: [trial(), divergedTrial()] }));

/** Markup that must never reach the page unescaped; `n` names its field. */
const field = (n: number) => `<b data-x="F${n}">`;
const escapedField = (n: number) => `&lt;b data-x=&quot;F${n}&quot;&gt;`;

describe("renderHtml", () => {
  it("is one self-contained document", () => {
    const html = renderHtml(failing());

    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).not.toMatch(/<link\b|\ssrc=/i);
    expect(html).not.toMatch(/(src|href)=["']?(https?:)?\/\//);
    expect(html).not.toMatch(/@import|url\(/);
    expect(html).toContain("<title>BackfillLab report: failed</title>");
  });

  it("states the verdict and shows the failing row beside the clean run's", () => {
    const html = renderHtml(failing());

    expect(html).toContain("Unsafe under interruption");
    expect(html).toContain('<span class="pill fail">failed</span>');
    expect(html).toContain(
      '<td><code>125.00</code></td><td class="actual"><code>12500.00</code></td><td><code>1.25</code></td>',
    );
    expect(html).toContain("Work is applied twice after a restart");
    expect(renderHtml(report(scenario()))).toContain("Safe to resume");
  });

  it("counts faults that were never reached apart from passes", () => {
    const html = renderHtml(
      report(scenario({ trials: [trial(), notReachedTrial()] })),
    );

    expect(html).toContain(
      "<div><dt>Trials</dt><dd>1/2<small>passed</small></dd></div>",
    );
    expect(html).toContain(
      "<div><dt>Not reached</dt><dd>1<small>fault never struck</small></dd></div>",
    );
    expect(html).toContain('<span class="pill skip">not reached</span>');
  });

  it("shows and escapes the statement a fault struck on", () => {
    const html = renderHtml(
      report(
        scenario({
          trials: [
            trial(),
            faultTrial("statement-timeout", 2, {
              passed: false,
              failures: [{ check: "state", message: "differs" }],
              fault: {
                kind: "statement-timeout",
                commit: 2,
                struck: true,
                atMs: 40,
                trigger: `UPDATE t SET a = ${field(1)}`,
              },
            }),
          ],
        }),
      ),
    );

    expect(html).toContain(
      `<p class="fault-trigger">Fault struck on <code>UPDATE t SET a = ${escapedField(1)}</code></p>`,
    );
    expect(html).not.toMatch(/<b data-x/);
  });

  it("shows why a scenario could not be tested", () => {
    const html = renderHtml(report(erroredScenario()));

    expect(html).toContain('<span class="pill error">error</span>');
    expect(html).toContain(
      "<strong>Could not test this scenario</strong><pre>seed step seed.sql failed: relation &quot;missing&quot; does not exist</pre><small>SCENARIO_SETUP_FAILED</small>",
    );
  });

  it("collapses passing scenarios when only failing trials are shown", () => {
    const html = renderHtml(
      report(
        scenario(),
        scenario({ name: "other", trials: [trial(), divergedTrial()] }),
      ),
    );

    expect(html).toContain('<section class="scenario passed" id="prices">');
    expect(html).toContain('<section class="scenario failed" id="other">');
    expect(html).toContain('<p class="all-passed">2 trials passed.</p>');
    expect(html).toContain('<input type="checkbox" id="only-failing" checked>');
  });

  it("links to each scenario and can expand every details section at once", () => {
    const html = renderHtml(
      report(
        scenario(),
        scenario({ name: "other", trials: [trial(), divergedTrial()] }),
      ),
    );

    expect(html).toContain('<nav class="scenario-nav" aria-label="Scenarios">');
    expect(html).toContain(
      '<a class="scenario-chip pass" href="#prices"><i aria-hidden="true"></i>prices</a>',
    );
    expect(html).toContain(
      '<a class="scenario-chip fail" href="#other"><i aria-hidden="true"></i>other</a>',
    );
    expect(html).toContain('id="toggle-details"');
    expect(html).toContain('querySelectorAll("details")');
  });

  it("announces copy results and defines a print layout", () => {
    const html = renderHtml(failing());

    expect(html).toContain(
      '<span class="sr-only" role="status" aria-live="polite" id="copy-status"></span>',
    );
    expect(html).toContain("@media print");
    expect(html).toContain("Code selected; copy it with your keyboard");
  });

  it("keeps the expand-all control in sync with the details it toggles", () => {
    const html = renderHtml(failing());

    expect(html).toContain(
      'document.querySelectorAll("details").forEach(function(d){d.addEventListener("toggle",syncToggle)})',
    );
  });

  it("makes horizontally scrollable diff tables reachable by keyboard", () => {
    const html = renderHtml(failing());

    expect(html).toContain('class="table-scroll" tabindex="0" role="region"');
    expect(html).toContain("Diff table; scrolls horizontally");
  });

  it("gives hint trial links a touch-sized target", () => {
    const html = renderHtml(failing());

    expect(html).toMatch(/\.hint \.trials a\{[^}]*min-height:24px/);
  });

  it("stores the stable copy label before any clipboard result settles", () => {
    const html = renderHtml(failing());

    expect(html).toContain(
      'if(!b.getAttribute("data-label")){b.setAttribute("data-label",b.textContent)}',
    );
    expect(html).toContain("clearTimeout(timers.get(b))");
  });

  it("does not let a prior announcement overwrite a newer one", () => {
    const html = renderHtml(failing());

    expect(html).toContain("clearTimeout(announcementTimer)");
  });

  it("keeps fragment targets unique when scenario names collide", () => {
    const html = renderHtml(
      report(scenario({ name: "A B" }), scenario({ name: "A-B" })),
    );
    const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
    const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);

    expect(ids).toContain("a-b");
    expect(ids).toContain("a-b-2");
    expect(duplicates).toEqual([]);
  });

  it("exposes the expand-all state to assistive technology", () => {
    const html = renderHtml(failing());

    expect(html).toContain(
      '<button type="button" class="toggle-details" id="toggle-details" aria-expanded="false">Expand all</button>',
    );
  });

  it("keeps scenario navigation targets touch-sized when they wrap", () => {
    const html = renderHtml(failing());

    expect(html).toMatch(/\.scenario-chip\{[^}]*min-height:24px/);
    expect(html).toMatch(
      /\.scenario-chip\{border-bottom:0;padding:3px 0;min-height:24px/,
    );
  });

  it("contains wide diff tables without overflowing narrow screens", () => {
    const html = renderHtml(failing());

    expect(html).toMatch(/\.invariants li\{min-width:0\}/);
    expect(html).toMatch(
      /\.table-scroll\{overflow-x:auto;min-width:0;max-width:100%/,
    );
  });

  it("places one mark per fault trial on the commit grid", () => {
    const html = renderHtml(
      report(
        scenario({
          trials: [
            trial(),
            divergedTrial(),
            notReachedTrial("lock-timeout", 4),
          ],
        }),
      ),
    );

    expect(html).toContain('class="fault-matrix" style="--commits:5"');
    expect(html).toMatch(
      /class="mark fail" href="#prices-crash@3" title="crash@3: failed" aria-label="crash@3: failed"/,
    );
    expect(html).toMatch(
      /class="mark skipped" href="#prices-lock-timeout@4" title="lock-timeout@4: not reached" aria-label="lock-timeout@4: not reached"/,
    );
  });

  it("escapes every value that comes from scenarios, backfills and databases", () => {
    const difference = DIVERGED_PRODUCTS.difference;
    if (difference === undefined) {
      throw new Error("fixture has no difference");
    }
    const hostile = faultTrial("crash", 3, {
      id: `crash@3${field(1)}`,
      passed: false,
      failures: [{ check: "state", message: field(2) }],
      state: {
        matches: false,
        tables: [
          {
            ...DIVERGED_PRODUCTS,
            table: field(3),
            unreadable: field(4),
            difference: {
              ...difference,
              samples: [
                {
                  kind: "changed",
                  key: field(5),
                  cause: "diverged",
                  columns: [
                    {
                      column: field(6),
                      expected: field(7),
                      actual: field(8),
                      original: field(9),
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      stateSkipped: field(10),
      invariants: [
        {
          name: field(11),
          kind: "violations",
          status: "failed",
          message: field(12),
          samples: [{ [field(13)]: field(14) }],
        },
        {
          name: "preserved",
          kind: "preserved",
          status: "failed",
          before: field(15),
          after: field(16),
        },
      ],
      execution: {
        attempts: [
          attempt({ result: { stderr: field(17) } }),
          attempt({ attempt: 2, result: { stdout: field(18) } }),
        ],
      },
      observations: {
        ...trial().observations,
        errors: [{ code: field(19), message: field(20), count: 1 }],
        blockingLocks: [{ tag: "ALTER TABLE", sql: field(21) }],
      },
    });
    const html = renderHtml(
      report(
        scenario({
          name: field(22),
          description: field(23),
          file: `/work/${field(24)}.scenario.ts`,
          notes: [field(25)],
          comparison: {
            tables: [
              {
                name: field(26),
                schema: "public",
                table: "t",
                columns: [field(27)],
                types: ["text"],
                primaryKey: [],
                partitioned: false,
                comparedColumns: [field(27)],
                nullnessColumns: [],
              },
            ],
            exclusions: [
              {
                table: field(28),
                column: field(29),
                reason: "nondeterministic",
                detail: field(30),
              },
            ],
            ignoredTables: [],
            unmatched: [],
          },
          trials: [trial(), hostile],
        }),
        erroredScenario({
          name: "broken",
          error: { code: field(31), message: field(32) },
        }),
      ),
    );

    expect(html).not.toMatch(/<b data-x/);
    const missing = Array.from({ length: 32 }, (_, index) => index + 1).filter(
      (n) => !html.includes(escapedField(n)),
    );
    expect(missing).toEqual([]);
    // The one place user data lands in an attribute: copy-to-clipboard.
    expect(html).toContain(
      `data-copy="backfilllab run &#39;${escapedField(24)}.scenario.ts&#39; --seed 42 --trial &#39;crash@3${escapedField(1)}&#39;"`,
    );
  });
});

describe("escapeHtml", () => {
  it("escapes markup and both kinds of quotes", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});
