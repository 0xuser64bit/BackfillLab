import {
  decodeBackendKeyData,
  decodeBind,
  decodeClose,
  decodeCommandComplete,
  decodeErrorResponse,
  decodeExecute,
  decodeParse,
  decodeQuery,
  decodeReadyForQuery,
  type WireMessage,
} from "./protocol.ts";

/** A transaction that durably committed at least one write. */
export interface CommittedTransaction {
  /** True when the client opened it with BEGIN; false for a single implicit statement. */
  readonly explicit: boolean;
  /** Data-changing statements (INSERT, UPDATE, DELETE, MERGE, COPY, DDL...). */
  readonly writeStatements: number;
  /**
   * Rows reported by the command tags of INSERT, UPDATE, DELETE, MERGE,
   * COPY, `CREATE TABLE ... AS`, `CREATE MATERIALIZED VIEW ... AS` and
   * `SELECT ... INTO`. A lower bound when `rowCountKnown` is false.
   */
  readonly rowsWritten: number;
  /**
   * False when a write's command tag does not say how many rows it wrote:
   * a data-modifying CTE (whatever its final statement), `TRUNCATE`,
   * `CLUSTER`, `CALL`, `DO` or `REFRESH MATERIALIZED VIEW`.
   */
  readonly rowCountKnown: boolean;
  /** From the first message of the transaction to the server's acknowledgement. */
  readonly durationMs: number;
  /** Normalized SQL of the statement that made the transaction durable. */
  readonly trigger: string;
  /** Normalized SQL of the transaction's first write statement. */
  readonly firstWrite: string;
}

/** What one server message meant for the transaction it belongs to. */
export type ServerEvent =
  | { readonly kind: "commit"; readonly transaction: CommittedTransaction }
  | {
      readonly kind: "error";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "statement";
      readonly tag: string;
      readonly sql: string;
      readonly write: boolean;
    }
  | undefined;

const WRITE_TAG =
  /^(INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE|REINDEX|CLUSTER|REFRESH|SECURITY|IMPORT|CALL|DO)\b/;
const ROW_COUNT_TAG = /^(INSERT \d+|UPDATE|DELETE|MERGE|COPY) (\d+)$/;
const SELECT_TAG = /^SELECT (\d+)$/;
/**
 * Writes whose tag gives no row count: `TRUNCATE` and `CLUSTER` remove or
 * rewrite every row, and `CALL`, `DO` and `REFRESH MATERIALIZED VIEW` do
 * their work without a count. Other DDL writes no table rows and counts
 * as 0 (`ALTER TABLE ... ALTER COLUMN ... TYPE`, which rewrites the table,
 * is not told apart from cheap ALTERs).
 */
const UNCOUNTED_WRITE_TAG = /^(TRUNCATE|CLUSTER|CALL|DO|REFRESH)\b/;
/**
 * Words that start a statement which writes rows through a data-modifying
 * CTE (`WITH u AS (UPDATE ... RETURNING id) SELECT max(id) FROM u`), or
 * which CREATE TABLE/MATERIALIZED VIEW ... AS is an instance of.
 */
