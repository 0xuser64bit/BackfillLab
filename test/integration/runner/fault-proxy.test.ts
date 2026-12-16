import { connect } from "node:net";
import { Client } from "pg";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type {
  DatabaseManager,
  ManagedDatabase,
} from "../../../src/database/manager.ts";
import {
  type FaultProxy,
  type FaultProxyOptions,
  startFaultProxy,
} from "../../../src/runner/proxy.ts";
import { createTestDatabaseManager } from "../../support/postgres-server.ts";
import { client as wire } from "../../support/wire.ts";

/** How node-postgres reports a connection the proxy severed. */
const TERMINATED = /terminated/i;

interface Setup {
  readonly manager: DatabaseManager;
  readonly database: ManagedDatabase;
  readonly proxy: FaultProxy;
  /** Opens a client through the proxy, as the application role. */
  connect(): Promise<Client>;
  /** Rows of `marks`, read directly from the server (bypassing the proxy). */
  committedMarks(): Promise<number[]>;
}

async function setUp(
  fault?: FaultProxyOptions["fault"],
  onCrash?: () => void,
): Promise<Setup> {
  const manager = await createTestDatabaseManager();
  const database = await manager.createDatabase("trial");
  const direct = await manager.connect(database, "app");
  try {
    await direct.query("CREATE TABLE marks (id int PRIMARY KEY)");
  } finally {
    await direct.end();
  }
  const proxy = await startFaultProxy({
    upstream: { host: manager.server.host, port: manager.server.port },
    ...(fault === undefined ? {} : { fault }),
    ...(onCrash === undefined ? {} : { onCrash }),
  });
  onTestFinished(() => proxy.close());

  return {
    manager,
    database,
    proxy,
    async connect() {
      const client = new Client({
        host: "127.0.0.1",
        port: proxy.port,
        user: manager.appRole.name,
        password: manager.appRole.password,
        database: database.name,
      });
      // A severed connection emits `error`; the failing query reports it.
      client.on("error", () => undefined);
      onTestFinished(() => client.end().catch(() => undefined));
      await client.connect();
      return client;
    },
    async committedMarks() {
      const admin = await manager.connect(database, "admin");
      try {
        const { rows } = await admin.query<{ id: number }>(
          "SELECT id FROM marks ORDER BY id",
        );
        return rows.map((row) => row.id);
      } finally {
        await admin.end();
      }
    },
  };
}

