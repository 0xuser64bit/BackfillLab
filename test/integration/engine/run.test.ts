import { dirname, join } from "node:path";
import { execPath } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { PostgresServer } from "../../../src/database/server.ts";
import { runAll, type ServerEvent } from "../../../src/engine/run.ts";
import type { Scenario } from "../../../src/scenario/scenario.ts";
import { testPostgresServer } from "../../support/postgres-server.ts";

const FIXTURES = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/backfills",
);

/** A small passing scenario: only the clean runs, no trials. */
function scenario(name: string, image: string): Scenario {
  return {
    name,
    description: undefined,
    file: join(FIXTURES, `${name}.scenario.ts`),
    directory: FIXTURES,
    schema: [
      {
        kind: "sql",
        sql: "CREATE TABLE products (id integer PRIMARY KEY, name text NOT NULL, price numeric(12, 2) NOT NULL)",
        source: "inline SQL",
      },
    ],
    seed: [
      {
        kind: "sql",
        sql: "INSERT INTO products SELECT id, 'product ' || id, id * 1.25 FROM generate_series(1, 10) AS id",
        source: "inline SQL",
      },
    ],
    backfill: {
      command: [execPath, join(FIXTURES, "prices.mjs")],
      cwd: FIXTURES,
      env: { MODE: "safe", BATCH_SIZE: "5" },
      inheritEnv: [],
      timeoutMs: 10_000,
    },
    invariants: [],
    faults: { trials: 0, kinds: ["crash"], maxRestarts: 1 },
    rerun: false,
    concurrentWrites: undefined,
    compare: { ignoreTables: [], ignoreColumns: {} },
    limits: {
      maxRowsPerCommit: undefined,
      maxTransactionDurationMs: undefined,
      forbidBlockingLocks: false,
    },
    postgres: { image },
  };
}

/** The test container under any image name, recording starts and stops. */
function recordingServers(server: () => PostgresServer = testPostgresServer) {
  const log: string[] = [];
  const startServer = (image: string) => {
    log.push(`start ${image}`);
    return Promise.resolve({
      ...server(),
      image,
      stop: async () => {
        log.push(`stop ${image}`);
      },
    });
  };
  return { log, startServer };
}

describe("runAll", () => {
  it("stops after the first failing scenario and before later images when bail is set", async () => {
    const { log, startServer } = recordingServers();
    const passing = scenario("a", "postgres:17-alpine");
    const failing: Scenario = {
      ...scenario("fails", "postgres:17-alpine"),
      backfill: {
        ...scenario("fails", "postgres:17-alpine").backfill,
        command: [execPath, "-e", "process.exit(3)"],
      },
    };
    const skipped = scenario("after", "postgres:17-alpine");
    const otherImage = scenario("other", "postgres:16-alpine");

    const outcome = await runAll({
      scenarios: [passing, failing, skipped, otherImage],
      seed: 1,
      environment: {},
      parallelism: 2,
      startServer,
      bail: true,
    });

    expect(log).toEqual([
      "start postgres:17-alpine",
      "stop postgres:17-alpine",
    ]);
    expect(
      outcome.results.map((result) => [result.name, result.passed]),
    ).toEqual([
      ["a", true],
      ["fails", false],
    ]);
  });

  it("starts one server per image, stops each, and keeps the given order", async () => {
    const { log, startServer } = recordingServers();
    const events: ServerEvent["state"][] = [];

    const outcome = await runAll({
      scenarios: [
        scenario("a", "postgres:17-alpine"),
        scenario("b", "postgres:16-alpine"),
        scenario("c", "postgres:17-alpine"),
      ],
      seed: 1,
      environment: {},
      parallelism: 2,
      startServer,
      onEvent: (event) => {
        if (event.type === "server") {
          events.push(event.state);
        }
      },
    });

    expect(log).toEqual([
      "start postgres:17-alpine",
      "stop postgres:17-alpine",
      "start postgres:16-alpine",
      "stop postgres:16-alpine",
    ]);
    expect(events).toEqual([
      "starting",
      "ready",
      "stopping",
      "starting",
      "ready",
      "stopping",
    ]);
    expect(
      outcome.results.map((result) => [result.name, result.passed]),
    ).toEqual([
      ["a", true],
      ["b", true],
      ["c", true],
    ]);
    expect(outcome.servers.map((server) => server.image)).toEqual([
      "postgres:17-alpine",
      "postgres:16-alpine",
    ]);
  });

  it("runs every scenario on the image given instead of their own", async () => {
    const { log, startServer } = recordingServers();

    await runAll({
      scenarios: [
        scenario("a", "postgres:17-alpine"),
        scenario("b", "postgres:16-alpine"),
      ],
      seed: 1,
      environment: {},
      parallelism: 2,
      image: "postgres:15-alpine",
      startServer,
    });

    expect(log).toEqual([
      "start postgres:15-alpine",
      "stop postgres:15-alpine",
    ]);
  });

  it("stops the server when it cannot be used", async () => {
    const { log, startServer } = recordingServers(() => ({
      ...testPostgresServer(),
      adminPassword: "not-the-password",
    }));

    await expect(
      runAll({
        scenarios: [scenario("a", "postgres:17-alpine")],
        seed: 1,
        environment: {},
        parallelism: 1,
        startServer,
      }),
    ).rejects.toThrow();
    expect(log).toEqual([
      "start postgres:17-alpine",
      "stop postgres:17-alpine",
    ]);
  });
});
