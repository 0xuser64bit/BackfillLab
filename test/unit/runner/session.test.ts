import { describe, expect, it } from "vitest";
import { MessageReader } from "../../../src/runner/protocol.ts";
import {
  isWriteStatement,
  normalizeSql,
  type ServerEvent,
  SessionTracker,
} from "../../../src/runner/session.ts";
import { client, server } from "../../support/wire.ts";

/** Drives a tracker with raw client and server bytes, collecting server events. */
function conversation(now?: () => number) {
  const tracker = new SessionTracker(now);
  const fromClient = new MessageReader("server");
  const fromServer = new MessageReader("server");
  const events: Exclude<ServerEvent, undefined>[] = [];
  const executed: string[] = [];
  return {
    tracker,
    events,
    executed,
    send(...messages: Buffer[]) {
      for (const message of fromClient.push(Buffer.concat(messages))) {
        const sql = tracker.onClientMessage(message);
        if (sql !== undefined) {
          executed.push(sql);
        }
      }
    },
    reply(...messages: Buffer[]) {
      for (const message of fromServer.push(Buffer.concat(messages))) {
        const event = tracker.onServerMessage(message);
        if (event !== undefined) {
          events.push(event);
        }
      }
    },
    commits() {
      return events.flatMap((event) =>
        event.kind === "commit" ? [event.transaction] : [],
      );
    },
  };
}

