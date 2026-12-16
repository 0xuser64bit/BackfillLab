import { connect, createServer, type Server, type Socket } from "node:net";
import {
  type FaultKind,
  isStatementFaultKind,
} from "../scenario/definition.ts";
import {
  bindWithoutParameters,
  encodeParse,
  encodeQuery,
  GSSENC_REQUEST_CODE,
  MessageReader,
  ProtocolError,
  SSL_REQUEST_CODE,
  type WireMessage,
} from "./protocol.ts";
import { type CommittedTransaction, SessionTracker } from "./session.ts";

export interface ProxyFault {
  readonly kind: FaultKind;
  /** 1-based index of the commit the fault targets. */
  readonly commit: number;
  /**
   * The normalized SQL the fault strikes on: for `connection-loss`, the
   * statement that made this commit durable in the clean run; for the
   * statement-error kinds, the transaction's first write statement. The
   * fault strikes when that statement is sent.
   */
  readonly trigger?: string;
}

/** A durable commit observed by the proxy, numbered in order of arrival. */
export interface CommitRecord extends CommittedTransaction {
  /** 1-based, counted across every connection and attempt. */
  readonly index: number;
  /** 1-based attempt (process run) that made the commit. */
  readonly attempt: number;
  /** Milliseconds since the proxy started. */
  readonly atMs: number;
}

/** When and how the configured fault struck. */
export interface FaultStrike {
  readonly kind: FaultKind;
  readonly commit: number;
  readonly atMs: number;
  /** Normalized SQL of the statement the fault targeted, when it had one. */
  readonly trigger?: string;
}

export interface ObservedError {
  readonly code: string;
  readonly message: string;
  count: number;
}

export interface ObservedStatement {
  readonly tag: string;
  readonly sql: string;
}

export interface ProxyStatistics {
  readonly connections: number;
  readonly statements: number;
  /** Server errors by SQLSTATE and message, at most 20 distinct entries. */
  readonly errors: readonly ObservedError[];
  /** Distinct schema-changing statements (DDL), at most 20. */
  readonly schemaChanges: readonly ObservedStatement[];
  /** Distinct statements that take locks blocking reads or writes, at most 20. */
  readonly blockingLocks: readonly ObservedStatement[];
  /** Messages that were not valid PostgreSQL protocol. */
  readonly protocolErrors: number;
  /** An unexpected failure inside the proxy: a bug in BackfillLab. */
  readonly internalError: Error | undefined;
}

export interface FaultProxyOptions {
  readonly upstream: { readonly host: string; readonly port: number };
  readonly fault?: ProxyFault;
  /**
   * Called synchronously when a `crash` fault strikes, before connections
   * are severed: the caller kills the backfill process here.
   */
  readonly onCrash?: () => void;
}

export interface FaultProxy {
  /** Local port backfill scripts connect to. */
  readonly port: number;
  /** Every durable write commit, in order. */
  readonly commits: readonly CommitRecord[];
  /** The fault, once it has struck. */
  readonly strike: FaultStrike | undefined;
  /** Server process ids of every connection relayed so far. */
  backendPids(): number[];
  statistics(): ProxyStatistics;
  /**
   * Starts attempt `attempt` (a fresh run of the backfill process). After a
   * crash the proxy refuses all traffic until the next attempt begins.
   */
  beginAttempt(attempt: number): void;
  /** Severs every open connection. */
  severAll(): void;
  close(): Promise<void>;
}

const MAX_DISTINCT_OBSERVATIONS = 20;
const SCHEMA_CHANGE_TAG =
  /^(CREATE|ALTER|DROP|TRUNCATE|COMMENT|GRANT|REVOKE|REINDEX|CLUSTER|REFRESH|SECURITY|IMPORT)\b/;

/**
 * The statement substituted for a target of a statement-error fault. It runs
 * on the real server inside whatever transaction the client opened, so the
 * server itself produces the error response and puts the transaction in the
 * exact aborted state a real timeout or lock timeout would (ADR 0017).
 */
const STATEMENT_FAULT_SQL: Readonly<
  Record<"statement-timeout" | "lock-timeout", string>
