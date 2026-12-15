import type { Client } from "pg";
import { describe, expect, it, onTestFinished } from "vitest";
import type { DatabaseManager } from "../../../src/database/manager.ts";
import { compareWithBaseline } from "../../../src/verification/compare.ts";
import {
  type ComparedTable,
  type ComparisonPlan,
  diffTable,
  fingerprintTables,
  listTables,
  planComparison,
  prepareVerificationSession,
} from "../../../src/verification/snapshot.ts";
import { createTestDatabaseManager } from "../../support/postgres-server.ts";

/** A fresh database holding `sql`, with an open application connection. */
async function database(
  manager: DatabaseManager,
  sql: string,
): Promise<Client> {
  const created = await manager.createDatabase("trial");
  const client = await manager.connect(created, "app");
  onTestFinished(() => client.end());
  await client.query(sql);
  return client;
}

function table(plan: ComparisonPlan, name: string): ComparedTable {
  const found = plan.tables.find((candidate) => candidate.name === name);
  if (found === undefined) {
    throw new Error(`${name} is not in the comparison plan`);
  }
  return found;
}

const NO_SETTINGS = { ignoreTables: [], ignoreColumns: {} };

const PRODUCTS = `
  CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL, price numeric(10, 2));
  INSERT INTO products VALUES (1, 'pen', 1.50), (2, 'ink', 7.00), (3, 'pad', 3.25);
`;

describe("listTables", () => {
  it("lists user tables with ordered columns and primary keys, and nothing else", async () => {
    const manager = await createTestDatabaseManager();
    const client = await database(
      manager,
      `CREATE SCHEMA billing;
       CREATE TABLE billing.lines (invoice integer, line integer, amount numeric,
                                   PRIMARY KEY (line, invoice));
       CREATE TABLE events (payload jsonb, at timestamptz);
       ALTER TABLE events ADD COLUMN gone integer;
       ALTER TABLE events DROP COLUMN gone;
       CREATE TABLE measurements (day date NOT NULL, value integer) PARTITION BY RANGE (day);
       CREATE TABLE measurements_2026 PARTITION OF measurements
         FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
       CREATE VIEW recent AS SELECT * FROM events;
       CREATE MATERIALIZED VIEW counted AS SELECT count(*) FROM events;
       CREATE SEQUENCE counter;
       CREATE TEMP TABLE scratch (x integer);
       CREATE TABLE tagged (id integer, label varchar(20),
                            PRIMARY KEY (id) INCLUDE (label));`,
    );

    expect(await listTables(client)).toEqual([
      {
        name: "billing.lines",
        schema: "billing",
        table: "lines",
        columns: ["invoice", "line", "amount"],
        types: ["integer", "integer", "numeric"],
        primaryKey: ["line", "invoice"],
        partitioned: false,
      },
      {
        name: "public.events",
        schema: "public",
        table: "events",
        columns: ["payload", "at"],
        types: ["jsonb", "timestamp with time zone"],
        primaryKey: [],
        partitioned: false,
      },
      {
        name: "public.measurements",
        schema: "public",
        table: "measurements",
        columns: ["day", "value"],
        types: ["date", "integer"],
        primaryKey: [],
        partitioned: true,
      },
      {
        name: "public.tagged",
        schema: "public",
        table: "tagged",
        columns: ["id", "label"],
        types: ["integer", "character varying(20)"],
        primaryKey: ["id"],
        partitioned: false,
      },
    ]);
  });
});

