import { randomBytes } from "node:crypto";
import { Client, escapeIdentifier } from "pg";
import { inject, onTestFinished } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    /**
     * Superuser connection URI of the disposable PostgreSQL container started
     * by test/integration/setup/postgres-container.ts. Never set from the
     * environment: tests can only reach the container this run provisioned.
     */
    postgresAdminUri: string;
  }
}

const TEST_DATABASE_PREFIX = "bfl_test_";
const TEST_DATABASE_NAME = /^bfl_test_[0-9a-f]{16}$/;

export interface TestDatabase {
  /** Randomly generated name, unique per call (`bfl_test_<16 hex chars>`). */
  readonly name: string;
  /** Connection URI for this database only. */
  readonly connectionUri: string;
  /** Opens a client to this database. It is closed automatically after the test. */
  connect(): Promise<Client>;
}

/**
 * Creates an empty, uniquely named database in the run's disposable
 * PostgreSQL container and drops it when the current test finishes.
 *
 * Must be called from inside a test (not from `beforeAll`), because cleanup
 * is registered with `onTestFinished`. Clients opened via `connect()` are
 * closed before the database is dropped.
 */
export async function createTestDatabase(): Promise<TestDatabase> {
  const adminUri = inject("postgresAdminUri");
  const name = `${TEST_DATABASE_PREFIX}${randomBytes(8).toString("hex")}`;
  const clients = new Set<Client>();

  await runAdminStatement(
    adminUri,
    `CREATE DATABASE ${escapeIdentifier(name)}`,
  );

  onTestFinished(async () => {
    await Promise.allSettled([...clients].map((client) => client.end()));
    await dropTestDatabase(adminUri, name);
  });

  const connectionUri = withDatabaseName(adminUri, name);

  return {
    name,
    connectionUri,
    async connect() {
      const client = new Client({ connectionString: connectionUri });
      // Track before connecting so a half-open client is still closed.
      clients.add(client);
      await client.connect();
      return client;
    },
  };
}

async function dropTestDatabase(adminUri: string, name: string): Promise<void> {
  // Defense in depth: this helper must only ever drop databases it created.
  if (!TEST_DATABASE_NAME.test(name)) {
    throw new Error(`Refusing to drop non-test database "${name}"`);
  }
  await runAdminStatement(
    adminUri,
    `DROP DATABASE IF EXISTS ${escapeIdentifier(name)} WITH (FORCE)`,
  );
}

async function runAdminStatement(adminUri: string, sql: string): Promise<void> {
  const admin = new Client({ connectionString: adminUri });
  await admin.connect();
  try {
    await admin.query(sql);
  } finally {
    await admin.end();
  }
}

function withDatabaseName(connectionUri: string, databaseName: string): string {
  const url = new URL(connectionUri);
  url.pathname = `/${databaseName}`;
  return url.toString();
}
