import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Client, escapeIdentifier, escapeLiteral, Pool } from "pg";
import { BackfillLabError } from "../shared/errors.ts";
import {
  assertManagedDatabaseName,
  assertManagedRoleName,
  type DatabaseKind,
  generateDatabaseName,
  generateRoleName,
} from "./names.ts";
import type { PostgresServer } from "./server.ts";

/** Oldest server supported: `DROP DATABASE ... WITH (FORCE)` needs 13. */
const MINIMUM_SERVER_VERSION_NUM = 130_000;

/** A database BackfillLab created on its disposable server. */
export interface ManagedDatabase {
  readonly name: string;
  readonly kind: DatabaseKind;
}

/** Credentials of the unprivileged role backfill scripts connect as. */
export interface AppRole {
  readonly name: string;
  readonly password: string;
}

/** Who a connection authenticates as. */
export type ConnectionRole = "admin" | "app";

export interface DatabaseManager {
  readonly server: PostgresServer;
  /** Unprivileged role that owns every managed database and its objects. */
  readonly appRole: AppRole;
  /** Server version, for example `18.7`. */
  readonly serverVersion: string;
  /** Creates an empty database owned by the application role. */
  createDatabase(kind: DatabaseKind): Promise<ManagedDatabase>;
  /**
   * Copies `source` into a new database. `source` must have no open
   * connections while it is copied.
   */
  cloneDatabase(
    source: ManagedDatabase,
    kind: DatabaseKind,
  ): Promise<ManagedDatabase>;
  /**
   * Refuses all further connections to `database` (terminating open ones),
   * so it can only serve as a template from now on.
   */
  freezeDatabase(database: ManagedDatabase): Promise<void>;
  /** Drops a managed database, terminating its connections. */
  dropDatabase(database: ManagedDatabase): Promise<void>;
  /** Connection URI for `database`, as the admin or the application role. */
  connectionUri(database: ManagedDatabase, role: ConnectionRole): string;
  /** Opens a client; the caller must `end()` it. */
  connect(database: ManagedDatabase, role: ConnectionRole): Promise<Client>;
  /**
   * Waits until the application role's given server processes have exited,
   * so their transactions have committed or rolled back and their locks are
   * released. Terminates stragglers after `timeoutMs`.
   */
  waitForBackendsToExit(
    pids: readonly number[],
    timeoutMs?: number,
    /**
     * Only processes connected to this database count, so a process ID the
     * operating system reused for another trial is never waited for.
     */
    database?: ManagedDatabase,
  ): Promise<void>;
  /**
   * Drops every database and the role this manager created. Safe to call
   * more than once; a failed close can be retried.
   */
  close(): Promise<void>;
}

/**
 * Prepares a disposable server for use: creates the unprivileged application
 * role and returns a manager that only ever creates, copies and drops
 * databases it generated in this run (ADR 0007, ADR 0011).
 */
