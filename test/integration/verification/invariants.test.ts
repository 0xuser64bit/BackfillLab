import type { Client } from "pg";
import { describe, expect, it, onTestFinished } from "vitest";
import type { Invariant } from "../../../src/scenario/scenario.ts";
import {
  capturePreserved,
  type EvaluationOptions,
  evaluateInvariants,
} from "../../../src/verification/invariants.ts";
import { createTestDatabaseManager } from "../../support/postgres-server.ts";

// Time zone pinned so timestamptz text is the same on every machine.
const ORDERS = `
  SET TIME ZONE 'UTC';
  CREATE TABLE orders (id integer PRIMARY KEY, total numeric(10, 2), placed_at timestamptz);
  INSERT INTO orders
    SELECT id, id * 1.5, timestamptz '2026-01-01 00:00:00+00' + id * interval '1 hour'
      FROM generate_series(1, 10) AS id;
  CREATE FUNCTION wipe_orders() RETURNS SETOF integer LANGUAGE sql
    AS $$ DELETE FROM orders RETURNING id $$;
`;

async function database(sql = ORDERS): Promise<Client> {
  const manager = await createTestDatabaseManager();
  const created = await manager.createDatabase("trial");
  const client = await manager.connect(created, "app");
  onTestFinished(() => client.end());
  await client.query(sql);
  return client;
}

async function orderCount(client: Client): Promise<string | undefined> {
  const { rows } = await client.query<{ count: string }>(
    "SELECT count(*) FROM orders",
  );
  return rows[0]?.count;
}

function invariant(
  kind: Invariant["kind"],
  sql: string,
  extra: Partial<Invariant> = {},
): Invariant {
  return {
    name: `${kind}: ${sql}`,
    kind,
    sql,
    skipUnderConcurrentWrites: false,
    ...extra,
  };
}

const OPTIONS: EvaluationOptions = {
  preserved: new Map(),
  concurrentWrites: false,
  statementTimeoutMs: 10_000,
};

async function evaluateOne(
  client: Client,
  check: Invariant,
  options: Partial<EvaluationOptions> = {},
) {
  const [result] = await evaluateInvariants(client, [check], {
    ...OPTIONS,
    ...options,
  });
  return result;
}

describe("violations invariants", () => {
  it("pass when the query returns no rows", async () => {
    const client = await database();

    expect(
      await evaluateOne(
        client,
        invariant("violations", "SELECT id FROM orders WHERE total < 0"),
      ),
    ).toEqual({
      name: "violations: SELECT id FROM orders WHERE total < 0",
      kind: "violations",
      status: "passed",
    });
  });

  it("accept a trailing semicolon", async () => {
    const client = await database();

    expect(
      await evaluateOne(
        client,
        invariant("violations", "SELECT id FROM orders WHERE total < 0;  \n"),
      ),
    ).toMatchObject({ status: "passed" });
  });

  it("fail with the total count and the first rows as PostgreSQL text", async () => {
    const client = await database();

    const result = await evaluateOne(
      client,
      invariant(
        "violations",
        "SELECT id, total, placed_at FROM orders WHERE id > 3 ORDER BY id",
      ),
    );

    expect(result).toMatchObject({
      status: "failed",
      message: "7 rows violate it",
      violations: 7,
    });
    expect(result?.samples?.map((sample) => sample["id"])).toEqual([
      "4",
      "5",
      "6",
      "7",
      "8",
    ]);
    expect(result?.samples?.[0]).toEqual({
      id: "4",
      total: "6.00",
      placed_at: "2026-01-01 04:00:00+00",
    });
  });

  it("use the singular for one row", async () => {
    const client = await database();

    expect(
      await evaluateOne(
        client,
        invariant("violations", "SELECT id FROM orders WHERE id = 1"),
      ),
    ).toMatchObject({ status: "failed", message: "1 row violates it" });
  });

  it("keep NULL values and shorten very long ones", async () => {
    const client = await database();

    const result = await evaluateOne(
      client,
      invariant("violations", "SELECT repeat('x', 2500) AS long, NULL AS gap"),
    );

    expect(result?.samples).toEqual([
      { long: `${"x".repeat(2000)}… (2500 characters)`, gap: null },
    ]);
  });
});

describe("assert invariants", () => {
  it.each([
    ["SELECT count(*) = 10 FROM orders", "passed", undefined],
    ["SELECT count(*) = 11 FROM orders", "failed", "returned false"],
    ["SELECT NULL::boolean", "failed", "returned NULL"],
    [
      "SELECT count(*) FROM orders",
      "error",
      "must return one row with one boolean column, got 1 row with 1 column",
    ],
    [
      "SELECT true, true",
      "error",
      "must return one row with one boolean column, got 1 row with 2 columns",
    ],
    [
      "SELECT true FROM orders",
      "error",
      "must return one row with one boolean column, got 10 rows with 1 column",
    ],
    [
      "SELECT true FROM orders WHERE false",
      "error",
      "must return one row with one boolean column, got 0 rows with 1 column",
    ],
  ])("%s → %s", async (sql, status, message) => {
    const client = await database();

    const result = await evaluateOne(client, invariant("assert", sql));

    expect(result?.status).toBe(status);
    expect(result?.message).toBe(message);
  });
});