describe("fault proxy", () => {
  it("relays simple and extended protocol traffic, including large results", async () => {
    const { connect: open } = await setUp();
    const client = await open();

    await client.query("INSERT INTO marks SELECT generate_series(1, 3)");
    const prepared = await client.query({
      name: "by_id",
      text: "SELECT id FROM marks WHERE id = $1",
      values: [2],
    });
    const again = await client.query({
      name: "by_id",
      text: "SELECT id FROM marks WHERE id = $1",
      values: [3],
    });
    const large = await client.query<{ n: number; padding: string }>(
      "SELECT n, repeat('x', 100) AS padding FROM generate_series(1, 100000) AS n",
    );

    expect(prepared.rows).toEqual([{ id: 2 }]);
    expect(again.rows).toEqual([{ id: 3 }]);
    expect(large.rows).toHaveLength(100_000);
    expect(large.rows.at(-1)).toEqual({ n: 100_000, padding: "x".repeat(100) });
  });

  it("numbers durable write commits across connections, ignoring reads and rollbacks", async () => {
    const { proxy, connect: open } = await setUp();
    const first = await open();
    const second = await open();

    await first.query("INSERT INTO marks VALUES (1)");
    await second.query("BEGIN");
    await second.query("UPDATE marks SET id = 10 WHERE id = 1");
    await second.query("INSERT INTO marks VALUES (2), (3)");
    await second.query("COMMIT");
    await first.query("SELECT count(*) FROM marks");
    await second.query("BEGIN");
    await second.query("DELETE FROM marks");
    await second.query("ROLLBACK");
    await first.query("CREATE TABLE progress (last_id int)");

    expect(
      proxy.commits.map(({ index, explicit, rowsWritten, attempt }) => ({
        index,
        explicit,
        rowsWritten,
        attempt,
      })),
    ).toEqual([
      { index: 1, explicit: false, rowsWritten: 1, attempt: 1 },
      { index: 2, explicit: true, rowsWritten: 3, attempt: 1 },
      { index: 3, explicit: false, rowsWritten: 0, attempt: 1 },
    ]);
    expect(proxy.statistics().connections).toBe(2);
  });

  it("crash: makes the commit durable, hides it from the client and blocks traffic until the next attempt", async () => {
    const onCrash = vi.fn();
    const {
      proxy,
      connect: open,
      committedMarks,
    } = await setUp({ kind: "crash", commit: 2 }, onCrash);
    const client = await open();

    await client.query("INSERT INTO marks VALUES (1)");
    await expect(client.query("INSERT INTO marks VALUES (2)")).rejects.toThrow(
      TERMINATED,
    );

    expect(onCrash).toHaveBeenCalledTimes(1);
    expect(proxy.strike).toEqual({
      kind: "crash",
      commit: 2,
      atMs: expect.any(Number),
    });
    expect(await committedMarks()).toEqual([1, 2]);
    await expect(open()).rejects.toThrow();

    proxy.beginAttempt(2);
    const resumed = await open();
    await resumed.query("INSERT INTO marks VALUES (3)");
    expect(
      proxy.commits.map((commit) => [commit.index, commit.attempt]),
    ).toEqual([
      [1, 1],
      [2, 1],
      [3, 2],
    ]);
    expect(onCrash).toHaveBeenCalledTimes(1);
  });

  it("ambiguous commit: the client sees an error for a COMMIT that succeeded", async () => {
    const onCrash = vi.fn();
    const {
      proxy,
      connect: open,
      committedMarks,
    } = await setUp({ kind: "ambiguous-commit", commit: 1 }, onCrash);
    const client = await open();

    await client.query("BEGIN");
    await client.query("INSERT INTO marks VALUES (1)");
    await expect(client.query("COMMIT")).rejects.toThrow(TERMINATED);

    expect(await committedMarks()).toEqual([1]);
    expect(proxy.strike?.kind).toBe("ambiguous-commit");
    expect(onCrash).not.toHaveBeenCalled();
    const reconnected = await open();
    await reconnected.query("INSERT INTO marks VALUES (2)");
    expect(await committedMarks()).toEqual([1, 2]);
  });

  it("connection loss: drops the connection before the commit, so the transaction rolls back", async () => {
    const {
      proxy,
      manager,
      connect: open,
      committedMarks,
    } = await setUp({
      kind: "connection-loss",
      commit: 2,
      trigger: "COMMIT",
    });
    const client = await open();

    await client.query("BEGIN");
    await client.query("INSERT INTO marks VALUES (1)");
    await client.query("COMMIT");
    await client.query("BEGIN");
    await client.query("INSERT INTO marks VALUES (2)");
    await expect(client.query("COMMIT")).rejects.toThrow(TERMINATED);
    await manager.waitForBackendsToExit(proxy.backendPids());

    expect(proxy.strike).toMatchObject({ kind: "connection-loss", commit: 2 });
    expect(proxy.commits).toHaveLength(1);
    expect(await committedMarks()).toEqual([1]);
  });

  it("statement timeout: fails the targeted extended-protocol statement with SQLSTATE 57014 and aborts its transaction", async () => {
    const {
      proxy,
      connect: open,
      committedMarks,
    } = await setUp({
      kind: "statement-timeout",
      commit: 2,
      trigger: "UPDATE marks SET id = id + 10 WHERE id = $1",
    });
    const client = await open();

    await client.query("INSERT INTO marks VALUES (1)");
    await client.query("BEGIN");
    await client.query("INSERT INTO marks VALUES (2)");
    await expect(
      client.query("UPDATE marks SET id = id + 10 WHERE id = $1", [2]),
    ).rejects.toMatchObject({
      code: "57014",
      message: expect.stringContaining("statement timeout"),
    });

    // The server aborted the transaction; the connection is still alive and
    // in PostgreSQL's failed-transaction state.
    expect(proxy.strike).toMatchObject({
      kind: "statement-timeout",
      commit: 2,
    });
    expect(await committedMarks()).toEqual([1]);
    const commit = await client.query("COMMIT");
    expect(commit.command).toBe("ROLLBACK");
    const next = await client.query("INSERT INTO marks VALUES (3)");
    expect(next.command).toBe("INSERT");
    expect(await committedMarks()).toEqual([1, 3]);
  });

  it("lock timeout: fails the targeted simple statement with SQLSTATE 55P03 and keeps the connection usable", async () => {
    const {
      proxy,
      connect: open,
      committedMarks,
    } = await setUp({
      kind: "lock-timeout",
      commit: 2,
      trigger: "INSERT INTO marks VALUES (2)",
    });
    const client = await open();

    await client.query("INSERT INTO marks VALUES (1)");
    await expect(
      client.query("INSERT INTO marks VALUES (2)"),
    ).rejects.toMatchObject({
      code: "55P03",
      message: expect.stringContaining("lock timeout"),
    });
    expect(await committedMarks()).toEqual([1]);
    expect((await client.query("SELECT 1")).rows).toEqual([{ "?column?": 1 }]);
    await client.query("INSERT INTO marks VALUES (2)");
    expect(await committedMarks()).toEqual([1, 2]);
    expect(proxy.strike).toMatchObject({
      kind: "lock-timeout",
      commit: 2,
    });
  });

  it("does not substitute a named prepared statement, and never mistakes its timeout fault for a commit fault", async () => {
    const {
      proxy,
      connect: open,
      committedMarks,
    } = await setUp({
      kind: "statement-timeout",
      commit: 1,
      trigger: "INSERT INTO marks VALUES ($1)",
    });
    const client = await open();

    const inserted = await client.query({
      name: "insert_mark",
      text: "INSERT INTO marks VALUES ($1)",
      values: [1],
    });

    expect(inserted.command).toBe("INSERT");
    expect(proxy.strike).toBeUndefined();
    expect(proxy.commits).toHaveLength(1);
    expect(await committedMarks()).toEqual([1]);
    await client.query("INSERT INTO marks VALUES (2)");
    expect(await committedMarks()).toEqual([1, 2]);
  });

  it("does not strike when the trigger statement never comes", async () => {
    const { proxy, connect: open } = await setUp({
      kind: "connection-loss",
      commit: 1,
      trigger: "UPDATE marks SET id = 0",
    });
    const client = await open();

    await client.query("INSERT INTO marks VALUES (1)");

    expect(proxy.strike).toBeUndefined();
    expect(proxy.commits).toHaveLength(1);
  });

  it("records schema changes, blocking locks, server errors and backend pids", async () => {
    const { proxy, connect: open } = await setUp();
    const client = await open();

    await client.query("ALTER TABLE marks ADD COLUMN note text");
    await client.query("CREATE INDEX CONCURRENTLY marks_note ON marks (note)");
    await client.query("INSERT INTO marks VALUES (1)");
    await expect(
      client.query("INSERT INTO marks VALUES (1)"),
    ).rejects.toThrow();
    const { rows } = await client.query<{ pid: number }>(
      "SELECT pg_backend_pid() AS pid",
    );

    const statistics = proxy.statistics();
    expect(statistics.schemaChanges.map((change) => change.tag)).toEqual([
      "ALTER TABLE",
      "CREATE INDEX",
    ]);
    expect(statistics.blockingLocks).toEqual([
      { tag: "ALTER TABLE", sql: "ALTER TABLE marks ADD COLUMN note text" },
    ]);
    expect(statistics.errors).toEqual([
      expect.objectContaining({ code: "23505", count: 1 }),
    ]);
    expect(proxy.backendPids()).toEqual([rows[0]?.pid]);
  });

  it("declines SSL itself and never forwards the request to the server", async () => {
    const { proxy, manager, database } = await setUp();
    const socket = connect(proxy.port, "127.0.0.1");
    onTestFinished(() => {
      socket.destroy();
    });

    // Collect everything until the first complete typed server message.
    const received = await new Promise<Buffer>((resolve, reject) => {
      let bytes = Buffer.alloc(0);
      socket.once("error", reject);
      socket.on("data", (data: Buffer) => {
        bytes = Buffer.concat([bytes, data]);
        if (bytes.length >= 6 && bytes.length >= 2 + bytes.readInt32BE(2)) {
          resolve(bytes);
        }
      });
      socket.write(
        Buffer.concat([
          wire.sslRequest(),
          wire.startup(manager.appRole.name, database.name),
        ]),
      );
    });

    expect(received.subarray(0, 1).toString("latin1")).toBe("N");
    // The server's first reply to the startup message is an authentication request.
    expect(received.subarray(1, 2).toString("latin1")).toBe("R");
  });

  it("crash: severs every open connection and blocks writes from all of them", async () => {
    const onCrash = vi.fn();
    const { connect: open, committedMarks } = await setUp(
      { kind: "crash", commit: 1 },
      onCrash,
    );
    const worker = await open();
    const other = await open();

    await expect(worker.query("INSERT INTO marks VALUES (1)")).rejects.toThrow(
      TERMINATED,
    );
    await expect(other.query("INSERT INTO marks VALUES (2)")).rejects.toThrow();

    expect(await committedMarks()).toEqual([1]);
  });

  it("ambiguous commit: severs every open connection, not only the committing one", async () => {
    const { connect: open } = await setUp({
      kind: "ambiguous-commit",
      commit: 1,
    });
    const worker = await open();
    const other = await open();

    await expect(worker.query("INSERT INTO marks VALUES (1)")).rejects.toThrow(
      TERMINATED,
    );
    await expect(other.query("SELECT 1")).rejects.toThrow();
  });

  it("connection loss: skips a read-only COMMIT and strikes on the writing transaction", async () => {
    const {
      proxy,
      connect: open,
      committedMarks,
    } = await setUp({
      kind: "connection-loss",
      commit: 2,
      trigger: "COMMIT",
    });
    const client = await open();

    await client.query("INSERT INTO marks VALUES (1)");
    await client.query("BEGIN");
    await client.query("SELECT count(*) FROM marks");
    await client.query("COMMIT");
    expect(proxy.strike).toBeUndefined();
    await client.query("BEGIN");
    await client.query("INSERT INTO marks VALUES (2)");
    await expect(client.query("COMMIT")).rejects.toThrow(TERMINATED);

    expect(proxy.strike).toMatchObject({ kind: "connection-loss", commit: 2 });
    expect(await committedMarks()).toEqual([1]);
  });

  it("counts writes made through data-modifying CTEs", async () => {
    const { proxy, connect: open } = await setUp({ kind: "crash", commit: 2 });
    const client = await open();
    await client.query("INSERT INTO marks SELECT generate_series(1, 10)");

    await expect(
      client.query(
        "WITH moved AS (UPDATE marks SET id = id + 100 WHERE id <= 5 RETURNING id) SELECT max(id) FROM moved",
      ),
    ).rejects.toThrow(TERMINATED);

    expect(proxy.commits).toHaveLength(2);
    expect(proxy.strike).toMatchObject({ kind: "crash", commit: 2 });
  });

  it("counts repeated server errors", async () => {
    const { proxy, connect: open } = await setUp();
    const client = await open();
    await client.query("INSERT INTO marks VALUES (1)");

    for (let i = 0; i < 2; i++) {
      await expect(
        client.query("INSERT INTO marks VALUES (1)"),
      ).rejects.toThrow(/duplicate key/);
    }

    expect(proxy.statistics().errors).toEqual([
      expect.objectContaining({ code: "23505", count: 2 }),
    ]);
  });

  it("still severs every connection when the crash handler throws", async () => {
    const { proxy, connect: open } = await setUp(
      { kind: "crash", commit: 1 },
      () => {
        throw new Error("kill failed");
      },
    );
    const worker = await open();
    const other = await open();

    await expect(worker.query("INSERT INTO marks VALUES (1)")).rejects.toThrow(
      TERMINATED,
    );
    await expect(other.query("SELECT 1")).rejects.toThrow();

    expect(proxy.statistics().internalError?.message).toBe("kill failed");
  });

  it("closes a connection that does not speak PostgreSQL", async () => {
    const { proxy } = await setUp();
    const socket = connect(proxy.port, "127.0.0.1");

    await new Promise<void>((resolve) => {
      socket.on("error", () => undefined);
      socket.once("close", () => resolve());
      socket.write("GET / HTTP/1.1\r\nHost: example.test\r\n\r\n");
    });

    expect(proxy.statistics().protocolErrors).toBe(1);
  });

  it("relays multi-megabyte statements from the client", async () => {
    const { connect: open } = await setUp();
    const client = await open();
    const payload = "y".repeat(8 * 1024 * 1024);

    await client.query("CREATE TABLE blobs (body text)");
    await client.query("INSERT INTO blobs VALUES ($1)", [payload]);
    const { rows } = await client.query<{ length: number }>(
      "SELECT length(body) AS length FROM blobs",
    );

    expect(rows).toEqual([{ length: payload.length }]);
  });

  it("fails fast when the server is unreachable", async () => {
    const proxy = await startFaultProxy({
      upstream: { host: "127.0.0.1", port: 1 },
    });
    onTestFinished(() => proxy.close());
    const client = new Client({
      host: "127.0.0.1",
      port: proxy.port,
      user: "nobody",
      database: "nothing",
      connectionTimeoutMillis: 5_000,
    });
    client.on("error", () => undefined);

    await expect(client.connect()).rejects.toThrow(TERMINATED);
  });

  it("refuses new connections once closed", async () => {
    const { proxy, connect: open } = await setUp();

    await proxy.close();

    await expect(open()).rejects.toThrow();
  });
});