export async function createDatabaseManager(
  server: PostgresServer,
): Promise<DatabaseManager> {
  const appRole: AppRole = {
    name: generateRoleName(),
    password: randomBytes(18).toString("base64url"),
  };
  assertManagedRoleName(appRole.name);
  const adminPool = new Pool({
    connectionString: buildUri(server, {
      user: server.adminUser,
      password: server.adminPassword,
      database: server.adminDatabase,
    }),
    max: 4,
  });
  // A pooled client whose server process is terminated emits `error`; the
  // pool replaces it, so the event must not crash the process.
  adminPool.on("error", () => undefined);

  let serverVersion: string;
  try {
    serverVersion = await checkServerVersion(adminPool);
    await adminPool.query(
      `CREATE ROLE ${escapeIdentifier(appRole.name)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${escapeLiteral(appRole.password)}`,
    );
  } catch (error) {
    await adminPool.end();
    throw error;
  }

  const created = new Map<string, ManagedDatabase>();
  let closing = false;
  let closed: Promise<void> | undefined;

  // CREATE DATABASE ... TEMPLATE fails if the template is being accessed, and
  // concurrent copies of one template contend for it: every database-level
  // statement runs one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation);
    queue = next.catch(() => undefined);
    return next;
  };

  const assertOwned = (database: ManagedDatabase): void => {
    assertManagedDatabaseName(database.name);
    if (!created.has(database.name)) {
      throw new BackfillLabError(
        `Refusing to use database "${database.name}": this run did not create it.`,
        { code: "DATABASE_UNSAFE_TARGET" },
      );
    }
  };

  const create = (kind: DatabaseKind, template?: ManagedDatabase) =>
    serialized(async () => {
      if (closing) {
        throw new Error("The database manager is closed");
      }
      if (template !== undefined) {
        assertOwned(template);
      }
      const database: ManagedDatabase = {
        name: generateDatabaseName(kind),
        kind,
      };
      assertManagedDatabaseName(database.name);
      const templateClause =
        template === undefined
          ? ""
          : ` TEMPLATE ${escapeIdentifier(template.name)}`;
      await adminPool.query(
        `CREATE DATABASE ${escapeIdentifier(database.name)} OWNER ${escapeIdentifier(appRole.name)}${templateClause}`,
      );
      created.set(database.name, database);
      return database;
    });

  const drop = async (database: ManagedDatabase): Promise<void> => {
    assertOwned(database);
    await adminPool.query(
      `DROP DATABASE IF EXISTS ${escapeIdentifier(database.name)} WITH (FORCE)`,
    );
    created.delete(database.name);
  };

  const connectionUri = (
    database: ManagedDatabase,
    role: ConnectionRole,
  ): string => {
    assertOwned(database);
    return buildUri(server, {
      user: role === "admin" ? server.adminUser : appRole.name,
      password: role === "admin" ? server.adminPassword : appRole.password,
      database: database.name,
    });
  };

  /** The given pids that still belong to the application role. */
  const liveBackends = async (
    pids: readonly number[],
    database: ManagedDatabase | undefined,
  ): Promise<number[]> => {
    const { rows } = await adminPool.query<{ pid: number }>(
      `SELECT pid FROM pg_stat_activity
        WHERE pid = ANY($1::int[]) AND usename = $2 AND pid <> pg_backend_pid()
          AND ($3::text IS NULL OR datname = $3)`,
      [pids, appRole.name, database?.name ?? null],
    );
    return rows.map((row) => row.pid);
  };

  const pollUntilGone = async (
    pids: readonly number[],
    deadline: number,
    database: ManagedDatabase | undefined,
  ): Promise<number[]> => {
    for (;;) {
      const live = await liveBackends(pids, database);
      if (live.length === 0 || Date.now() >= deadline) {
        return live;
      }
      await delay(10);
    }
  };

  return {
    server,
    appRole,
    serverVersion,
    createDatabase: (kind) => create(kind),
    cloneDatabase: (source, kind) => create(kind, source),
    freezeDatabase: (database) =>
      serialized(async () => {
        assertOwned(database);
        const name = escapeIdentifier(database.name);
        await adminPool.query(
          `ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS false`,
        );
        await adminPool.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1",
          [database.name],
        );
      }),
    dropDatabase: (database) => serialized(() => drop(database)),
    connectionUri,
    async connect(database, role) {
      const client = new Client({
        connectionString: connectionUri(database, role),
      });
      await client.connect();
      return client;
    },
    async waitForBackendsToExit(pids, timeoutMs = 5_000, database) {
      if (pids.length === 0) {
        return;
      }
      const lingering = await pollUntilGone(
        pids,
        Date.now() + timeoutMs,
        database,
      );
      if (lingering.length === 0) {
        return;
      }
      await adminPool.query(
        "SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid",
        [lingering],
      );
      // pg_terminate_backend only signals: a backend leaves pg_stat_activity
      // once its transaction has rolled back and its locks are released.
      const survivors = await pollUntilGone(
        lingering,
        Date.now() + timeoutMs,
        database,
      );
      if (survivors.length > 0) {
        throw new Error(
          `PostgreSQL processes ${survivors.join(", ")} did not exit after being terminated`,
        );
      }
    },
    close() {
      closing = true;
      closed ??= serialized(async () => {
        for (const database of [...created.values()]) {
          await drop(database);
        }
        await adminPool.query(
          `DROP ROLE IF EXISTS ${escapeIdentifier(appRole.name)}`,
        );
        await adminPool.end();
      }).catch((error: unknown) => {
        closed = undefined;
        throw error;
      });
      return closed;
    },
  };
}

async function checkServerVersion(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ version: string; num: string }>(
    "SELECT current_setting('server_version') AS version, current_setting('server_version_num') AS num",
  );
  const version = (rows[0]?.version ?? "").split(" ", 1)[0] ?? "";
  if (Number(rows[0]?.num ?? 0) < MINIMUM_SERVER_VERSION_NUM) {
    throw new BackfillLabError(
      `PostgreSQL ${version} is not supported: BackfillLab needs PostgreSQL 13 or newer. Choose a newer image in the scenario's postgres.image.`,
      { code: "DATABASE_UNSUPPORTED_VERSION" },
    );
  }
  return version;
}

interface UriParts {
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

function buildUri(server: PostgresServer, parts: UriParts): string {
  const user = encodeURIComponent(parts.user);
  const password = encodeURIComponent(parts.password);
  const database = encodeURIComponent(parts.database);
  return `postgres://${user}:${password}@${server.host}:${server.port}/${database}`;
}