describe("preserved invariants", () => {
  const totals = invariant(
    "preserved",
    "SELECT count(*), sum(total) FROM orders",
  );

  it("pass when the result is unchanged and fail with both results when it changed", async () => {
    const client = await database();
    const preserved = await capturePreserved(client, [totals], 10_000);

    expect(await evaluateOne(client, totals, { preserved })).toMatchObject({
      status: "passed",
    });

    await client.query("UPDATE orders SET total = total + 1 WHERE id = 1");

    expect(await evaluateOne(client, totals, { preserved })).toEqual({
      name: totals.name,
      kind: "preserved",
      status: "failed",
      message: "the result changed",
      before: '{"columns":["count","sum"],"rows":[["10","82.50"]]}',
      after: '{"columns":["count","sum"],"rows":[["10","83.50"]]}',
    });
  });

  it("compare every row of the result", async () => {
    const client = await database();
    const rows = invariant(
      "preserved",
      "SELECT id, total FROM orders WHERE id > 7 ORDER BY id",
    );
    const preserved = await capturePreserved(client, [rows], 10_000);

    await client.query("UPDATE orders SET total = 0 WHERE id = 9");

    expect(await evaluateOne(client, rows, { preserved })).toMatchObject({
      status: "failed",
      // Rows are compared as a multiset, so they are listed sorted.
      before:
        '{"columns":["id","total"],"rows":[["10","15.00"],["8","12.00"],["9","13.50"]]}',
      after:
        '{"columns":["id","total"],"rows":[["10","15.00"],["8","12.00"],["9","0.00"]]}',
    });
  });

  it("ignore the order rows come back in", async () => {
    const client = await database();
    const ids = invariant("preserved", "SELECT id FROM orders");
    const preserved = await capturePreserved(client, [ids], 10_000);

    // New row versions go to the end of the table, so a sequential scan
    // now returns rows 6-10 first.
    await client.query("UPDATE orders SET total = total WHERE id <= 5");
    const { rows } = await client.query<{ id: number }>(
      "SELECT id FROM orders",
    );
    expect(rows[0]?.id).toBe(6);

    expect(await evaluateOne(client, ids, { preserved })).toMatchObject({
      status: "passed",
    });
  });

  it("report an error when the query failed before the backfill or was never captured", async () => {
    const client = await database();
    const broken = invariant("preserved", "SELECT missing FROM orders");
    const preserved = await capturePreserved(client, [broken], 10_000);

    expect(await evaluateOne(client, broken, { preserved })).toMatchObject({
      status: "error",
      message: expect.stringMatching(
        /^failed before the backfill: column "missing" does not exist \(SQLSTATE 42703\)$/,
      ),
    });
    expect(await evaluateOne(client, totals)).toMatchObject({
      status: "error",
      message: "no value was captured before the backfill",
    });
  });

  it("cannot change the data while capturing", async () => {
    const client = await database();
    const writer = invariant("preserved", "SELECT * FROM wipe_orders()");

    const preserved = await capturePreserved(client, [writer], 10_000);

    expect(preserved.get(writer.name)).toEqual({
      ok: false,
      error: expect.stringMatching(/read-only transaction/),
    });
    expect(await orderCount(client)).toBe("10");
  });
});

describe("concurrent-write trials", () => {
  it("skip preserved checks and checks marked skipUnderConcurrentWrites, and run the rest", async () => {
    const client = await database();
    const checks = [
      invariant("preserved", "SELECT count(*) FROM orders"),
      invariant("assert", "SELECT false", { skipUnderConcurrentWrites: true }),
      invariant("assert", "SELECT true"),
    ];

    const results = await evaluateInvariants(client, checks, {
      ...OPTIONS,
      concurrentWrites: true,
    });

    expect(results.map((result) => [result.status, result.message])).toEqual([
      ["skipped", "application writes change the data during this trial"],
      ["skipped", "skipUnderConcurrentWrites is set"],
      ["passed", undefined],
    ]);
  });

  it("still run checks marked skipUnderConcurrentWrites in other trials", async () => {
    const client = await database();

    expect(
      await evaluateOne(
        client,
        invariant("assert", "SELECT false", {
          skipUnderConcurrentWrites: true,
        }),
      ),
    ).toMatchObject({ status: "failed", message: "returned false" });
  });
});

describe("isolation", () => {
  it("report SQL errors and keep evaluating the next invariants", async () => {
    const client = await database();

    const results = await evaluateInvariants(
      client,
      [
        invariant("violations", "SELECT * FROM no_such_table"),
        invariant("assert", "SELECT true"),
      ],
      OPTIONS,
    );

    expect(results.map((result) => result.status)).toEqual(["error", "passed"]);
    expect(results[0]?.message).toBe(
      'relation "no_such_table" does not exist (SQLSTATE 42P01)',
    );
  });

  it("cannot change the data they check, directly or through a function", async () => {
    const client = await database();

    const results = await evaluateInvariants(
      client,
      [
        invariant(
          "assert",
          "WITH removed AS (DELETE FROM orders RETURNING id) SELECT count(*) > 0 FROM removed",
        ),
        invariant("violations", "SELECT * FROM wipe_orders()"),
        invariant("assert", "SELECT true; DELETE FROM orders"),
      ],
      OPTIONS,
    );

    expect(results.map((result) => [result.status, result.message])).toEqual([
      ["error", expect.stringMatching(/read-only transaction/)],
      ["error", expect.stringMatching(/read-only transaction/)],
      ["error", expect.stringMatching(/multiple commands/)],
    ]);
    expect(await orderCount(client)).toBe("10");
  });

  it("stop a query at the statement timeout and leave the connection usable", async () => {
    const client = await database();

    const results = await evaluateInvariants(
      client,
      [
        invariant("assert", "SELECT pg_sleep(5) IS NOT NULL"),
        invariant("assert", "SELECT true"),
      ],
      { ...OPTIONS, statementTimeoutMs: 100 },
    );

    expect(results.map((result) => result.status)).toEqual(["error", "passed"]);
    expect(results[0]?.message).toMatch(
      /statement timeout \(SQLSTATE 57014\)$/,
    );
  });
});