describe("planComparison", () => {
  it("compares every column of every table when nothing is configured or calibrated", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(manager, PRODUCTS);

    const plan = await planComparison(baseline, undefined, NO_SETTINGS);

    expect(plan.exclusions).toEqual([]);
    expect(table(plan, "public.products").comparedColumns).toEqual([
      "id",
      "name",
      "price",
    ]);
  });

  it("leaves out configured tables and columns", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(
      manager,
      `${PRODUCTS} CREATE TABLE audit_log (entry text);`,
    );

    const plan = await planComparison(baseline, undefined, {
      ignoreTables: ["public.audit_log"],
      ignoreColumns: { "public.products": ["price"] },
    });

    expect(plan.tables.map((compared) => compared.name)).toEqual([
      "public.products",
    ]);
    expect(table(plan, "public.products").comparedColumns).toEqual([
      "id",
      "name",
    ]);
    expect(plan.exclusions).toEqual([
      { table: "public.audit_log", reason: "configured" },
      { table: "public.products", column: "price", reason: "configured" },
    ]);
  });

  it("excludes columns that differ between two clean runs, matched by primary key", async () => {
    const manager = await createTestDatabaseManager();
    const create = `CREATE TABLE products (id integer PRIMARY KEY, price_cents integer,
                                           updated_at timestamptz, token text);`;
    const baseline = await database(
      manager,
      `${create} INSERT INTO products VALUES
         (1, 100, '2026-01-01 10:00:00+00', 'a'),
         (2, 200, '2026-01-01 10:00:00+00', 'b');`,
    );
    // Same multiset of tokens, assigned to different keys.
    const calibration = await database(
      manager,
      `${create} INSERT INTO products VALUES
         (1, 100, '2026-01-01 10:05:00+00', 'b'),
         (2, 200, '2026-01-01 10:05:00+00', 'a');`,
    );

    const plan = await planComparison(baseline, calibration, NO_SETTINGS);

    expect(table(plan, "public.products").comparedColumns).toEqual([
      "id",
      "price_cents",
    ]);
    // Their NULL-ness is the same in both runs, so it is still compared.
    expect(table(plan, "public.products").nullnessColumns).toEqual([
      "updated_at",
      "token",
    ]);
    expect(plan.exclusions).toEqual([
      {
        table: "public.products",
        column: "updated_at",
        reason: "nondeterministic",
        detail: "compared only as NULL or not NULL",
      },
      {
        table: "public.products",
        column: "token",
        reason: "nondeterministic",
        detail: "compared only as NULL or not NULL",
      },
    ]);
  });

  it("reports a configured column once, even when it also varies", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE t (id integer PRIMARY KEY, at text);";
    const baseline = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, 'x');`,
    );
    const calibration = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, 'y');`,
    );

    const plan = await planComparison(baseline, calibration, {
      ignoreTables: [],
      ignoreColumns: { "public.t": ["at"] },
    });

    expect(plan.exclusions).toEqual([
      { table: "public.t", column: "at", reason: "configured" },
    ]);
    expect(table(plan, "public.t").comparedColumns).toEqual(["id"]);
  });

  it("keeps columns that hold the same values in a different physical order", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(
      manager,
      `CREATE TABLE tags (id integer PRIMARY KEY, label text);
       CREATE TABLE notes (body text, n integer);
       INSERT INTO tags VALUES (1, 'a'), (2, 'b'), (3, 'c');
       INSERT INTO notes VALUES ('x', 1), ('y', 2), ('y', 2);`,
    );
    const calibration = await database(
      manager,
      `CREATE TABLE tags (id integer PRIMARY KEY, label text);
       CREATE TABLE notes (body text, n integer);
       INSERT INTO tags VALUES (3, 'c'), (1, 'a'), (2, 'b');
       INSERT INTO notes VALUES ('y', 2), ('x', 1), ('y', 2);`,
    );

    const plan = await planComparison(baseline, calibration, NO_SETTINGS);

    expect(plan.exclusions).toEqual([]);
  });

  it("excludes a whole table whose rows or keys differ between two clean runs", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(
      manager,
      `CREATE TABLE sampled (id integer PRIMARY KEY);
       CREATE TABLE keyed (id integer PRIMARY KEY, value integer);
       CREATE TABLE only_once (id integer);
       CREATE TABLE paired (body text, n integer);
       INSERT INTO sampled VALUES (1), (2);
       INSERT INTO keyed VALUES (10, 1), (11, 2);
       INSERT INTO paired VALUES ('x', 1), ('y', 2);`,
    );
    // `paired` holds the same values per column, paired up differently.
    const calibration = await database(
      manager,
      `CREATE TABLE sampled (id integer PRIMARY KEY);
       CREATE TABLE keyed (id integer PRIMARY KEY, value integer);
       CREATE TABLE paired (body text, n integer);
       INSERT INTO sampled VALUES (1);
       INSERT INTO keyed VALUES (20, 1), (21, 2);
       INSERT INTO paired VALUES ('x', 2), ('y', 1);`,
    );

    const plan = await planComparison(baseline, calibration, NO_SETTINGS);

    expect(plan.tables).toEqual([]);
    expect(plan.exclusions).toEqual([
      {
        table: "public.keyed",
        reason: "nondeterministic",
        detail: "primary key values differ between two clean runs (id)",
      },
      {
        table: "public.only_once",
        reason: "nondeterministic",
        detail: "the table exists in only one clean run",
      },
      {
        table: "public.paired",
        reason: "nondeterministic",
        detail: "rows differ between two clean runs",
      },
      {
        table: "public.sampled",
        reason: "nondeterministic",
        detail: "row count differs between two clean runs (2 vs 1)",
      },
    ]);
  });

  it("does not confuse NULL with an empty string when calibrating", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE t (id integer PRIMARY KEY, v text);";
    const baseline = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, NULL);`,
    );
    const calibration = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, '');`,
    );

    const plan = await planComparison(baseline, calibration, NO_SETTINGS);

    expect(plan.exclusions).toEqual([
      { table: "public.t", column: "v", reason: "nondeterministic" },
    ]);
    expect(table(plan, "public.t").nullnessColumns).toEqual([]);
  });
});

