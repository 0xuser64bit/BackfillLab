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
  ])("treats %s (%s) as a write", (tag, sql) => {
    expect(isWriteStatement(tag, sql)).toBe(true);
  });

  it.each([
    [
      "SELECT 500",
      "SELECT id FROM t WHERE id > $1 ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED",
    ],
    ["SELECT 1", "SELECT id FROM t FOR NO KEY UPDATE OF t NOWAIT"],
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
