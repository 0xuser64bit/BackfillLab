import { describe, expect, it } from "vitest";
import { describeSqlError, postgresSeed } from "../../../src/engine/setup.ts";

describe("describeSqlError", () => {
  it("adds the SQLSTATE and the line the error position points at", () => {
    const sql = "SELECT 1;\nSELECT * FROM missing;\nSELECT 2;";
    const error = Object.assign(
      new Error('relation "missing" does not exist'),
      {
        code: "42P01",
        position: String(sql.indexOf("missing") + 1),
      },
    );

    expect(describeSqlError(error, sql)).toBe(
      'relation "missing" does not exist (SQLSTATE 42P01) at line 2: SELECT * FROM missing;',
    );
  });

  it("adds the SQLSTATE when the error has no position", () => {
    const error = Object.assign(
      new Error("duplicate key value violates unique constraint"),
      { code: "23505" },
    );

    expect(describeSqlError(error, "INSERT INTO t VALUES (1)")).toBe(
      "duplicate key value violates unique constraint (SQLSTATE 23505)",
    );
  });

  it("describes errors without a position or code, and non-errors", () => {
    expect(describeSqlError(new Error("boom"), "SELECT 1")).toBe("boom");
    expect(describeSqlError("text", "SELECT 1")).toBe("text");
  });
});

describe("postgresSeed", () => {
  it("maps every seed into setseed's range", () => {
    expect(postgresSeed(0)).toBe(0);
    expect(postgresSeed(2 ** 32 - 1)).toBeLessThan(1);
    expect(postgresSeed(2 ** 31)).toBe(0.5);
  });
});
