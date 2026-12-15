import { Client } from "pg";
import { describe, expect, it, onTestFinished } from "vitest";
import { startPostgresServer } from "../../../src/database/server.ts";
import { POSTGRES_IMAGE } from "../../support/postgres-image.ts";

describe("startPostgresServer", () => {
  it("starts a disposable server tuned for throwaway data, and stops it", async () => {
    const server = await startPostgresServer({ image: POSTGRES_IMAGE });
    onTestFinished(() => server.stop());
    const settings = {
      host: server.host,
      port: server.port,
      user: server.adminUser,
      password: server.adminPassword,
      database: server.adminDatabase,
      connectionTimeoutMillis: 2_000,
    };

    const client = new Client(settings);
    await client.connect();
    try {
      const { rows } = await client.query(
        `SELECT current_setting('fsync') AS fsync,
                current_setting('synchronous_commit') AS synchronous_commit,
                current_setting('full_page_writes') AS full_page_writes,
                current_setting('max_connections') AS max_connections`,
      );
      expect(rows).toEqual([
        {
          fsync: "off",
          synchronous_commit: "off",
          full_page_writes: "off",
          max_connections: "300",
        },
      ]);
    } finally {
      await client.end();
    }

    expect(server.adminPassword).toMatch(/^[\w-]{32}$/);
    await server.stop();
    await expect(new Client(settings).connect()).rejects.toThrow();
    await expect(server.stop()).resolves.toBeUndefined();
  });
});