const WRITE_MAIN_WORD = /^(INSERT|UPDATE|DELETE|MERGE|CREATE)$/;
/** Keywords that start the statement a `WITH` clause belongs to. */
const MAIN_STATEMENT_WORD = /^(SELECT|INSERT|UPDATE|DELETE|MERGE|VALUES)$/;
const COPY_OUT_SQL = /\bTO\s+(STDOUT|PROGRAM|')/i;
const ENDS_TRANSACTION_SQL = /^(COMMIT|END)\b/i;

/**
 * One statement a client sent, raw (as it reached the wire) and normalized
 * (for records and events).
 */
interface StatementText {
  /** Normalized: whitespace collapsed, trailing semicolons removed. */
  readonly sql: string;
  /** As sent, so comments end where PostgreSQL ends them. */
  readonly raw: string;
}

/** What the trackers see of a statement that never reached them. */
const EMPTY_STATEMENT: StatementText = { sql: "", raw: "" };

/**
 * True when a completed statement changed data or schema. Writes performed
 * inside functions called from a plain `SELECT`, by `EXPLAIN ANALYZE` of a
 * write, or by a SQL-level `EXECUTE` of a prepared write cannot be seen.
 */
export function isWriteStatement(tag: string, sql: string): boolean {
  if (WRITE_TAG.test(tag)) {
    return true;
  }
  if (tag.startsWith("COPY ")) {
    return !COPY_OUT_SQL.test(sql);
  }
  if (!tag.startsWith("SELECT ")) {
    return false;
  }
  const words = topLevelWords(sql);
  const mainAt = mainStatementAt(words);
  const main = mainAt >= 0 ? words[mainAt] : undefined;
  if (main === undefined) {
    // The main statement is hidden (an unterminated literal or comment):
    // count any data-modifying CTE the scan did see.
    return writesThroughCte(sql);
  }
  return (
    WRITE_MAIN_WORD.test(main.word) ||
    (main.word === "SELECT" && selectInto(words, mainAt)) ||
    writesThroughCte(sql)
  );
}

/**
 * True when a statement could change data or schema, whatever command tag
 * completes it: for a statement of a multi-statement query whose
 * completion could not be matched to it.
 */
function mayWriteData(sql: string): boolean {
  const words = topLevelWords(sql);
  const mainAt = mainStatementAt(words);
  const main = mainAt >= 0 ? words[mainAt] : undefined;
  if (main === undefined) {
    return true;
  }
  return (
    WRITE_TAG.test(main.word) ||
    WRITE_MAIN_WORD.test(main.word) ||
    (main.word === "SELECT" && selectInto(words, mainAt)) ||
    (main.word === "COPY" && !COPY_OUT_SQL.test(sql)) ||
    writesThroughCte(sql)
  );
}

/**
 * Rows a write statement's tag reports, and whether they are all the rows
 * it wrote (`exact: false` makes `rows` a lower bound).
 *
 * `CREATE TABLE ... AS`, `CREATE MATERIALIZED VIEW ... AS` and `SELECT ...
 * INTO` complete with `SELECT n`, n being the rows inserted. Any other
 * write tagged `SELECT n` is a data-modifying CTE whose n counts the outer
 * SELECT's rows, not the rows written. A data-modifying CTE that ends in
 * INSERT, UPDATE, DELETE or MERGE is tagged with the final statement's rows
 * only.
 */
function reportedRows(
  tag: string,
  sql: string,
): { rows: number; exact: boolean } {
  const counted = ROW_COUNT_TAG.exec(tag)?.[2];
  if (counted !== undefined) {
    return { rows: Number(counted), exact: !writesThroughCte(sql) };
  }
  const selected = SELECT_TAG.exec(tag)?.[1];
  if (selected !== undefined) {
    const words = topLevelWords(sql);
    const mainAt = mainStatementAt(words);
    const main = mainAt >= 0 ? words[mainAt] : undefined;
    if (
      (main !== undefined && WRITE_MAIN_WORD.test(main.word)) ||
      (main !== undefined &&
        main.word === "SELECT" &&
        selectInto(words, mainAt))
    ) {
      return { rows: Number(selected), exact: !writesThroughCte(sql) };
    }
    return { rows: 0, exact: false };
  }
  return { rows: 0, exact: !UNCOUNTED_WRITE_TAG.test(tag) };
}

/**
 * True when the statement writes rows through a data-modifying CTE, whose
 * rows its command tag does not report. INSERT, UPDATE, DELETE and MERGE
 * are reserved words, so an occurrence outside quotes and comments — at
 * any parenthesis depth, which covers CTEs nested in other CTEs and in
 * `CREATE TABLE ... AS WITH ...` — is one of their statements. A CTE named
 * after an unreserved keyword (`WITH ... AS`) is not confused with one,
 * because its name sits at the top level.
 */
function writesThroughCte(sql: string): boolean {
  return scan(sql).words.some(
    ({ word, depth }) => depth > 0 && WRITE_MAIN_WORD.test(word),
  );
}

/**
 * Position of the word that starts the statement a `WITH` clause belongs
 * to, -1 when there is no word outside quotes and comments, or when a
 * `WITH` clause hides the main statement behind an unterminated literal
 * or comment.
 */
function mainStatementAt(
  words: readonly { word: string; depth: number }[],
): number {
  const first = words[0];
  if (first === undefined) {
    return -1;
  }
  if (first.word !== "WITH") {
    return 0;
  }
  return words.findIndex(
    ({ word, depth }, position) =>
      position > 0 && depth === 0 && MAIN_STATEMENT_WORD.test(word),
  );
}

/**
 * True for `SELECT ... INTO new_table ...`: `INTO` at the top level after
 * the main statement's `SELECT`.
 */
function selectInto(
  words: readonly { word: string; depth: number }[],
  mainAt: number,
): boolean {
  return (
    words[mainAt]?.word === "SELECT" &&
    words
      .slice(mainAt + 1)
      .some(({ word, depth }) => depth === 0 && word === "INTO")
  );
}

/**
 * The words of `sql` outside string literals, quoted identifiers and
 * comments, upper case, each with its parenthesis depth (`0` is the
 * statement's own level). A `--` comment runs to the end of its line: in
 * the raw SQL the newline ends it, while in normalized SQL it hides the
 * rest of the statement, and scanning stops there, as it does at
 * unterminated literals and comments. Nested block comments and
 * escape-string syntax beyond the `\'` quote are not tracked.
 */
function topLevelWords(sql: string): { word: string; depth: number }[] {
  return scan(sql).words;
}

/**
 * Splits `sql` into single statements at semicolons outside quotes,
 * dollar-quoted strings and comments. Empty statements are dropped, and
 * unterminated literals or comments end the last statement there.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let start = 0;
  for (const end of scan(sql).statements) {
    const text = sql.slice(start, end).trim();
    if (text !== "") {
      statements.push(text);
    }
    start = end + 1;
  }
  const tail = sql.slice(start).trim();
  if (tail !== "") {
    statements.push(tail);
  }
  return statements;
}

/**
 * Scans `sql` once: its words outside literals and comments (with their
 * parenthesis depth) and the positions of the top-level semicolons that
 * separate statements. Not a SQL parser: quoted text, line and block
 * comments, dollar-quoted strings and `E'...'` escape strings (a backslash
 * keeps the next character, including a quote, inside the literal) are
 * handled; nesting of block comments is not.
 */
function scan(sql: string): {
  words: { word: string; depth: number }[];
  statements: number[];
} {
  const words: { word: string; depth: number }[] = [];
  const statements: number[] = [];
  let depth = 0;
  let index = 0;
  const skipLiteral = (escapeString: boolean): boolean => {
    // `E'\''`: a backslash keeps the next character inside; `''` stays
    // inside a standard literal as well.
    while (index < sql.length) {
      if (escapeString && sql.charAt(index) === "\\") {
        index += 2;
        continue;
      }
      if (sql.charAt(index) !== "'") {
        index += 1;
        continue;
      }
      if (sql.charAt(index + 1) === "'") {
        index += 2;
        continue;
      }
      index += 1;
      return true;
    }
    return false;
  };
  while (index < sql.length) {
    const char = sql.charAt(index);
    if (char === "'" || char === '"') {
      // E'...' is an escape string only when the E stands alone before it.
      const escapeString =
        char === "'" &&
        index > 0 &&
        /[Ee]/.test(sql.charAt(index - 1)) &&
        (index === 1 || !/[\w$]/.test(sql.charAt(index - 2)));
      index += 1;
      if (!skipLiteral(escapeString)) {
        return { words, statements };
      }
      continue;
    }
    if (sql.startsWith("--", index)) {
      index = sql.indexOf("\n", index);
      if (index < 0) {
        return { words, statements };
      }
      index += 1;
      continue;
    }
    if (sql.startsWith("/*", index)) {
      const end = sql.indexOf("*/", index + 2);
      if (end < 0) {
        return { words, statements };
      }
      index = end + 2;
      continue;
    }
    const dollarTag = /^\$(?:[A-Za-z_]\w*)?\$/.exec(sql.slice(index))?.[0];
    if (dollarTag !== undefined) {
      const end = sql.indexOf(dollarTag, index + dollarTag.length);
      if (end < 0) {
        return { words, statements };
      }
      index = end + dollarTag.length;
      continue;
    }
    const word = /^[A-Za-z_][\w$]*/.exec(sql.slice(index))?.[0];
    if (word !== undefined) {
      words.push({ word: word.toUpperCase(), depth });
      index += word.length;
      continue;
    }
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth -= 1;
    } else if (char === ";" && depth === 0) {
      statements.push(index);
    }
    index += 1;
  }
  return { words, statements };
}

