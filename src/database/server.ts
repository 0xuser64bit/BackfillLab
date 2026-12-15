import { randomBytes } from "node:crypto";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { BackfillLabError } from "../shared/errors.ts";

/** PostgreSQL image used when a scenario does not choose one. */
export const DEFAULT_POSTGRES_IMAGE = "postgres:18.7-alpine";

const ADMIN_USER = "backfilllab";
const ADMIN_DATABASE = "postgres";

/**
 * Server settings for a disposable database. Durability settings are off:
 * BackfillLab interrupts clients, never the server, so crash safety of the
 * server itself is irrelevant and turning it off makes every trial faster.
 */
const SERVER_SETTINGS: Readonly<Record<string, string>> = {
  fsync: "off",
  synchronous_commit: "off",
  full_page_writes: "off",
  max_connections: "300",
};

/**
 * A disposable PostgreSQL server that BackfillLab provisioned for this run.
 *
 * Only `startPostgresServer` creates one in product code: it is the single
 * way the rest of the system obtains a server to work on (ADR 0007).
 */
export interface PostgresServer {
  /** Image the server runs, for example `postgres:18.7-alpine`. */
  readonly image: string;
  readonly host: string;
  readonly port: number;
  /** Superuser of the disposable server. */
  readonly adminUser: string;
  readonly adminPassword: string;
  /** Maintenance database the superuser connects to. */
  readonly adminDatabase: string;
  /** Stops and removes the server. Safe to call more than once. */
  stop(): Promise<void>;
}

export interface StartPostgresServerOptions {
  readonly image: string;
}

/**
 * Starts a disposable PostgreSQL server in a container.
 *
 * Testcontainers' reaper removes the container even if this process dies
 * before `stop()` runs, so an interrupted run cannot leak a database server.
 */
const SHARED_MEMORY_BYTES = 512 * 1024 * 1024;

export async function startPostgresServer(
  options: StartPostgresServerOptions,
): Promise<PostgresServer> {
  const command = [
    "postgres",
    ...Object.entries(SERVER_SETTINGS).flatMap(([name, value]) => [
      "-c",
      `${name}=${value}`,
    ]),
  ];

  // Docker publishes the port on every interface, so the superuser password
  // must not be guessable by anyone else on the network.
  const adminPassword = randomBytes(24).toString("base64url");
  let container: Awaited<ReturnType<PostgreSqlContainer["start"]>>;
  try {
    container = await new PostgreSqlContainer(options.image)
      .withUsername(ADMIN_USER)
      .withPassword(adminPassword)
      .withDatabase(ADMIN_DATABASE)
      .withCommand(command)
      .withLabels({ "dev.backfilllab.managed": "true" })
      // Docker's default /dev/shm (64 MB) is too small for parallel trials
      // running parallel hash joins ("could not resize shared memory").
      .withSharedMemorySize(SHARED_MEMORY_BYTES)
      .start();
  } catch (error) {
    throw describeStartFailure(options.image, error);
  }

  let stopped: Promise<void> | undefined;
  return {
    image: options.image,
    host: container.getHost(),
    port: container.getPort(),
    adminUser: ADMIN_USER,
    adminPassword,
    adminDatabase: ADMIN_DATABASE,
    stop() {
      stopped ??= container.stop().then(() => undefined);
      return stopped;
    },
  };
}

/** Turns a container start failure into an actionable, user-facing error. */
export function describeStartFailure(
  image: string,
  error: unknown,
): BackfillLabError {
  const reason = error instanceof Error ? error.message : String(error);
  const runtimeMissing =
    /container runtime strategy|Cannot connect to the Docker daemon|docker\.sock/i.test(
      reason,
    );
  const hint = runtimeMissing
    ? "BackfillLab runs PostgreSQL in Docker. Start Docker (or another Docker-compatible runtime) and check `docker info`, then run `backfilllab doctor`."
    : `Check that the image "${image}" exists and can be pulled, then run \`backfilllab doctor\`.`;
  return new BackfillLabError(
    `Could not start a disposable PostgreSQL server (${image}): ${firstLine(reason)}\n${hint}`,
    {
      code: runtimeMissing
        ? "DATABASE_RUNTIME_UNAVAILABLE"
        : "DATABASE_START_FAILED",
      cause: error,
    },
  );
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}
