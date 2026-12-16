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
  /** Rows reported by INSERT, UPDATE, DELETE, MERGE and COPY command tags. */
  readonly rowsWritten: number;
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
/**
 * Statements that write data even though they complete with a `SELECT n`
 * tag: data-modifying CTEs (`WITH u AS (UPDATE ... RETURNING id) SELECT
 * max(id) FROM u`) and `CREATE TABLE ... AS`.
 */
const DATA_MODIFYING_SQL =
  /\b(INSERT\s+INTO|DELETE\s+FROM|MERGE\s+INTO)\b|\bUPDATE\s+(ONLY\s+)?[\w."$]+(\s+(AS\s+)?[\w"$]+)?\s+SET\b|^CREATE\b/i;
const COPY_OUT_SQL = /\bTO\s+(STDOUT|PROGRAM|')/i;
const ENDS_TRANSACTION_SQL = /^(COMMIT|END)\b/i;

/**
 * True when a completed statement changed data or schema. Writes performed
 * inside functions called from a plain `SELECT` cannot be seen.
 */
export function isWriteStatement(tag: string, sql: string): boolean {
  if (WRITE_TAG.test(tag)) {
    return true;
  }
  if (tag.startsWith("COPY ")) {
    return !COPY_OUT_SQL.test(sql);
  }
  return tag.startsWith("SELECT ") && DATA_MODIFYING_SQL.test(sql);
}

interface SyncUnit {
  readonly simple: boolean;
  readonly statements: string[];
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
  readonly #statements = new Map<string, string>();
  readonly #portals = new Map<string, string>();
  readonly #units: SyncUnit[] = [];
  #openUnit: SyncUnit | undefined;
  #status: "I" | "T" | "E" = "I";

  #transactionStart: number | undefined;
  #explicit = false;
  #failed = false;
  #writeStatements = 0;
  #rowsWritten = 0;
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
      return this.#portals.get(decodeExecute(message)) ?? "";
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
        const sql = normalizeSql(decodeQuery(message));
        this.#markTransactionStart();
        this.#units.push({ simple: true, statements: [sql], completed: 0 });
        return sql;
      }
      case "P": {
        const { statement, sql } = decodeParse(message);
        this.#statements.set(statement, normalizeSql(sql));
        return undefined;
      }
      case "B": {
        const { portal, statement } = decodeBind(message);
        this.#portals.set(portal, this.#statements.get(statement) ?? "");
        return undefined;
      }
      case "E": {
        const sql = this.#portals.get(decodeExecute(message)) ?? "";
        this.#markTransactionStart();
        this.#openUnit ??= { simple: false, statements: [], completed: 0 };
        this.#openUnit.statements.push(sql);
        return sql;
      }
      case "S": {
        this.#units.push(
          this.#openUnit ?? { simple: false, statements: [], completed: 0 },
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
    const sql = this.#currentStatement(true);
    this.#lastTag = tag;
    if (tag === "BEGIN") {
      this.#explicit = true;
    }
    const write = isWriteStatement(tag, sql);
    if (write) {
      if (this.#writeStatements === 0) {
        this.#firstWrite = sql;
      }
      this.#writeStatements += 1;
      const rows = ROW_COUNT_TAG.exec(tag)?.[2];
      this.#rowsWritten += rows === undefined ? 0 : Number(rows);
    }
    if (write || tag === "COMMIT") {
      this.#trigger = sql;
    }
    return { kind: "statement", tag, sql, write };
  }

  #onReadyForQuery(status: "I" | "T" | "E"): ServerEvent {
    this.#units.shift();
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

  /** SQL of the statement the next server completion belongs to. */
  #currentStatement(advance: boolean): string {
    const unit = this.#units[0] ?? this.#openUnit;
    if (unit === undefined) {
      return "";
    }
    if (unit.simple) {
      return unit.statements[0] ?? "";
    }
    const sql = unit.statements[unit.completed] ?? "";
    if (advance) {
      unit.completed += 1;
    }
    return sql;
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
    this.#lastTag = "";
    this.#trigger = "";
    this.#firstWrite = "";
  }
}

/** Collapses whitespace and trailing semicolons so equal statements compare equal. */
export function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().replace(/;+$/, "").trim();
}
