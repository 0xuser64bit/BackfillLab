import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";
import { POSTGRES_IMAGE } from "../../support/postgres-image.ts";
import { createTestDatabase } from "../../support/test-database.ts";

const expectedMajorVersion = Number(
  /^postgres:(\d+)\./.exec(POSTGRES_IMAGE)?.[1],
);

describe("disposable PostgreSQL test database", () => {
  it("connects to its own fresh database on the pinned server version", async () => {
    const database = await createTestDatabase();
    const client = await database.connect();

    const { rows } = await client.query<{
      database: string;
      version_num: string;
    }>(
      "SELECT current_database() AS database, current_setting('server_version_num') AS version_num",
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]?.database).toBe(database.name);
    expect(Math.floor(Number(rows[0]?.version_num) / 10_000)).toBe(
      expectedMajorVersion,
    );
  });

  it("commits and reads back rows within a transaction", async () => {
    const client = await (await createTestDatabase()).connect();

    await client.query(
      "CREATE TABLE accounts (id bigint PRIMARY KEY, email text NOT NULL)",
    );
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO accounts (id, email) VALUES ($1, $2), ($3, $4)",
      [1, "a@example.test", 2, "b@example.test"],
    );
    await client.query("COMMIT");

    const { rows } = await client.query<{ id: string; email: string }>(
      "SELECT id, email FROM accounts ORDER BY id",
    );
    // `bigint` is returned as a string by node-postgres to avoid precision loss.
    expect(rows).toEqual([
      { id: "1", email: "a@example.test" },
      { id: "2", email: "b@example.test" },
    ]);
  });

  it("isolates databases created for the same test", async () => {
    const first = await createTestDatabase();
    const second = await createTestDatabase();
    const firstClient = await first.connect();
    const secondClient = await second.connect();

    await firstClient.query("CREATE TABLE only_in_first (id int)");

    const { rows } = await secondClient.query<{ table: string | null }>(
      "SELECT to_regclass('only_in_first')::text AS table",
    );
    expect(first.name).not.toBe(second.name);
    expect(rows).toEqual([{ table: null }]);
  });

  describe("cleanup", () => {
    let databaseFromPreviousTest: string | undefined;

    it("leaves a client open at the end of the test", async () => {
      const database = await createTestDatabase();
      await database.connect();
      databaseFromPreviousTest = database.name;
    });

    it("closed that client and dropped that database afterwards", async () => {
      const admin = new Client({
        connectionString: inject("postgresAdminUri"),
      });
      await admin.connect();
      try {
        const { rows } = await admin.query(
          "SELECT 1 FROM pg_database WHERE datname = $1",
          [databaseFromPreviousTest],
        );
        expect(databaseFromPreviousTest).toBeDefined();
        expect(rows).toEqual([]);
      } finally {
        await admin.end();
      }
    });
  });
});