interface SyncUnit {
  readonly simple: boolean;
  readonly statements: StatementText[];
  /**
   * The whole normalized text of the unit, for a completion the split
   * could not attribute to a statement (the server and the split
   * disagreed on the statement count); it is judged against the whole
   * text.
   */
  readonly whole: StatementText;
  completed: number;
}

/**
 * Follows one client connection through the PostgreSQL protocol and reports
 * when a transaction that wrote data durably commits.
 *
 * Feed it every client message (`onClientMessage`) and every server message
 * (`onServerMessage`) in order. It never alters the stream.
 */
export class SessionTracker {
  /** Server process id, once the server has sent it. */
  backendPid: number | undefined;

  readonly #now: () => number;
  readonly #statements = new Map<string, StatementText>();
  readonly #portals = new Map<string, StatementText>();
  readonly #units: SyncUnit[] = [];
  #openUnit: SyncUnit | undefined;
  #status: "I" | "T" | "E" = "I";

  #transactionStart: number | undefined;
  #explicit = false;
  #failed = false;
  #writeStatements = 0;
  #rowsWritten = 0;
  #rowCountKnown = true;
  #lastTag = "";
  #trigger = "";
  #firstWrite = "";

  constructor(now: () => number = performance.now.bind(performance)) {
    this.#now = now;
  }