describe("SessionTracker", () => {
  it("reports an implicit single-statement write as a commit", () => {
    const session = conversation();

    session.send(client.query("UPDATE accounts SET a = 1 WHERE id <= 2;"));
    session.reply(server.commandComplete("UPDATE 2"), server.ready("I"));

    expect(session.commits()).toEqual([
      {
        explicit: false,
        writeStatements: 1,
        rowsWritten: 2,
        durationMs: expect.any(Number),
        trigger: "UPDATE accounts SET a = 1 WHERE id <= 2",
        firstWrite: "UPDATE accounts SET a = 1 WHERE id <= 2",
        rowCountKnown: true,
      },
    ]);
  });

  it("reports an explicit transaction once, when COMMIT is acknowledged", () => {
    let clock = 100;
    const session = conversation(() => clock);

    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    session.send(client.query("UPDATE t SET a = 1 WHERE id <= 500"));
    session.reply(server.commandComplete("UPDATE 500"), server.ready("T"));
    session.send(client.query("INSERT INTO progress VALUES (500)"));
    session.reply(server.commandComplete("INSERT 0 1"), server.ready("T"));
    clock = 145;
    session.send(client.query("COMMIT"));
    expect(session.commits()).toEqual([]);
    session.reply(server.commandComplete("COMMIT"), server.ready("I"));

    expect(session.commits()).toEqual([
      {
        explicit: true,
        writeStatements: 2,
        rowsWritten: 501,
        durationMs: 45,
        trigger: "COMMIT",
        firstWrite: "UPDATE t SET a = 1 WHERE id <= 500",
        rowCountKnown: true,
      },
    ]);
  });

  it("peeks the normalized SQL of a Parse message without recording it", () => {
    const session = conversation();
    const [parse] = new MessageReader("server").push(
      client.parse("batch", "  UPDATE t\n SET a = 1 WHERE id > $1; "),
    );
    const [query] = new MessageReader("server").push(client.query("SELECT 1"));
    if (parse === undefined || query === undefined) {
      throw new Error("expected a message");
    }

    expect(session.tracker.peekPrepare(parse)).toEqual({
      statement: "batch",
      sql: "UPDATE t SET a = 1 WHERE id > $1",
    });
    expect(session.tracker.peekPrepare(query)).toBeUndefined();
  });

  it.each([
    ["a read-only transaction", ["SELECT 1"], "SELECT 1", "COMMIT"],
    [
      "a rolled back transaction",
      ["UPDATE t SET a = 1"],
      "UPDATE 3",
      "ROLLBACK",
    ],
  ])("does not report %s", (_name, statements, tag, end) => {
    const session = conversation();

    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    for (const sql of statements) {
      session.send(client.query(sql));
      session.reply(server.commandComplete(tag), server.ready("T"));
    }
    session.send(client.query(end));
    session.reply(server.commandComplete(end), server.ready("I"));

    expect(session.commits()).toEqual([]);
  });

  it("does not report a failed transaction whose COMMIT turns into ROLLBACK", () => {
    const session = conversation();

    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    session.send(client.query("UPDATE t SET a = 1"));
    session.reply(server.commandComplete("UPDATE 1"), server.ready("T"));
    session.send(client.query("INSERT INTO t VALUES (1)"));
    session.reply(server.error("23505", "duplicate key"), server.ready("E"));
    session.send(client.query("COMMIT"));
    session.reply(server.commandComplete("ROLLBACK"), server.ready("I"));

    expect(session.commits()).toEqual([]);
    expect(session.events).toContainEqual({
      kind: "error",
      code: "23505",
      message: "duplicate key",
    });
  });

  it("does not report an implicit write that fails", () => {
    const session = conversation();

    session.send(client.query("UPDATE t SET a = 1; SELECT 1/0"));
    session.reply(
      server.commandComplete("UPDATE 4"),
      server.error("22012", "division by zero"),
      server.ready("I"),
    );

    expect(session.commits()).toEqual([]);
  });

  it("resolves reused prepared statements through Bind and Execute", () => {
    const session = conversation();
    const sql = "UPDATE t SET a = $1 WHERE id = $2";

    session.send(
      client.parse("update_row", sql),
      client.bind("", "update_row"),
      client.execute(""),
      client.sync(),
    );
    session.reply(
      server.parseComplete(),
      server.bindComplete(),
      server.commandComplete("UPDATE 1"),
      server.ready("I"),
    );
    session.send(
      client.bind("", "update_row"),
      client.execute(""),
      client.sync(),
    );
    session.reply(
      server.bindComplete(),
      server.commandComplete("UPDATE 1"),
      server.ready("I"),
    );

    expect(session.executed).toEqual([sql, sql]);
    expect(session.commits().map((commit) => commit.trigger)).toEqual([
      sql,
      sql,
    ]);
  });

  it("attributes each completion of a pipelined extended-protocol unit to its own statement", () => {
    const session = conversation();

    session.send(
      client.parse("", "BEGIN"),
      client.bind("", ""),
      client.execute(""),
      client.parse("", "DELETE FROM t WHERE id = 1"),
      client.bind("", ""),
      client.execute(""),
      client.parse("", "COMMIT"),
      client.bind("", ""),
      client.execute(""),
      client.sync(),
    );
    session.reply(
      server.commandComplete("BEGIN"),
      server.commandComplete("DELETE 1"),
      server.commandComplete("COMMIT"),
      server.ready("I"),
    );

    expect(
      session.events.flatMap((event) =>
        event.kind === "statement" ? [[event.tag, event.sql, event.write]] : [],
      ),
    ).toEqual([
      ["BEGIN", "BEGIN", false],
      ["DELETE 1", "DELETE FROM t WHERE id = 1", true],
      ["COMMIT", "COMMIT", false],
    ]);
    expect(session.commits()).toEqual([
      expect.objectContaining({
        explicit: true,
        rowsWritten: 1,
        trigger: "COMMIT",
      }),
    ]);
  });

  it("counts DDL as a write and records the server process id", () => {
    const session = conversation();

    session.reply(server.backendKeyData(31337), server.ready("I"));
    session.send(client.query("CREATE TABLE IF NOT EXISTS progress (id int)"));
    session.reply(server.commandComplete("CREATE TABLE"), server.ready("I"));

    expect(session.tracker.backendPid).toBe(31337);
    expect(session.commits()).toEqual([
      expect.objectContaining({ writeStatements: 1, rowsWritten: 0 }),
    ]);
  });

  it("reports a commit that chains into a new transaction", () => {
    const session = conversation();

    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    session.send(client.query("UPDATE t SET a = 1"));
    session.reply(server.commandComplete("UPDATE 7"), server.ready("T"));
    session.send(client.query("COMMIT AND CHAIN"));
    session.reply(server.commandComplete("COMMIT"), server.ready("T"));
    session.send(client.query("UPDATE t SET a = 2"));
    session.reply(server.commandComplete("UPDATE 3"), server.ready("T"));
    session.send(client.query("COMMIT"));
    session.reply(server.commandComplete("COMMIT"), server.ready("I"));

    expect(session.commits().map((commit) => commit.rowsWritten)).toEqual([
      7, 3,
    ]);
  });
});

