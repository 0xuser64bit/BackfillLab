import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from "@testcontainers/postgresql";
import type { TestProject } from "vitest/node";
import { POSTGRES_IMAGE } from "../../support/postgres-image.ts";

// Vitest globalSetup for the `integration` project: starts ONE disposable
// PostgreSQL container per test run and shares its admin URI with test
// workers via `provide`/`inject`. Tests never use it directly; they call
// `createTestDatabase()` (test/support/test-database.ts) to get an isolated
// database. Testcontainers' Ryuk reaper removes the container even if the
// process is killed before `teardown` runs.

let container: StartedPostgreSqlContainer | undefined;

export async function setup(project: TestProject): Promise<void> {
  try {
    container = await new PostgreSqlContainer(POSTGRES_IMAGE).start();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      [
        `Could not start the ${POSTGRES_IMAGE} test container: ${reason}`,
        "Integration tests need a running Docker-compatible runtime (check `docker info`) and network access to pull the image on first use.",
        "Run `pnpm test:unit` to run only the tests that do not need Docker.",
      ].join("\n"),
      { cause: error },
    );
  }

  project.provide("postgresAdminUri", container.getConnectionUri());
}

export async function teardown(): Promise<void> {
  await container?.stop();
  container = undefined;
}