  /**
   * True when `sql`, about to be sent, could make a write durable: any
   * statement that is not COMMIT/END, or a COMMIT/END in a transaction that
   * has written (or has statements still in flight, when pipelining).
   */
  mayCommitWrites(sql: string): boolean {
    if (!ENDS_TRANSACTION_SQL.test(sql)) {
      return true;
    }
    const inFlight = this.#units.some(
      (unit) => unit.completed < unit.statements.length,
    );
    return this.#writeStatements > 0 || inFlight;
  }

  /**
   * The normalized SQL a client message would make the server execute
   * (`Query` or `Execute`), without recording the message.
   */
  peekExecution(message: WireMessage): string | undefined {
    if (message.type === "Q") {
      return normalizeSql(decodeQuery(message));
    }
    if (message.type === "E") {
      return (this.#portals.get(decodeExecute(message)) ?? EMPTY_STATEMENT).sql;
    }
    return undefined;
  }

  /**
   * The statement name and normalized SQL of a `Parse` message, without
   * recording it.
   */
  peekPrepare(
    message: WireMessage,
  ): { statement: string; sql: string } | undefined {
    if (message.type !== "P") {
      return undefined;
    }
    const { statement, sql } = decodeParse(message);
    return { statement, sql: normalizeSql(sql) };
  }

  /**
   * Records a client message. Returns the normalized SQL when the message
   * makes the server execute a statement (`Query` or `Execute`).
   */
  onClientMessage(message: WireMessage): string | undefined {
    switch (message.type) {
      case "Q": {
        // A simple query can hold several statements, one completion each:
        // split it so every completion is judged against its own statement,
        // keeping the raw text (where a `--` comment ends at its newline)
        // for the scanners.
        const raw = decodeQuery(message);
        const sql = normalizeSql(raw);
        const statements = splitStatements(raw).map(
          (text): StatementText => ({ sql: normalizeSql(text), raw: text }),
        );
        this.#markTransactionStart();
        this.#units.push({
          simple: true,
          statements,
          whole: { sql, raw },
          completed: 0,
        });
        return sql;
      }
      case "P": {
        const { statement, sql } = decodeParse(message);
        this.#statements.set(statement, { sql: normalizeSql(sql), raw: sql });
        return undefined;
      }
      case "B": {
        const { portal, statement } = decodeBind(message);
        this.#portals.set(
          portal,
          this.#statements.get(statement) ?? EMPTY_STATEMENT,
        );
        return undefined;
      }
      case "E": {
        const statement =
          this.#portals.get(decodeExecute(message)) ?? EMPTY_STATEMENT;
        this.#markTransactionStart();
        this.#openUnit ??= {
          simple: false,
          statements: [],
          whole: EMPTY_STATEMENT,
          completed: 0,
        };
        this.#openUnit.statements.push(statement);
        return statement.sql;
      }
      case "S": {
        this.#units.push(
          this.#openUnit ?? {
            simple: false,
            statements: [],
            whole: EMPTY_STATEMENT,
            completed: 0,
          },
        );
        this.#openUnit = undefined;
        return undefined;
      }
      case "C": {
        const { target, name } = decodeClose(message);
        (target === "statement" ? this.#statements : this.#portals).delete(
          name,
        );
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /** Records a server message and reports what it meant. */
  onServerMessage(message: WireMessage): ServerEvent {
    switch (message.type) {
      case "K":
        this.backendPid = decodeBackendKeyData(message);
        return undefined;
      case "C":
        return this.#onCommandComplete(decodeCommandComplete(message));
      case "s":
      case "I":
        this.#currentStatement(true);
        return undefined;
      case "E": {
        this.#failed = true;
        this.#currentStatement(true);
        return { kind: "error", ...decodeErrorResponse(message) };
      }
      case "Z":
        return this.#onReadyForQuery(decodeReadyForQuery(message));
      default:
        return undefined;
    }
  }

  #onCommandComplete(tag: string): ServerEvent {
    const statement = this.#currentStatement(true);
    this.#lastTag = tag;
    if (tag === "BEGIN") {
      this.#explicit = true;
    }
    const write = isWriteStatement(tag, statement.raw);
    if (write) {
      if (this.#writeStatements === 0) {
        this.#firstWrite = statement.sql;
      }
      this.#writeStatements += 1;
      const { rows, exact } = reportedRows(tag, statement.raw);
      this.#rowsWritten += rows;
      if (!exact) {
        this.#rowCountKnown = false;
      }
    }
    if (write || tag === "COMMIT") {
      this.#trigger = statement.sql;
    }
    return { kind: "statement", tag, sql: statement.sql, write };
  }

  #onReadyForQuery(status: "I" | "T" | "E"): ServerEvent {
    const unit = this.#units.shift();
    if (unit?.simple === true && unit.statements.length > 1) {
      // The split and the server disagreed on the statement count (a
      // BEGIN ATOMIC body holds semicolons that belong to one statement):
      // completions beyond the split were judged against the whole text,
      // and a statement left without its own completion may have run under
      // a misattributed tag. A write among those is recorded as an
      // uncounted write: its rows are unknown, not zero.
      for (const leftover of unit.statements.slice(unit.completed)) {
        if (mayWriteData(leftover.raw)) {
          this.#writeStatements += 1;
          this.#rowCountKnown = false;
          this.#firstWrite ||= leftover.sql;
          this.#trigger ||= leftover.sql;
        }
      }
    }
    if (status !== "I") {
      this.#explicit = true;
    }
    if (status === "E") {
      this.#failed = true;
    }
    this.#status = status;

    const committed =
      this.#writeStatements > 0 &&
      (this.#explicit ? this.#lastTag === "COMMIT" : !this.#failed);
    const ended = status === "I" || committed;
    let event: ServerEvent;
    if (committed) {
      event = {
        kind: "commit",
        transaction: {
          explicit: this.#explicit,
          writeStatements: this.#writeStatements,
          rowsWritten: this.#rowsWritten,
          rowCountKnown: this.#rowCountKnown,
          durationMs: this.#now() - (this.#transactionStart ?? this.#now()),
          trigger: this.#trigger,
          firstWrite: this.#firstWrite,
        },
      };
    }
    if (ended) {
      this.#resetTransaction(status === "I" ? undefined : this.#now());
    }
    return event;
  }

  /** The statement the next server completion belongs to. */
  #currentStatement(advance: boolean): StatementText {
    const unit = this.#units[0] ?? this.#openUnit;
    if (unit === undefined) {
      return EMPTY_STATEMENT;
    }
    if (unit.simple) {
      // A completion the split cannot attribute to a statement falls back
      // to the whole text of the query.
      const statement = unit.statements[unit.completed] ?? unit.whole;
      if (advance) {
        unit.completed += 1;
      }
      return statement;
    }
    const statement = unit.statements[unit.completed] ?? EMPTY_STATEMENT;
    if (advance) {
      unit.completed += 1;
    }
    return statement;
  }

  #markTransactionStart(): void {
    if (this.#status === "I" && this.#transactionStart === undefined) {
      this.#transactionStart = this.#now();
    }
  }

  #resetTransaction(chainedStart: number | undefined): void {
    this.#transactionStart = chainedStart;
    this.#explicit = chainedStart !== undefined;
    this.#failed = false;
    this.#writeStatements = 0;
    this.#rowsWritten = 0;
    this.#rowCountKnown = true;
    this.#lastTag = "";
    this.#trigger = "";
    this.#firstWrite = "";
  }
}

/** Collapses whitespace and trailing semicolons so equal statements compare equal. */
export function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().replace(/;+$/, "").trim();
}
