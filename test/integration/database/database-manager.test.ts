import { Client } from "pg";
import { describe, expect, inject, it, onTestFinished } from "vitest";
import { POSTGRES_IMAGE } from "../../support/postgres-image.ts";
import { createTestDatabaseManager } from "../../support/postgres-server.ts";

async function withAdmin<T>(work: (admin: Client) => Promise<T>): Promise<T> {
  const admin = new Client({ connectionString: inject("postgresAdminUri") });
  await admin.connect();
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

async function databaseExists(name: string): Promise<boolean> {
  return withAdmin(async (admin) => {
    const { rows } = await admin.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [name],
    );
    return rows.length > 0;
  });
}

async function backendExists(pid: number): Promise<boolean> {
  return withAdmin(async (admin) => {
    const { rows } = await admin.query(
      "SELECT 1 FROM pg_stat_activity WHERE pid = $1",
      [pid],
    );
    return rows.length > 0;
  });
}

async function backendPid(client: Client): Promise<number> {
  const { rows } = await client.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  const pid = rows[0]?.pid;
  if (pid === undefined) {
    throw new Error("pg_backend_pid() returned no row");
  }
  return pid;
}

describe("database manager", () => {
  it("reports the server version", async () => {
    const manager = await createTestDatabaseManager();

    expect(manager.serverVersion).toBe(
      /^postgres:([\d.]+)-/.exec(POSTGRES_IMAGE)?.[1],
    );
  });

  it("creates databases owned by an application role with no special privileges", async () => {
    const manager = await createTestDatabaseManager();
    const database = await manager.createDatabase("template");
    const app = await manager.connect(database, "app");

    try {
      await app.query("CREATE TABLE accounts (id int PRIMARY KEY)");
      const { rows } = await app.query(
        `SELECT current_user AS user,
                r.rolsuper, r.rolcreatedb, r.rolcreaterole,
                (SELECT tableowner FROM pg_tables WHERE tablename = 'accounts') AS owner
           FROM pg_roles r WHERE r.rolname = current_user`,
      );
      expect(rows).toEqual([
        {
          user: manager.appRole.name,
          rolsuper: false,
          rolcreatedb: false,
          rolcreaterole: false,
          owner: manager.appRole.name,
        },
      ]);
    } finally {
      await app.end();
    }
  });

  it("copies schema and data into an independent clone", async () => {
    const manager = await createTestDatabaseManager();
    const source = await manager.createDatabase("template");
    const setup = await manager.connect(source, "app");
    try {
      await setup.query("CREATE TABLE items (id int PRIMARY KEY, label text)");
      await setup.query("INSERT INTO items VALUES (1, 'a'), (2, 'b')");
    } finally {
      await setup.end();
    }

    const clone = await manager.cloneDatabase(source, "trial");
    const client = await manager.connect(clone, "app");
    try {
      await client.query("UPDATE items SET label = 'changed' WHERE id = 1");
      const { rows } = await client.query(
        "SELECT id, label FROM items ORDER BY id",
      );
      expect(rows).toEqual([
        { id: 1, label: "changed" },
        { id: 2, label: "b" },
      ]);
    } finally {
      await client.end();
    }

    const original = await manager.connect(source, "admin");
    try {
      const { rows } = await original.query(
        "SELECT label FROM items WHERE id = 1",
      );
      expect(rows).toEqual([{ label: "a" }]);
    } finally {
      await original.end();
    }
  });

  it("clones one source concurrently and keeps working after a failed operation", async () => {
    const manager = await createTestDatabaseManager();
    const source = await manager.createDatabase("template");

    const clones = await Promise.all([
      manager.cloneDatabase(source, "trial"),
      manager.cloneDatabase(source, "trial"),
      manager.cloneDatabase(source, "trial"),
    ]);
    await expect(
      manager.cloneDatabase({ name: "postgres", kind: "template" }, "trial"),
    ).rejects.toMatchObject({ code: "DATABASE_UNSAFE_TARGET" });
    const afterFailure = await manager.cloneDatabase(source, "trial");

    expect(new Set(clones.map((clone) => clone.name)).size).toBe(3);
    for (const database of [...clones, afterFailure]) {
      expect(await databaseExists(database.name)).toBe(true);
    }
  });

  it("only touches databases this manager created", async () => {
    const manager = await createTestDatabaseManager();
    const other = await createTestDatabaseManager();
    const foreign = await other.createDatabase("trial");
    const wellFormedButUnknown = {
      name: "bfl_trial_0123456789abcdef",
      kind: "trial",
    } as const;

    for (const target of [
      { name: "postgres", kind: "trial" } as const,
      wellFormedButUnknown,
      foreign,
    ]) {
      await expect(manager.dropDatabase(target)).rejects.toMatchObject({
        code: "DATABASE_UNSAFE_TARGET",
      });
      await expect(
        manager.cloneDatabase(target, "trial"),
      ).rejects.toMatchObject({ code: "DATABASE_UNSAFE_TARGET" });
      expect(() => manager.connectionUri(target, "admin")).toThrow(
        expect.objectContaining({ code: "DATABASE_UNSAFE_TARGET" }),
      );
    }
    expect(await databaseExists(foreign.name)).toBe(true);
  });

  it("drops a database even while a client is connected to it", async () => {
    const manager = await createTestDatabaseManager();
    const database = await manager.createDatabase("trial");
    const client = await manager.connect(database, "app");
    client.on("error", () => undefined);
    onTestFinished(() => client.end().catch(() => undefined));

    await manager.dropDatabase(database);

    expect(await databaseExists(database.name)).toBe(false);
  });

  it("freezes a template: connections are refused but it can still be cloned", async () => {
    const manager = await createTestDatabaseManager();
    const template = await manager.createDatabase("template");
    const open = await manager.connect(template, "app");
    const terminated = new Promise<unknown>((resolve) => {
      open.on("error", resolve);
    });

    await manager.freezeDatabase(template);

    expect(await terminated).toMatchObject({ code: "57P01" });
    await expect(manager.connect(template, "app")).rejects.toMatchObject({
      code: "55000",
    });
    const clone = await manager.cloneDatabase(template, "trial");
    expect(await databaseExists(clone.name)).toBe(true);
  });

  it("waits for a backend to finish its transaction before returning", async () => {
    const manager = await createTestDatabaseManager();
    const database = await manager.createDatabase("trial");
    const client = await manager.connect(database, "app");
    const errors: unknown[] = [];
    client.on("error", (error) => errors.push(error));
    await client.query("CREATE TABLE marks (id int)");
    const pid = await backendPid(client);
    await client.query("BEGIN");
    await client.query("INSERT INTO marks VALUES (1)");

    // Longer than the test timeout: only the backend exiting can end the wait.
    const waiting = manager.waitForBackendsToExit([pid], 60_000);
    await client.query("COMMIT");
    await client.end();
    await waiting;

    expect(errors).toEqual([]);
    expect(await backendExists(pid)).toBe(false);
    const reader = await manager.connect(database, "app");
    try {
      const { rows } = await reader.query("SELECT id FROM marks");
      expect(rows).toEqual([{ id: 1 }]);
    } finally {
      await reader.end();
    }
  });

  it("terminates backends that outlive the timeout and waits until they are gone", async () => {
    const manager = await createTestDatabaseManager();
    const database = await manager.createDatabase("trial");
    const lingering = await manager.connect(database, "app");
    const terminated = new Promise<unknown>((resolve) => {
      lingering.on("error", resolve);
    });
    const pid = await backendPid(lingering);

    await manager.waitForBackendsToExit([pid], 50);

    expect(await backendExists(pid)).toBe(false);
    expect(await terminated).toMatchObject({ code: "57P01" });
  });

  it("ignores processes connected to another database when given one", async () => {
    const manager = await createTestDatabaseManager();
    const busy = await manager.createDatabase("trial");
    const other = await manager.createDatabase("trial");
    const client = await manager.connect(busy, "app");
    onTestFinished(() => client.end());
    const pid = await backendPid(client);

    await manager.waitForBackendsToExit([pid], 50, other);

    expect(await backendExists(pid)).toBe(true);
    expect((await client.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
  });

  it("never terminates sessions of other roles", async () => {
    const manager = await createTestDatabaseManager();
    await withAdmin(async (admin) => {
      const pid = await backendPid(admin);

      await manager.waitForBackendsToExit([pid], 50);

      expect(await backendExists(pid)).toBe(true);
    });
  });

  it("drops its databases and role when closed, and refuses new work", async () => {
    const manager = await createTestDatabaseManager();
    const first = await manager.createDatabase("template");
    const second = await manager.cloneDatabase(first, "trial");

    await manager.close();
    await manager.close();

    expect(await databaseExists(first.name)).toBe(false);
    expect(await databaseExists(second.name)).toBe(false);
    await withAdmin(async (admin) => {
      const { rows } = await admin.query(
        "SELECT 1 FROM pg_roles WHERE rolname = $1",
        [manager.appRole.name],
      );
      expect(rows).toEqual([]);
    });
    await expect(manager.createDatabase("trial")).rejects.toThrow(/closed/);
  });
});