> = {
  "statement-timeout": raiseSql(
    "57014",
    "canceling statement due to statement timeout",
  ),
  "lock-timeout": raiseSql("55P03", "canceling statement due to lock timeout"),
};

function raiseSql(code: string, message: string): string {
  return `DO $backfilllab$ BEGIN RAISE EXCEPTION USING ERRCODE = '${code}', MESSAGE = '${message}'; END $backfilllab$`;
}

/**
 * Starts a TCP proxy in front of a disposable PostgreSQL server. It relays
 * the PostgreSQL protocol byte for byte, numbers every durable write commit,
 * and injects at most one fault at an exact commit boundary.
 */
export async function startFaultProxy(
  options: FaultProxyOptions,
): Promise<FaultProxy> {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const connections = new Set<RelayedConnection>();
  const commits: CommitRecord[] = [];
  const pids = new Set<number>();
  const errors = new Map<string, ObservedError>();
  const schemaChanges = new Map<string, ObservedStatement>();
  const blockingLocks = new Map<string, ObservedStatement>();
  let connectionCount = 0;
  let statementCount = 0;
  let protocolErrors = 0;
  let internalError: Error | undefined;
  let attempt = 1;
  let armed = options.fault;
  let strike: FaultStrike | undefined;
  let blackholed = false;
  let closing = false;

  const severAll = () => {
    for (const connection of connections) {
      connection.sever();
    }
  };

  const fire = (fault: ProxyFault) => {
    armed = undefined;
    strike = {
      kind: fault.kind,
      commit: fault.commit,
      atMs: elapsed(),
      ...(fault.trigger === undefined ? {} : { trigger: fault.trigger }),
    };
    try {
      if (fault.kind === "crash") {
        // Nothing else may reach the server before the process is dead.
        blackholed = true;
        options.onCrash?.();
      }
    } finally {
      // Statement-error faults keep the connection alive: the substituted
      // statement fails on the server and the client sees a normal error.
      if (!isStatementFaultKind(fault.kind)) {
        severAll();
      }
    }
  };

  const remember = (
    map: Map<string, ObservedStatement>,
    statement: ObservedStatement,
  ) => {
    if (map.size < MAX_DISTINCT_OBSERVATIONS && !map.has(statement.sql)) {
      map.set(statement.sql, statement);
    }
  };

  const hooks: RelayHooks = {
    isBlackholed: () => blackholed,
    beforeClientMessage(message, session) {
      if (message.type === "Q" || message.type === "E") {
        statementCount += 1;
      }
      if (armed === undefined || commits.length !== armed.commit - 1) {
        return FORWARD;
      }
      const sql =
        message.type === "Q" || message.type === "E"
          ? session.peekExecution(message)
          : message.type === "P"
            ? session.peekPrepare(message)?.sql
            : undefined;
      if (sql === undefined || !session.mayCommitWrites(sql)) {
        return FORWARD;
      }

      if (armed.kind === "connection-loss") {
        if (
          (message.type === "Q" || message.type === "E") &&
          sql === armed.trigger
        ) {
          fire(armed);
          return { action: "sever" };
        }
        return FORWARD;
      }

      if (isStatementFaultKind(armed.kind)) {
        if (message.type === "Q" && sql === armed.trigger) {
          const raw = encodeQuery(STATEMENT_FAULT_SQL[armed.kind]);
          fire(armed);
          return { action: "replace", raw, stripBindParameters: false };
        }
        if (message.type === "P" && sql === armed.trigger) {
          const prepared = session.peekPrepare(message);
          // A named statement can be executed again after the fault fired;
          // substituting its SQL would keep failing every later execution.
          if (prepared?.statement === "") {
            const raw = encodeParse("", STATEMENT_FAULT_SQL[armed.kind]);
            fire(armed);
            return { action: "replace", raw, stripBindParameters: true };
          }
        }
      }
      return FORWARD;
    },
    onCommit(transaction) {
      const record: CommitRecord = {
        ...transaction,
        index: commits.length + 1,
        attempt,
        atMs: elapsed(),
      };
      commits.push(record);
      return (
        armed !== undefined &&
        (armed.kind === "crash" || armed.kind === "ambiguous-commit") &&
        record.index === armed.commit
      );
    },
    onStatement(tag, sql) {
      const statement = { tag, sql: sql.slice(0, 500) };
      if (SCHEMA_CHANGE_TAG.test(tag)) {
        remember(schemaChanges, statement);
      }
      if (takesBlockingLock(tag, sql)) {
        remember(blockingLocks, statement);
      }
    },
    onError(code, message) {
      const key = `${code} ${message}`;
      const existing = errors.get(key);
      if (existing !== undefined) {
        existing.count += 1;
      } else if (errors.size < MAX_DISTINCT_OBSERVATIONS) {
        errors.set(key, { code, message, count: 1 });
      }
    },
    onBackendPid: (pid) => pids.add(pid),
    onRelayError(error) {
      if (error instanceof ProtocolError) {
        protocolErrors += 1;
      } else {
        internalError ??=
          error instanceof Error ? error : new Error(String(error));
      }
    },
    strike: () => {
      if (armed !== undefined) {
        fire(armed);
      }
    },
  };

  const server: Server = createServer((client) => {
    if (blackholed || closing) {
      client.destroy();
      return;
    }
    connectionCount += 1;
    const upstream = connect(options.upstream.port, options.upstream.host);
    const connection = new RelayedConnection(client, upstream, hooks);
    connections.add(connection);
    connection.onClose(() => connections.delete(connection));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("The fault proxy did not bind a TCP port");
  }

  return {
    port: address.port,
    commits,
    get strike() {
      return strike;
    },
    backendPids: () => [...pids],
    statistics: () => ({
      connections: connectionCount,
      statements: statementCount,
      errors: [...errors.values()].map((error) => ({ ...error })),
      schemaChanges: [...schemaChanges.values()],
      blockingLocks: [...blockingLocks.values()],
      protocolErrors,
      internalError,
    }),
    beginAttempt(next) {
      attempt = next;
      blackholed = false;
    },
    severAll,
    close() {
      closing = true;
      severAll();
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/**
 * True for statements that take a lock which blocks ordinary reads or
 * writes on a whole table for their duration.
 */
export function takesBlockingLock(tag: string, sql: string): boolean {
  const upper = sql.toUpperCase();
  if (/^(ALTER TABLE|LOCK TABLE|TRUNCATE|DROP TABLE|CLUSTER)\b/.test(tag)) {
    return true;
  }
  if (
    tag === "CREATE INDEX" ||
    tag === "DROP INDEX" ||
    tag === "REINDEX" ||
    tag === "REFRESH MATERIALIZED VIEW"
  ) {
    return !upper.includes("CONCURRENTLY");
  }
  if (tag === "VACUUM") {
    return /\bFULL\b/.test(upper);
  }
  return false;
}

type ClientMessageDecision =
  | { readonly action: "forward" }
  | { readonly action: "sever" }
  | {
      readonly action: "replace";
      readonly raw: Buffer;
      readonly stripBindParameters: boolean;
    };

const FORWARD: ClientMessageDecision = { action: "forward" };

interface RelayHooks {
  isBlackholed(): boolean;
  /** Decides how to relay a client message, before the tracker records it. */
  beforeClientMessage(
    message: WireMessage,
    session: SessionTracker,
  ): ClientMessageDecision;
  /** Returns true when the fault must strike before the client hears of this commit. */
  onCommit(transaction: CommittedTransaction): boolean;
  onStatement(tag: string, sql: string): void;
  onError(code: string, message: string): void;
  onBackendPid(pid: number): void;
  onRelayError(error: unknown): void;
  strike(): void;
}

/** One client connection relayed to the server, observed in both directions. */
class RelayedConnection {
  readonly #client: Socket;
  readonly #upstream: Socket;
  readonly #hooks: RelayHooks;
  readonly #tracker = new SessionTracker();
  readonly #fromClient = new MessageReader("client");
  readonly #fromServer = new MessageReader("server");
  #severed = false;
  /** The next Bind belongs to a substituted unnamed statement. */
  #stripNextBind = false;

  constructor(client: Socket, upstream: Socket, hooks: RelayHooks) {
    this.#client = client;
    this.#upstream = upstream;
    this.#hooks = hooks;
    client.setNoDelay(true);
    upstream.setNoDelay(true);

    client.on("data", (chunk: Buffer) => {
      this.#relay(chunk, client, upstream, (data) =>
        this.#fromClientData(data),
      );
    });
    upstream.on("data", (chunk: Buffer) => {
      this.#relay(chunk, upstream, client, (data) =>
        this.#fromServerData(data),
      );
    });
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      socket.on("end", () => other.end());
      socket.on("error", () => this.sever());
      socket.on("close", (hadError) => {
        if (hadError) {
          this.sever();
        } else {
          other.end();
        }
      });
    }
  }

  onClose(listener: () => void): void {
    let pending = 2;
    const closed = () => {
      pending -= 1;
      if (pending === 0) {
        listener();
      }
    };
    this.#client.once("close", closed);
    this.#upstream.once("close", closed);
  }

  sever(): void {
    this.#severed = true;
    this.#client.destroy();
    this.#upstream.destroy();
  }

  #relay(
    chunk: Buffer,
    from: Socket,
    to: Socket,
    transform: (chunk: Buffer) => Buffer[],
  ): void {
    if (this.#severed || this.#hooks.isBlackholed()) {
      return;
    }
    let output: Buffer[];
    try {
      output = transform(chunk);
    } catch (error) {
      // Refuse to relay what cannot be observed. Never let an exception
      // escape a socket event handler: it would crash the whole run.
      this.#hooks.onRelayError(error);
      this.sever();
      return;
    }
    if (output.length > 0 && !to.destroyed) {
      const flushed = to.write(
        output.length === 1 ? (output[0] as Buffer) : Buffer.concat(output),
      );
      if (!flushed) {
        from.pause();
        to.once("drain", () => from.resume());
      }
    }
  }

  #fromClientData(chunk: Buffer): Buffer[] {
    const output: Buffer[] = [];
    for (const message of this.#fromClient.push(chunk)) {
      if (
        message.type === "" &&
        (message.code === SSL_REQUEST_CODE ||
          message.code === GSSENC_REQUEST_CODE)
      ) {
        // Decline encryption so the stream stays observable; clients then
        // continue in plain text (the server is local and disposable).
        this.#client.write("N");
        continue;
      }
      const decision = this.#hooks.beforeClientMessage(message, this.#tracker);
      if (decision.action === "sever") {
        // Nothing from this point on reaches the server.
        return [];
      }
      if (decision.action === "replace") {
        this.#tracker.onClientMessage(message);
        output.push(decision.raw);
        this.#stripNextBind = decision.stripBindParameters;
        continue;
      }
      if (message.type === "P" || message.type === "S") {
        this.#stripNextBind = false;
      }
      this.#tracker.onClientMessage(message);
      if (message.type === "B" && this.#stripNextBind) {
        this.#stripNextBind = false;
        output.push(bindWithoutParameters(message));
      } else {
        output.push(message.raw);
      }
    }
    return output;
  }

  #fromServerData(chunk: Buffer): Buffer[] {
    const output: Buffer[] = [];
    for (const message of this.#fromServer.push(chunk)) {
      const event = this.#tracker.onServerMessage(message);
      if (event?.kind === "commit" && this.#hooks.onCommit(event.transaction)) {
        // The commit is durable; the client must not learn that it is.
        this.#hooks.strike();
        return [];
      }
      if (event?.kind === "statement") {
        this.#hooks.onStatement(event.tag, event.sql);
      } else if (event?.kind === "error") {
        this.#hooks.onError(event.code, event.message);
      }
      if (message.type === "K" && this.#tracker.backendPid !== undefined) {
        this.#hooks.onBackendPid(this.#tracker.backendPid);
      }
      output.push(message.raw);
    }
    return output;
  }
}
