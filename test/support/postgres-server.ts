import { inject, onTestFinished } from "vitest";
import {
  createDatabaseManager,
  type DatabaseManager,
} from "../../src/database/manager.ts";
import type { PostgresServer } from "../../src/database/server.ts";
import { POSTGRES_IMAGE } from "./postgres-image.ts";

/**
 * The run's disposable test container, described as a `PostgresServer` so
 * product modules can be tested against it. Stopping it is the global
 * setup's job, so `stop()` does nothing here.
 */
export function testPostgresServer(): PostgresServer {
  const uri = new URL(inject("postgresAdminUri"));
  return {
    image: POSTGRES_IMAGE,
    host: uri.hostname,
    port: Number(uri.port),
    adminUser: decodeURIComponent(uri.username),
    adminPassword: decodeURIComponent(uri.password),
    adminDatabase: uri.pathname.slice(1),
    stop: async () => undefined,
  };
}

/**
 * Creates a database manager on the test container and closes it (dropping
 * its databases and role) when the current test finishes.
 */
export async function createTestDatabaseManager(): Promise<DatabaseManager> {
  const manager = await createDatabaseManager(testPostgresServer());
  onTestFinished(() => manager.close());
  return manager;
}
