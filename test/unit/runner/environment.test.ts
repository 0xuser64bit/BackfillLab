import { describe, expect, it } from "vitest";
import { buildChildEnvironment } from "../../../src/runner/environment.ts";

const connection = {
  host: "127.0.0.1",
  port: 54321,
  user: "bfl_app_0123456789abcdef",
  password: "p@ss/word",
  database: "bfl_trial_0123456789abcdef",
};

describe("buildChildEnvironment", () => {
  it("withholds everything but an allow-list from the parent environment", () => {
    const environment = buildChildEnvironment({
      parent: {
        PATH: "/usr/bin",
        HOME: "/home/dev",
        AWS_SECRET_ACCESS_KEY: "secret",
        PROD_DATABASE_URL: "postgres://prod.example.test/app",
        NODE_OPTIONS: "--require ./hook.js",
      },
      inherit: [],
      variables: {},
      connection,
      trial: "baseline",
      attempt: 1,
    });

    expect(environment).toMatchObject({ PATH: "/usr/bin", HOME: "/home/dev" });
    expect(environment).not.toHaveProperty("AWS_SECRET_ACCESS_KEY");
    expect(environment).not.toHaveProperty("PROD_DATABASE_URL");
    expect(environment).not.toHaveProperty("NODE_OPTIONS");
  });

  it("passes through variables the scenario names and sets its own", () => {
    const environment = buildChildEnvironment({
      parent: { FEATURE_FLAGS: "a,b", UNNAMED: "x" },
      inherit: ["FEATURE_FLAGS", "MISSING"],
      variables: { BATCH_SIZE: "500" },
      connection,
      trial: "crash-after-commit-3",
      attempt: 2,
    });

    expect(environment).toMatchObject({
      FEATURE_FLAGS: "a,b",
      BATCH_SIZE: "500",
      BACKFILLLAB: "1",
      BACKFILLLAB_TRIAL: "crash-after-commit-3",
      BACKFILLLAB_ATTEMPT: "2",
    });
    expect(environment).not.toHaveProperty("UNNAMED");
    expect(environment).not.toHaveProperty("MISSING");
  });

  it("always points connection settings at the disposable database", () => {
    const environment = buildChildEnvironment({
      parent: {
        DATABASE_URL: "postgres://prod.example.test/app",
        PGHOST: "prod.example.test",
      },
      inherit: ["DATABASE_URL", "PGHOST"],
      variables: {
        PGPASSWORD: "override",
        DATABASE_URL: "postgres://elsewhere",
      },
      connection,
      trial: "baseline",
      attempt: 1,
    });

    const url = new URL(environment["DATABASE_URL"] ?? "");
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.port).toBe("54321");
    expect(decodeURIComponent(url.username)).toBe(connection.user);
    expect(decodeURIComponent(url.password)).toBe(connection.password);
    expect(url.pathname).toBe(`/${connection.database}`);
    expect(url.searchParams.get("sslmode")).toBe("disable");
    expect(environment).toMatchObject({
      PGHOST: "127.0.0.1",
      PGPORT: "54321",
      PGUSER: connection.user,
      PGPASSWORD: connection.password,
      PGDATABASE: connection.database,
      PGSSLMODE: "disable",
    });
  });
});