describe("SessionTracker row counts", () => {
  /** Runs `statements` with their tags in one explicit transaction. */
  function commitOf(statements: readonly [sql: string, tag: string][]) {
    const session = conversation();
    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    for (const [sql, tag] of statements) {
      session.send(client.query(sql));
      session.reply(server.commandComplete(tag), server.ready("T"));
    }
    session.send(client.query("COMMIT"));
    session.reply(server.commandComplete("COMMIT"), server.ready("I"));
    const [commit, ...rest] = session.commits();
    expect(rest).toEqual([]);
    return commit;
  }

  it("keeps a commit counted when every write's tag gives its rows, ignoring reads", () => {
    expect(
      commitOf([
        ["SELECT id FROM t LIMIT 250", "SELECT 250"],
        ["UPDATE t SET a = 1 WHERE id <= 250", "UPDATE 250"],
        ["CREATE TABLE IF NOT EXISTS progress (id int)", "CREATE TABLE"],
      ]),
    ).toEqual(
      expect.objectContaining({
        writeStatements: 2,
        rowsWritten: 250,
        rowCountKnown: true,
      }),
    );
  });

  it.each([
    [
      "CREATE TABLE ... AS",
      "CREATE TABLE t_copy AS SELECT * FROM t",
      "SELECT 1000",
    ],
    [
      "CREATE UNLOGGED TABLE ... AS",
      "CREATE UNLOGGED TABLE IF NOT EXISTS t_copy AS SELECT * FROM t",
      "SELECT 1000",
    ],
    [
      "CREATE MATERIALIZED VIEW ... AS",
      "CREATE MATERIALIZED VIEW t_view AS SELECT id FROM t",
      "SELECT 1000",
    ],
    [
      "SELECT ... INTO",
      "SELECT * INTO t_copy FROM t WHERE a > 0",
      "SELECT 1000",
    ],
    [
      "a CTE that only reads, ending in SELECT ... INTO",
      "WITH s AS (SELECT id FROM t ORDER BY id LIMIT 1000) SELECT id INTO t_copy FROM s",
      "SELECT 1000",
    ],
    [
      "a CTE that only reads, ending in UPDATE",
      "WITH batch AS (SELECT id FROM t WHERE id > $1 ORDER BY id LIMIT 1000) UPDATE t SET a = 1 FROM batch WHERE t.id = batch.id",
      "UPDATE 1000",
    ],
    [
      "a CTE that only reads, ending in INSERT, with quoted text and nested parentheses",
      "WITH s AS (SELECT id, 'UPDATE x SET' AS q, ')' AS p FROM t WHERE (id > 0)) INSERT INTO t_copy SELECT id FROM s",
      "INSERT 0 1000",
    ],
  ])("counts the rows of %s from its tag", (_name, sql, tag) => {
    expect(commitOf([[sql, tag]])).toEqual(
      expect.objectContaining({
        writeStatements: 1,
        rowsWritten: 1000,
        rowCountKnown: true,
      }),
    );
  });

  it.each([
    [
      "a data-modifying CTE that ends in SELECT",
      "WITH u AS (UPDATE t SET a = 1 WHERE id <= 100000 RETURNING id) SELECT max(id) FROM u",
      "SELECT 1",
    ],
    ["CALL", "CALL backfill_batch(500)", "CALL"],
    ["DO", "DO $$ BEGIN UPDATE t SET a = 1; END $$", "DO"],
    ["TRUNCATE", "TRUNCATE staging", "TRUNCATE TABLE"],
    ["CLUSTER", "CLUSTER big USING big_pkey", "CLUSTER"],
    [
      "REFRESH MATERIALIZED VIEW",
      "REFRESH MATERIALIZED VIEW CONCURRENTLY t_view",
      "REFRESH MATERIALIZED VIEW",
    ],
  ])(
    "marks a commit uncounted when it writes through %s, adding none of its rows",
    (_name, sql, tag) => {
      expect(commitOf([[sql, tag]])).toEqual(
        expect.objectContaining({
          writeStatements: 1,
          rowsWritten: 0,
          rowCountKnown: false,
        }),
      );
    },
  );

  it.each([
    [
      "INSERT",
      "WITH u AS (UPDATE big SET a = 1 RETURNING id) INSERT INTO audit SELECT count(*) FROM u",
      "INSERT 0 1",
    ],
    [
      "UPDATE",
      "WITH d AS (DELETE FROM big WHERE a < 0 RETURNING id) UPDATE totals SET removed = (SELECT count(*) FROM d)",
      "UPDATE 1",
    ],
    [
      "DELETE",
      "WITH i AS (INSERT INTO big SELECT * FROM staging RETURNING id) DELETE FROM queue WHERE id = (SELECT max(id) FROM i)",
      "DELETE 1",
    ],
    [
      "MERGE",
      "WITH RECURSIVE s AS (SELECT 1 AS id), u AS MATERIALIZED (UPDATE ONLY big AS b SET a = 1 RETURNING b.id) MERGE INTO audit USING (SELECT count(*) AS n FROM u) m ON false WHEN NOT MATCHED THEN INSERT VALUES (m.n)",
      "MERGE 1",
    ],
  ])(
    "marks a commit uncounted when a data-modifying CTE ends in %s, keeping its tag rows as a lower bound",
    (_name, sql, tag) => {
      expect(commitOf([[sql, tag]])).toEqual(
        expect.objectContaining({
          writeStatements: 1,
          rowsWritten: 1,
          rowCountKnown: false,
        }),
      );
    },
  );

  it.each([
    [
      // The parenthesis inside the comment makes skipping it matter: read
      // as code, it would close the CTE's opening parenthesis.
      "a comment before WITH",
      "/* batch ) */ WITH d AS (DELETE FROM a RETURNING *) INSERT INTO b SELECT * FROM d",
      "INSERT 0 10",
    ],
    [
      // Read as a statement, the comment's SELECT would end the WITH
      // clause before the DELETE; the line break ends the comment.
      "a -- comment between CTEs",
      "WITH batch AS (SELECT id FROM t ORDER BY id LIMIT 10) -- SELECT the batch, then\n, d AS (DELETE FROM q WHERE id IN (SELECT id FROM batch) RETURNING id) UPDATE t SET a = 1 FROM d WHERE t.id = d.id",
      "UPDATE 10",
    ],
    [
      // An apostrophe inside the comment must not open a string that
      // swallows the DELETE after the line break.
      "a -- comment holding an apostrophe before a later CTE",
      "WITH batch AS (SELECT id FROM t -- it's the next page\n), d AS (DELETE FROM q RETURNING id) UPDATE t SET a = 1 FROM d WHERE t.id = d.id",
      "UPDATE 10",
    ],
    [
      "quoted text holding a parenthesis",
      "WITH s AS (SELECT ')' FROM t), d AS (DELETE FROM x RETURNING id) INSERT INTO y SELECT * FROM d",
      "INSERT 0 10",
    ],
    [
      // Read as standard strings, the quotes would swallow the DELETE.
      "escape strings holding an escaped quote",
      "WITH s AS (SELECT E'\\'' AS q), d AS (DELETE FROM x RETURNING id) INSERT INTO y SELECT id FROM d WHERE E'\\'' = (SELECT q FROM s)",
      "INSERT 0 10",
    ],
    [
      "a quoted table name holding a space",
      'WITH u AS (UPDATE "daily order items" SET a = 1 RETURNING id) INSERT INTO audit SELECT id FROM u',
      "INSERT 0 10",
    ],
    [
      "a final SELECT ... INTO",
      "WITH d AS (DELETE FROM t WHERE id <= 100 RETURNING *) SELECT * INTO t_archive FROM d",
      "SELECT 10",
    ],
  ])(
    "finds a data-modifying CTE despite %s, keeping its tag rows as a lower bound",
    (_name, sql, tag) => {
      expect(commitOf([[sql, tag]])).toEqual(
        expect.objectContaining({
          writeStatements: 1,
          rowsWritten: 10,
          rowCountKnown: false,
        }),
      );
    },
  );

  it.each([
    [
      // Without quote handling, `--` starts a comment that hides the INTO
      // and the statement stops being a write.
      "-- inside quoted text",
      "SELECT id, '--' INTO copy FROM t",
      "SELECT 10",
    ],
    [
      "a -- comment holding data-modifying words",
      "WITH batch AS (SELECT id FROM t -- (DELETE FROM t comes later\n ORDER BY id LIMIT 10) UPDATE t SET a = 1 FROM batch WHERE t.id = batch.id",
      "UPDATE 10",
    ],
    [
      "a comment before CREATE TABLE ... AS",
      "-- snapshot\nCREATE TABLE bak AS SELECT * FROM t",
      "SELECT 10",
    ],
  ])("keeps the rows of a statement with %s counted", (_name, sql, tag) => {
    expect(commitOf([[sql, tag]])).toEqual(
      expect.objectContaining({
        writeStatements: 1,
        rowsWritten: 10,
        rowCountKnown: true,
      }),
    );
  });

  it("marks a commit uncounted when it mixes counted and uncounted writes", () => {
    expect(
      commitOf([
        ["UPDATE t SET a = 1 WHERE id <= 250", "UPDATE 250"],
        [
          "WITH d AS (DELETE FROM t WHERE id > 250 RETURNING id) SELECT count(*) FROM d",
          "SELECT 1",
        ],
      ]),
    ).toEqual(
      expect.objectContaining({
        writeStatements: 2,
        rowsWritten: 250,
        rowCountKnown: false,
      }),
    );
  });

  it.each([
    [
      "a read before a write",
      "SELECT max(id) FROM t; INSERT INTO log VALUES (1)",
      ["SELECT 1", "INSERT 0 1"],
      { writeStatements: 1, rowsWritten: 1, rowCountKnown: true },
    ],
    [
      "DDL before a read",
      "CREATE INDEX t_a ON t (a);\nSELECT count(*) FROM t",
      ["CREATE INDEX", "SELECT 1"],
      { writeStatements: 1, rowsWritten: 0, rowCountKnown: true },
    ],
    [
      "a data-modifying CTE after a write, with semicolons in quotes and comments",
      "UPDATE t SET note = 'a;b' WHERE id <= 5; /* ; */ WITH d AS (DELETE FROM q RETURNING id) SELECT count(*) FROM d;",
      ["UPDATE 5", "SELECT 1"],
      { writeStatements: 2, rowsWritten: 5, rowCountKnown: false },
    ],
    [
      // The function body's semicolons belong to one statement, so the
      // split disagrees with the server; the leftover read is not counted
      // as a write.
      "a BEGIN ATOMIC body that over-splits into reads",
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; SELECT count(*) FROM t",
      ["CREATE FUNCTION", "SELECT 1"],
      { writeStatements: 1, rowsWritten: 0, rowCountKnown: true },
    ],
    [
      // The leftover statement writes through a CTE but never gets its own
      // completion: it is recorded as an uncounted write, not ignored.
      "a BEGIN ATOMIC body hiding a data-modifying CTE",
      "CREATE FUNCTION f() RETURNS int LANGUAGE sql BEGIN ATOMIC SELECT 1; END; WITH d AS (DELETE FROM t RETURNING id) SELECT count(*) FROM d",
      ["CREATE FUNCTION", "SELECT 1"],
      { writeStatements: 2, rowsWritten: 0, rowCountKnown: false },
    ],
  ])(
    "matches each completion of a multi-statement query to its own statement: %s",
    (_name, sql, tags, expected) => {
      const session = conversation();
      session.send(client.query(sql));
      session.reply(
        ...tags.map((tag) => server.commandComplete(tag)),
        server.ready("I"),
      );

      expect(session.commits()).toEqual([expect.objectContaining(expected)]);
    },
  );

  it("does not carry an uncounted write into the next transaction", () => {
    const session = conversation();
    session.send(
      client.query("WITH u AS (UPDATE t SET a = 1 RETURNING id) SELECT 1"),
    );
    session.reply(server.commandComplete("SELECT 1"), server.ready("I"));
    session.send(client.query("UPDATE t SET a = 2"));
    session.reply(server.commandComplete("UPDATE 3"), server.ready("I"));

    expect(
      session
        .commits()
        .map(({ rowsWritten, rowCountKnown }) => [rowsWritten, rowCountKnown]),
    ).toEqual([
      [0, false],
      [3, true],
    ]);
  });

  it("does not carry an uncounted write that was rolled back into the next commit", () => {
    const session = conversation();
    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    session.send(client.query("DO $$ BEGIN UPDATE t SET a = 1; END $$"));
    session.reply(server.commandComplete("DO"), server.ready("T"));
    session.send(client.query("ROLLBACK"));
    session.reply(server.commandComplete("ROLLBACK"), server.ready("I"));
    session.send(client.query("UPDATE t SET a = 2"));
    session.reply(server.commandComplete("UPDATE 3"), server.ready("I"));

    expect(
      session
        .commits()
        .map(({ rowsWritten, rowCountKnown }) => [rowsWritten, rowCountKnown]),
    ).toEqual([[3, true]]);
  });

  it("does not carry an uncounted write across COMMIT AND CHAIN", () => {
    const session = conversation();
    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));
    session.send(client.query("CALL backfill_batch(500)"));
    session.reply(server.commandComplete("CALL"), server.ready("T"));
    session.send(client.query("COMMIT AND CHAIN"));
    session.reply(server.commandComplete("COMMIT"), server.ready("T"));
    session.send(client.query("UPDATE t SET a = 2"));
    session.reply(server.commandComplete("UPDATE 3"), server.ready("T"));
    session.send(client.query("COMMIT"));
    session.reply(server.commandComplete("COMMIT"), server.ready("I"));

    expect(
      session
        .commits()
        .map(({ rowsWritten, rowCountKnown }) => [rowsWritten, rowCountKnown]),
    ).toEqual([
      [0, false],
      [3, true],
    ]);
  });
});

