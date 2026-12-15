import { describe, expect, it } from "vitest";
import { takesBlockingLock } from "../../../src/runner/proxy.ts";

describe("takesBlockingLock", () => {
  it.each([
    ["ALTER TABLE", "ALTER TABLE accounts ADD COLUMN note text"],
    ["LOCK TABLE", "LOCK TABLE accounts IN EXCLUSIVE MODE"],
    ["TRUNCATE TABLE", "TRUNCATE accounts"],
    ["DROP TABLE", "DROP TABLE old_accounts"],
    ["CREATE INDEX", "CREATE INDEX accounts_email ON accounts (email)"],
    ["REFRESH MATERIALIZED VIEW", "REFRESH MATERIALIZED VIEW totals"],
    ["VACUUM", "VACUUM FULL accounts"],
    ["REINDEX", "REINDEX TABLE accounts"],
    ["CLUSTER", "CLUSTER accounts USING accounts_pkey"],
    ["DROP INDEX", "DROP INDEX accounts_email"],
  ])("flags %s (%s)", (tag, sql) => {
    expect(takesBlockingLock(tag, sql)).toBe(true);
  });

  it.each([
    [
      "CREATE INDEX",
      "CREATE INDEX CONCURRENTLY accounts_email ON accounts (email)",
    ],
    [
      "REFRESH MATERIALIZED VIEW",
      "REFRESH MATERIALIZED VIEW CONCURRENTLY totals",
    ],
    ["VACUUM", "VACUUM accounts"],
    ["REINDEX", "REINDEX TABLE CONCURRENTLY accounts"],
    ["DROP INDEX", "DROP INDEX CONCURRENTLY accounts_email"],
    ["UPDATE 500", "UPDATE accounts SET a = 1 WHERE id <= 500"],
    ["CREATE TABLE", "CREATE TABLE IF NOT EXISTS progress (id int)"],
  ])("does not flag %s (%s)", (tag, sql) => {
    expect(takesBlockingLock(tag, sql)).toBe(false);
  });
});