describe("fingerprintTables", () => {
  it("is equal for equal contents, whatever the physical row order", async () => {
    const manager = await createTestDatabaseManager();
    const first = await database(
      manager,
      `${PRODUCTS}
       CREATE TABLE notes (body text);
       INSERT INTO notes VALUES ('a'), ('b'), ('b');`,
    );
    const second = await database(
      manager,
      `CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL, price numeric(10, 2));
       INSERT INTO products VALUES (3, 'pad', 3.25), (2, 'ink', 7.00), (1, 'pen', 1.50);
       CREATE TABLE notes (body text);
       INSERT INTO notes VALUES ('b'), ('a'), ('b');`,
    );
    const plan = await planComparison(first, undefined, NO_SETTINGS);

    const expected = await fingerprintTables(first, plan);

    expect(await fingerprintTables(second, plan)).toEqual(expected);
    expect(expected.get("public.notes")).toMatchObject({
      kind: "present",
      rows: 3,
    });
  });

  it("tells changed, missing and unreadable tables apart", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(
      manager,
      `${PRODUCTS} CREATE TABLE tags (id integer PRIMARY KEY, label text);`,
    );
    const plan = await planComparison(baseline, undefined, NO_SETTINGS);
    const changed = await database(
      manager,
      `${PRODUCTS} UPDATE products SET price = 1.51 WHERE id = 1;`,
    );
    const altered = await database(
      manager,
      `${PRODUCTS} ALTER TABLE products DROP COLUMN price;
       CREATE TABLE tags (id integer PRIMARY KEY, label text);`,
    );

    const expected = await fingerprintTables(baseline, plan);
    const afterChange = await fingerprintTables(changed, plan);
    const afterAlter = await fingerprintTables(altered, plan);

    expect(expected.get("public.products")).toMatchObject({
      kind: "present",
      rows: 3,
    });
    expect(afterChange.get("public.products")).toMatchObject({
      kind: "present",
      rows: 3,
    });
    expect(afterChange.get("public.products")).not.toEqual(
      expected.get("public.products"),
    );
    expect(afterChange.get("public.tags")).toEqual({ kind: "missing" });
    expect(afterAlter.get("public.products")).toEqual({
      kind: "unreadable",
      reason: expect.stringContaining('column "price" does not exist'),
    });
    expect(afterAlter.get("public.tags")).toEqual(expected.get("public.tags"));
  });

  it("does not confuse NULL with an empty string or the text 'NULL'", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE t (id integer PRIMARY KEY, v text);";
    const nulls = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, NULL);`,
    );
    const empty = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, '');`,
    );
    const word = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, 'NULL');`,
    );
    const plan = await planComparison(nulls, undefined, NO_SETTINGS);
    const state = async (client: Client) =>
      (await fingerprintTables(client, plan)).get("public.t");

    const [ofNull, ofEmpty, ofWord] = await Promise.all([
      state(nulls),
      state(empty),
      state(word),
    ]);

    expect(ofNull).not.toEqual(ofEmpty);
    expect(ofNull).not.toEqual(ofWord);
    expect(ofEmpty).not.toEqual(ofWord);
  });

  it("is not affected by session settings once the session is prepared", async () => {
    const manager = await createTestDatabaseManager();
    const create = `CREATE TABLE events (id integer PRIMARY KEY, at timestamptz, took interval);
      INSERT INTO events VALUES (1, '2026-03-01 12:00:00+00', '90 minutes');`;
    const first = await database(manager, create);
    const second = await database(manager, create);
    // As if the backfill ran ALTER DATABASE ... SET for its own sessions.
    await second.query(
      "SET TIME ZONE 'Asia/Tokyo'; SET DateStyle = 'German'; SET IntervalStyle = 'iso_8601'",
    );
    const plan = await planComparison(first, undefined, NO_SETTINGS);
    const expected = await fingerprintTables(first, plan);

    expect(await fingerprintTables(second, plan)).not.toEqual(expected);

    await prepareVerificationSession(first);
    await prepareVerificationSession(second);

    expect(await fingerprintTables(second, plan)).toEqual(
      await fingerprintTables(first, plan),
    );
  });
});

describe("diffTable", () => {
  it("counts missing, extra and changed rows and tells not-applied from diverged changes", async () => {
    const manager = await createTestDatabaseManager();
    const create =
      "CREATE TABLE prices (id integer PRIMARY KEY, sku text, cents integer);";
    const original = await database(
      manager,
      `${create} INSERT INTO prices SELECT id, 'sku-' || id, id FROM generate_series(1, 10) AS id;`,
    );
    // The clean run multiplies every price by 100.
    const expected = await database(
      manager,
      `${create} INSERT INTO prices SELECT id, 'sku-' || id, id * 100 FROM generate_series(1, 10) AS id;`,
    );
    // The trial skipped rows 2 and 3, multiplied row 4 twice, lost row 5 and
    // inserted row 11.
    const actual = await database(
      manager,
      `${create}
       INSERT INTO prices SELECT id, 'sku-' || id, id * 100 FROM generate_series(1, 10) AS id;
       UPDATE prices SET cents = id WHERE id IN (2, 3);
       UPDATE prices SET cents = cents * 100 WHERE id = 4;
       DELETE FROM prices WHERE id = 5;
       INSERT INTO prices VALUES (11, 'sku-11', 1100);`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      original,
      table(plan, "public.prices"),
    );

    expect(difference).toEqual({
      table: "public.prices",
      expectedRows: 10,
      actualRows: 10,
      missing: 1,
      extra: 1,
      changed: 3,
      notApplied: 2,
      missingColumns: [],
      samples: [
        {
          kind: "changed",
          key: "id=2",
          cause: "not-applied",
          columns: [
            { column: "cents", expected: "200", actual: "2", original: "2" },
          ],
        },
        {
          kind: "changed",
          key: "id=3",
          cause: "not-applied",
          columns: [
            { column: "cents", expected: "300", actual: "3", original: "3" },
          ],
        },
        {
          kind: "changed",
          key: "id=4",
          cause: "diverged",
          columns: [
            {
              column: "cents",
              expected: "400",
              actual: "40000",
              original: "4",
            },
          ],
        },
        {
          kind: "missing",
          key: "id=5",
          columns: [
            { column: "id", expected: "5", actual: null },
            { column: "sku", expected: "sku-5", actual: null },
            { column: "cents", expected: "500", actual: null },
          ],
        },
        {
          kind: "extra",
          key: "id=11",
          columns: [
            { column: "id", expected: null, actual: "11" },
            { column: "sku", expected: null, actual: "sku-11" },
            { column: "cents", expected: null, actual: "1100" },
          ],
        },
      ],
    });
  });

  it("limits samples per kind but counts every difference", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE t (id integer PRIMARY KEY, v integer);";
    const expected = await database(
      manager,
      `${create} INSERT INTO t SELECT id, 1 FROM generate_series(1, 10) AS id;`,
    );
    // Rows 1-5 changed, rows 6-10 missing, rows 11-15 extra.
    const actual = await database(
      manager,
      `${create} INSERT INTO t SELECT id, 2 FROM generate_series(1, 5) AS id;
       INSERT INTO t SELECT id, 1 FROM generate_series(11, 15) AS id;`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      expected,
      table(plan, "public.t"),
      3,
    );

    expect(difference).toMatchObject({ changed: 5, missing: 5, extra: 5 });
    expect(
      difference.samples.map((sample) => `${sample.kind} ${sample.key}`),
    ).toEqual([
      "changed id=1",
      "changed id=2",
      "changed id=3",
      "missing id=6",
      "missing id=7",
      "missing id=8",
      "extra id=11",
      "extra id=12",
      "extra id=13",
    ]);
  });

  it("compares keyless tables as multisets", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE ledger (account text, amount integer);";
    const expected = await database(
      manager,
      `${create} INSERT INTO ledger VALUES ('a', 10), ('a', 10), ('b', 5), ('d', 7), ('d', 7);`,
    );
    // One more ('a', 10), one fewer ('d', 7), no ('b', 5), a new ('c', 1).
    const actual = await database(
      manager,
      `${create} INSERT INTO ledger VALUES ('a', 10), ('a', 10), ('a', 10), ('c', 1), ('d', 7);`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      expected,
      table(plan, "public.ledger"),
    );

    expect(difference).toMatchObject({
      expectedRows: 5,
      actualRows: 5,
      missing: 2,
      extra: 2,
      changed: 0,
    });
    expect(
      difference.samples
        .map((sample) =>
          [
            sample.kind,
            ...sample.columns.map((column) =>
              sample.kind === "missing" ? column.expected : column.actual,
            ),
          ].join(" "),
        )
        .sort(),
    ).toEqual(["extra a 10", "extra c 1", "missing b 5", "missing d 7"]);
    for (const sample of difference.samples) {
      expect(sample.key).toMatch(/^row [0-9a-f]{8}$/);
    }
  });

  it("reads a column the backfill adds as NULL in the original", async () => {
    const manager = await createTestDatabaseManager();
    const seed = `CREATE TABLE prices (id integer PRIMARY KEY, price numeric(10, 2));
                  INSERT INTO prices VALUES (1, 1.50), (2, 2.50);`;
    const original = await database(manager, seed);
    const expected = await database(
      manager,
      `${seed} ALTER TABLE prices ADD COLUMN cents integer;
       UPDATE prices SET cents = price * 100;`,
    );
    const actual = await database(
      manager,
      `${seed} ALTER TABLE prices ADD COLUMN cents integer;
       UPDATE prices SET cents = price * 10000 WHERE id = 2;`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      original,
      table(plan, "public.prices"),
    );

    expect(difference).toMatchObject({ changed: 2, notApplied: 1 });
    expect(difference.samples).toEqual([
      {
        kind: "changed",
        key: "id=1",
        cause: "not-applied",
        columns: [
          { column: "cents", expected: "150", actual: null, original: null },
        ],
      },
      {
        kind: "changed",
        key: "id=2",
        cause: "diverged",
        columns: [
          {
            column: "cents",
            expected: "250",
            actual: "25000",
            original: null,
          },
        ],
      },
    ]);
  });

  it("names compared columns the trial's table lacks", async () => {
    const manager = await createTestDatabaseManager();
    const seed = `CREATE TABLE prices (id integer PRIMARY KEY, price numeric(10, 2));
                  INSERT INTO prices VALUES (1, 1.50);`;
    const original = await database(manager, seed);
    const expected = await database(
      manager,
      `${seed} ALTER TABLE prices ADD COLUMN cents integer;
       UPDATE prices SET cents = price * 100;`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      original,
      original,
      table(plan, "public.prices"),
    );

    expect(difference).toMatchObject({
      changed: 1,
      notApplied: 1,
      missingColumns: ["cents"],
    });
  });

  it("shows composite, text and large numeric keys exactly", async () => {
    const manager = await createTestDatabaseManager();
    const create = `CREATE TABLE balances (account bigint, code text, scale numeric,
                                           amount integer, PRIMARY KEY (account, code, scale));`;
    const expected = await database(
      manager,
      `${create} INSERT INTO balances VALUES (9007199254740993, 'eur', 1.50, 1);`,
    );
    const actual = await database(
      manager,
      `${create} INSERT INTO balances VALUES (9007199254740993, 'eur', 1.50, 2);`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      expected,
      table(plan, "public.balances"),
    );

    expect(difference.samples.map((sample) => sample.key)).toEqual([
      "account=9007199254740993, code=eur, scale=1.50",
    ]);
  });

  it("quotes identifiers, so unusual table and column names work", async () => {
    const manager = await createTestDatabaseManager();
    const create = `CREATE SCHEMA "Sales Data";
      CREATE TABLE "Sales Data"."Order Lines" ("Line ID" integer PRIMARY KEY, "select" text);`;
    const expected = await database(
      manager,
      `${create} INSERT INTO "Sales Data"."Order Lines" VALUES (1, 'a'), (2, 'b');`,
    );
    const calibration = await database(
      manager,
      `${create} INSERT INTO "Sales Data"."Order Lines" VALUES (1, 'a'), (2, 'b');`,
    );
    const actual = await database(
      manager,
      `${create} INSERT INTO "Sales Data"."Order Lines" VALUES (1, 'a'), (2, 'c');`,
    );
    const plan = await planComparison(expected, calibration, NO_SETTINGS);

    const states = await fingerprintTables(actual, plan);
    const difference = await diffTable(
      expected,
      actual,
      expected,
      table(plan, "Sales Data.Order Lines"),
    );

    expect(plan.exclusions).toEqual([]);
    expect(states.get("Sales Data.Order Lines")).toMatchObject({
      kind: "present",
      rows: 2,
    });
    expect(difference).toMatchObject({ changed: 1 });
    expect(difference.samples[0]?.key).toBe("Line ID=2");
  });
});

describe("compareWithBaseline", () => {
  async function compare(
    expected: Client,
    actual: Client,
    original: Client,
    plan: ComparisonPlan,
  ) {
    return compareWithBaseline({
      plan,
      baseline: await fingerprintTables(expected, plan),
      expected,
      actual,
      original,
    });
  }

  it("reports same, different, missing and unexpected tables", async () => {
    const manager = await createTestDatabaseManager();
    const others = `CREATE TABLE tags (id integer PRIMARY KEY);
                    CREATE TABLE units (id integer PRIMARY KEY);
                    INSERT INTO units VALUES (1);`;
    const original = await database(manager, `${PRODUCTS} ${others}`);
    const expected = await database(
      manager,
      `${PRODUCTS} ${others} INSERT INTO tags VALUES (1), (2);
       CREATE TABLE skipped (id integer);`,
    );
    const actual = await database(
      manager,
      `${PRODUCTS} UPDATE products SET name = 'quill' WHERE id = 1;
       CREATE TABLE units (id integer PRIMARY KEY);
       INSERT INTO units VALUES (1);
       CREATE TABLE progress (last_id integer);
       CREATE TABLE skipped (id integer);
       INSERT INTO skipped VALUES (1);`,
    );
    const plan = await planComparison(expected, undefined, {
      ignoreTables: ["public.skipped"],
      ignoreColumns: {},
    });

    const comparison = await compare(expected, actual, original, plan);

    expect(comparison.matches).toBe(false);
    expect(
      comparison.tables.map((compared) => [compared.table, compared.status]),
    ).toEqual([
      ["public.products", "different"],
      ["public.tags", "missing"],
      ["public.units", "same"],
      ["public.progress", "unexpected"],
    ]);
    // The clean run left the name alone, so the trial's change is its own.
    expect(comparison.tables[0]?.difference).toMatchObject({
      changed: 1,
      notApplied: 0,
      samples: [{ key: "id=1", cause: "diverged" }],
    });
    expect(comparison.tables[1]?.difference).toMatchObject({
      expectedRows: 2,
      actualRows: 0,
      missing: 2,
      extra: 0,
      changed: 0,
      missingColumns: [],
    });
  });

  it("reports a table it cannot read as planned, with the column that is gone", async () => {
    const manager = await createTestDatabaseManager();
    const expected = await database(manager, PRODUCTS);
    const actual = await database(
      manager,
      `${PRODUCTS} ALTER TABLE products DROP COLUMN price;`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const comparison = await compare(expected, actual, expected, plan);

    expect(comparison.tables).toEqual([
      {
        table: "public.products",
        status: "different",
        unreadable: expect.stringContaining('column "price" does not exist'),
        difference: expect.objectContaining({
          changed: 3,
          missingColumns: ["price"],
        }),
      },
    ]);
  });

  it("ignores excluded columns in fingerprints and diffs", async () => {
    const manager = await createTestDatabaseManager();
    const create =
      "CREATE TABLE items (id integer PRIMARY KEY, name text, updated_at text);";
    const expected = await database(
      manager,
      `${create} INSERT INTO items VALUES (1, 'a', 'monday'), (2, 'b', 'monday');`,
    );
    const onlyTimeDiffers = await database(
      manager,
      `${create} INSERT INTO items VALUES (1, 'a', 'tuesday'), (2, 'b', 'tuesday');`,
    );
    const nameDiffers = await database(
      manager,
      `${create} INSERT INTO items VALUES (1, 'a', 'tuesday'), (2, 'z', 'tuesday');`,
    );
    const plan = await planComparison(expected, undefined, {
      ignoreTables: [],
      ignoreColumns: { "public.items": ["updated_at"] },
    });

    const same = await compare(expected, onlyTimeDiffers, expected, plan);
    const different = await compare(expected, nameDiffers, expected, plan);

    expect(same.matches).toBe(true);
    expect(different.tables[0]?.difference?.samples).toEqual([
      {
        kind: "changed",
        key: "id=2",
        cause: "diverged",
        columns: [
          { column: "name", expected: "b", actual: "z", original: "b" },
        ],
      },
    ]);
  });

  it("compares a table whose key column is ignored as a multiset of its other columns", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE copies (id integer PRIMARY KEY, sku text);";
    const expected = await database(
      manager,
      `${create} INSERT INTO copies VALUES (1, 'a'), (2, 'b');`,
    );
    // A retried INSERT drew new ids from the sequence: same rows otherwise.
    const renumbered = await database(
      manager,
      `${create} INSERT INTO copies VALUES (3, 'a'), (4, 'b');`,
    );
    const duplicated = await database(
      manager,
      `${create} INSERT INTO copies VALUES (3, 'a'), (4, 'b'), (5, 'b');`,
    );
    const calibration = await database(
      manager,
      `${create} INSERT INTO copies VALUES (1, 'a'), (2, 'b');`,
    );
    const settings = {
      ignoreTables: [],
      ignoreColumns: { "public.copies": ["id"] },
    };
    const plan = await planComparison(expected, undefined, settings);
    const calibrated = await planComparison(expected, calibration, settings);

    expect(table(plan, "public.copies")).toMatchObject({
      primaryKey: [],
      comparedColumns: ["sku"],
    });
    expect(calibrated.tables).toEqual(plan.tables);
    expect((await compare(expected, renumbered, expected, plan)).matches).toBe(
      true,
    );
    const extra = await compare(expected, duplicated, expected, plan);
    expect(extra.tables[0]?.difference).toMatchObject({ extra: 1, missing: 0 });
  });

  it("matches a trial identical to the clean run", async () => {
    const manager = await createTestDatabaseManager();
    const expected = await database(manager, PRODUCTS);
    const actual = await database(manager, PRODUCTS);
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const comparison = await compare(expected, actual, expected, plan);

    expect(comparison).toEqual({
      matches: true,
      tables: [{ table: "public.products", status: "same" }],
    });
  });
});

describe("edge cases", () => {
  async function compareTrial(
    expected: Client,
    actual: Client,
    plan: ComparisonPlan,
  ) {
    return compareWithBaseline({
      plan,
      baseline: await fingerprintTables(expected, plan),
      expected,
      actual,
      original: expected,
    });
  }

  it("treats INCLUDE columns of a primary key as values, not as key columns", async () => {
    const manager = await createTestDatabaseManager();
    const create =
      "CREATE TABLE t (id integer, label text, PRIMARY KEY (id) INCLUDE (label));";
    const expected = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, 'a');`,
    );
    const actual = await database(
      manager,
      `${create} INSERT INTO t VALUES (1, 'b');`,
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      expected,
      table(plan, "public.t"),
    );

    expect(difference).toMatchObject({ changed: 1, missing: 0, extra: 0 });
  });

  it("still catches rows a nondeterministic column was never set on", async () => {
    const manager = await createTestDatabaseManager();
    const create =
      "CREATE TABLE users (id integer PRIMARY KEY, migrated_at timestamptz);";
    const baseline = await database(
      manager,
      `${create} INSERT INTO users VALUES (1, '2026-01-01 10:00:00+00'), (2, '2026-01-01 10:00:01+00');`,
    );
    const calibration = await database(
      manager,
      `${create} INSERT INTO users VALUES (1, '2026-01-01 11:00:00+00'), (2, '2026-01-01 11:00:01+00');`,
    );
    const sameShape = await database(
      manager,
      `${create} INSERT INTO users VALUES (1, '2026-01-01 12:00:00+00'), (2, '2026-01-01 12:00:01+00');`,
    );
    const skipped = await database(
      manager,
      `${create} INSERT INTO users VALUES (1, '2026-01-01 12:00:00+00'), (2, NULL);`,
    );
    for (const client of [baseline, calibration, sameShape, skipped]) {
      await prepareVerificationSession(client);
    }
    const plan = await planComparison(baseline, calibration, NO_SETTINGS);

    expect((await compareTrial(baseline, sameShape, plan)).matches).toBe(true);
    const comparison = await compareTrial(baseline, skipped, plan);
    expect(comparison.tables[0]?.difference?.samples).toEqual([
      {
        kind: "changed",
        key: "id=2",
        cause: "diverged",
        columns: [
          {
            column: "migrated_at",
            expected: "2026-01-01 10:00:01+00",
            actual: null,
            original: "2026-01-01 10:00:01+00",
          },
        ],
      },
    ]);
  });

  it("reports type changes and columns the clean run does not have", async () => {
    const manager = await createTestDatabaseManager();
    const expected = await database(
      manager,
      "CREATE TABLE t (id bigint PRIMARY KEY); INSERT INTO t VALUES (1);",
    );
    // An interrupted column swap: still integer, with the new column left over.
    const actual = await database(
      manager,
      "CREATE TABLE t (id integer PRIMARY KEY, id_new bigint); INSERT INTO t VALUES (1, 1);",
    );
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const comparison = await compareTrial(expected, actual, plan);

    expect(comparison.tables).toEqual([
      expect.objectContaining({
        table: "public.t",
        status: "different",
        extraColumns: ["id_new"],
        typeChanges: [{ column: "id", expected: "bigint", actual: "integer" }],
      }),
    ]);
  });

  it("never reports an ignored table, even one only the trial has", async () => {
    const manager = await createTestDatabaseManager();
    const expected = await database(manager, PRODUCTS);
    const actual = await database(
      manager,
      `${PRODUCTS} CREATE TABLE backfill_checkpoint (last_id integer);`,
    );
    const plan = await planComparison(expected, undefined, {
      ignoreTables: ["public.backfill_checkpoint"],
      ignoreColumns: {},
    });

    expect((await compareTrial(expected, actual, plan)).matches).toBe(true);
    expect(plan.unmatched).toEqual(["public.backfill_checkpoint"]);
  });

  it("lists configured tables and columns that match nothing", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(manager, PRODUCTS);

    const plan = await planComparison(baseline, undefined, {
      ignoreTables: ["public.Products"],
      ignoreColumns: {
        "public.products": ["price", "cost"],
        "public.nothing": ["x"],
      },
    });

    expect(plan.unmatched).toEqual([
      "public.Products",
      "public.products.cost",
      "public.nothing.x",
    ]);
  });

  it("excludes a table only the calibration run has, so trials may create it", async () => {
    const manager = await createTestDatabaseManager();
    const baseline = await database(manager, PRODUCTS);
    const calibration = await database(
      manager,
      `${PRODUCTS} CREATE TABLE lock_holder (id integer);`,
    );
    const trial = await database(
      manager,
      `${PRODUCTS} CREATE TABLE lock_holder (id integer);`,
    );

    const plan = await planComparison(baseline, calibration, NO_SETTINGS);

    expect(plan.exclusions).toEqual([
      {
        table: "public.lock_holder",
        reason: "nondeterministic",
        detail: "the table exists in only one clean run",
      },
    ]);
    expect((await compareTrial(baseline, trial, plan)).matches).toBe(true);
  });

  it("reads rows of inheritance children once, in their own table", async () => {
    const manager = await createTestDatabaseManager();
    const client = await database(
      manager,
      `CREATE TABLE parent (id integer);
       CREATE TABLE child () INHERITS (parent);
       INSERT INTO parent VALUES (1);
       INSERT INTO child VALUES (2), (3);`,
    );
    const plan = await planComparison(client, undefined, NO_SETTINGS);

    const states = await fingerprintTables(client, plan);

    expect(states.get("public.parent")).toMatchObject({ rows: 1 });
    expect(states.get("public.child")).toMatchObject({ rows: 2 });
  });

  it("fails closed on row-level security instead of seeing fewer rows", async () => {
    const manager = await createTestDatabaseManager();
    const created = await manager.createDatabase("trial");
    const app = await manager.connect(created, "app");
    onTestFinished(() => app.end());
    await app.query(
      `CREATE TABLE tenants_data (id integer PRIMARY KEY, tenant text);
       INSERT INTO tenants_data VALUES (1, 'a'), (2, 'b');
       ALTER TABLE tenants_data ENABLE ROW LEVEL SECURITY;
       ALTER TABLE tenants_data FORCE ROW LEVEL SECURITY;
       CREATE POLICY own ON tenants_data
         USING (tenant = current_setting('app.tenant', true));`,
    );
    const admin = await manager.connect(created, "admin");
    onTestFinished(() => admin.end());
    await prepareVerificationSession(app);
    await prepareVerificationSession(admin);
    const plan = await planComparison(admin, undefined, NO_SETTINGS);

    expect(
      (await fingerprintTables(app, plan)).get("public.tenants_data"),
    ).toEqual({
      kind: "unreadable",
      reason: expect.stringContaining("row-level security"),
    });
    expect(
      (await fingerprintTables(admin, plan)).get("public.tenants_data"),
    ).toMatchObject({ kind: "present", rows: 2 });
  });

  it("diffs a large number of identical keyless rows", async () => {
    const manager = await createTestDatabaseManager();
    const create = "CREATE TABLE events (kind text);";
    const expected = await database(
      manager,
      `${create} INSERT INTO events SELECT 'signup' FROM generate_series(1, 150000);`,
    );
    const actual = await database(manager, create);
    const plan = await planComparison(expected, undefined, NO_SETTINGS);

    const difference = await diffTable(
      expected,
      actual,
      expected,
      table(plan, "public.events"),
    );

    expect(difference).toMatchObject({ missing: 150_000, extra: 0 });
    expect(difference.samples).toHaveLength(1);
  });
});