describe("isWriteStatement", () => {
  it.each([
    ["UPDATE 500", "UPDATE t SET a = 1"],
    ["INSERT 0 1", "INSERT INTO t VALUES (1)"],
    ["DELETE 3", "DELETE FROM t WHERE id < 4"],
    ["MERGE 2", "MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE"],
    ["COPY 10", "COPY t FROM STDIN"],
    ["CREATE TABLE", "CREATE TABLE IF NOT EXISTS progress (id int)"],
    ["CALL", "CALL backfill_batch(500)"],
    [
      "SELECT 1",
      "WITH moved AS (UPDATE t SET a = 1 WHERE id <= $1 RETURNING id) SELECT max(id) FROM moved",
    ],
    [
      "SELECT 1",
      "WITH d AS (DELETE FROM t RETURNING *) SELECT count(*) FROM d",
    ],
    [
      "SELECT 1",
      "WITH x AS (UPDATE ONLY public.t AS alias SET a = 1 RETURNING id) SELECT 1",
    ],
    ["SELECT 10", "CREATE TABLE copy AS SELECT * FROM t"],
    ["SELECT 10", "SELECT * INTO copy FROM t"],
    ["SELECT 10", "SELECT id, a INTO TEMP TABLE copy FROM t WHERE a > 0"],
    ["SELECT 10", "/* snapshot */ CREATE TABLE copy AS SELECT * FROM t"],
    [
      "SELECT 1",
      'WITH u AS (UPDATE "daily order items" SET a = 1 RETURNING id) SELECT count(*) FROM u',
    ],
    [
      "SELECT 1",
      "WITH u AS (MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE RETURNING t.id) SELECT 1",
    ],
  ])("treats %s (%s) as a write", (tag, sql) => {
    expect(isWriteStatement(tag, sql)).toBe(true);
  });

  it.each([
    [
      "SELECT 500",
      "SELECT id FROM t WHERE id > $1 ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED",
    ],
    ["SELECT 1", "SELECT id FROM t FOR NO KEY UPDATE OF t NOWAIT"],
    ["SELECT 1", "SELECT 'INTO' AS word, \"into\" FROM t"],
    ["SELECT 1", "SELECT id FROM t WHERE id IN (SELECT id FROM s)"],
    ["SELECT 1", "SELECT $$INTO$$ FROM t"],
    ["SELECT 1", "SELECT $q$ INTO $q$ FROM t"],
    ["SELECT 1", "SELECT $$(DELETE FROM x)$$ FROM t"],
    ["SELECT 1", "SELECT $q$(UPDATE t SET a = 1)$q$ FROM t"],
    ["SELECT 1", "SELECT /* INTO */ 1"],
    ["SELECT 1", "SELECT id FROM t /* then UPDATE t SET a = 1 */"],
    ["SELECT 1", "SELECT 'DELETE FROM t', \"INSERT INTO\" FROM t"],
    ["SELECT 1", "SELECT E'\\'', 'UPDATE t SET a = 1' FROM t"],
    [
      "SELECT 1",
      "WITH s AS (SELECT 'DELETE FROM t' AS q) SELECT q /* INSERT INTO t */ FROM s",
    ],
    ["COPY 10", "COPY t TO STDOUT"],
    ["BEGIN", "BEGIN"],
    ["SET", "SET lock_timeout = '1s'"],
    ["LOCK TABLE", "LOCK TABLE t IN SHARE MODE"],
  ])("treats %s (%s) as read-only", (tag, sql) => {
    expect(isWriteStatement(tag, sql)).toBe(false);
  });
});

