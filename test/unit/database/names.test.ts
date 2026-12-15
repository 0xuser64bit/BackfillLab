import { describe, expect, it } from "vitest";
import {
  assertManagedDatabaseName,
  assertManagedRoleName,
  DATABASE_KINDS,
  generateDatabaseName,
  generateRoleName,
  isManagedDatabaseName,
} from "../../../src/database/names.ts";

describe("managed database names", () => {
  it.each(DATABASE_KINDS)(
    "generates unique %s names the guard accepts",
    (kind) => {
      const first = generateDatabaseName(kind);
      const second = generateDatabaseName(kind);

      expect(first).toMatch(new RegExp(`^bfl_${kind}_[0-9a-f]{16}$`));
      expect(first).not.toBe(second);
      expect(isManagedDatabaseName(first)).toBe(true);
      expect(() => assertManagedDatabaseName(first)).not.toThrow();
    },
  );

  it.each([
    "postgres",
    "template1",
    "app_production",
    "bfl_test_0123456789abcdef",
    "bfl_trial_0123456789ABCDEF",
    "bfl_trial_0123456789abcdef; DROP DATABASE postgres",
    "bfl_trial_0123456789abcde",
    "bfl_trial_0123456789abcdef0",
    "xbfl_trial_0123456789abcdef",
  ])("refuses to treat %j as a managed database", (name) => {
    expect(isManagedDatabaseName(name)).toBe(false);
    expect(() => assertManagedDatabaseName(name)).toThrow(
      expect.objectContaining({
        name: "BackfillLabError",
        code: "DATABASE_UNSAFE_TARGET",
      }),
    );
  });

  it("generates role names the role guard accepts", () => {
    expect(() => assertManagedRoleName(generateRoleName())).not.toThrow();
  });

  it.each([
    "postgres",
    "bfl_app_0123456789ABCDEF",
    "bfl_app_0123456789abcde",
    "bfl_app_0123456789abcdef0",
    "bfl_app_0123456789abcdef; DROP ROLE postgres",
  ])("refuses to treat %j as a managed role", (name) => {
    expect(() => assertManagedRoleName(name)).toThrow(
      expect.objectContaining({ code: "DATABASE_UNSAFE_TARGET" }),
    );
  });
});