describe("SessionTracker.mayCommitWrites", () => {
  it("is false for a COMMIT of a transaction that has not written", () => {
    const session = conversation();
    session.send(client.query("BEGIN"));
    session.reply(server.commandComplete("BEGIN"), server.ready("T"));

    expect(session.tracker.mayCommitWrites("COMMIT")).toBe(false);
    expect(session.tracker.mayCommitWrites("UPDATE t SET a = 1")).toBe(true);
  });

  it("is true for a COMMIT once the transaction wrote, or while statements are in flight", () => {
    const written = conversation();
    written.send(client.query("BEGIN"));
    written.reply(server.commandComplete("BEGIN"), server.ready("T"));
    written.send(client.query("UPDATE t SET a = 1"));
    written.reply(server.commandComplete("UPDATE 1"), server.ready("T"));

    const pipelined = conversation();
    pipelined.send(
      client.parse("", "UPDATE t SET a = 1"),
      client.bind("", ""),
      client.execute(""),
      client.sync(),
    );

    expect(written.tracker.mayCommitWrites("COMMIT")).toBe(true);
    expect(pipelined.tracker.mayCommitWrites("END")).toBe(true);
  });

  it("forgets closed prepared statements", () => {
    const session = conversation();
    session.send(
      client.parse("named", "UPDATE t SET a = 1"),
      client.close("S", "named"),
      client.bind("", "named"),
      client.execute(""),
      client.sync(),
    );

    expect(session.executed).toEqual([""]);
  });
});

describe("normalizeSql", () => {
  it("collapses whitespace and strips trailing semicolons", () => {
    expect(normalizeSql("  UPDATE t\n   SET a = 1\t WHERE id > $1 ;;\n")).toBe(
      "UPDATE t SET a = 1 WHERE id > $1",
    );
  });
});
