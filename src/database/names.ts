import { randomBytes } from "node:crypto";
import { BackfillLabError } from "../shared/errors.ts";

/**
 * Kinds of databases BackfillLab provisions. The kind is part of the name so
 * a leftover database explains itself in `\l`.
 */
export const DATABASE_KINDS = ["template", "trial", "reference"] as const;

export type DatabaseKind = (typeof DATABASE_KINDS)[number];

const MANAGED_DATABASE_NAME = /^bfl_(template|trial|reference)_[0-9a-f]{16}$/;
const MANAGED_ROLE_NAME = /^bfl_app_[0-9a-f]{16}$/;

/** Returns a fresh, random database name of the given kind. */
export function generateDatabaseName(kind: DatabaseKind): string {
  return `bfl_${kind}_${randomBytes(8).toString("hex")}`;
}

/** Returns a fresh, random name for the unprivileged application role. */
export function generateRoleName(): string {
  return `bfl_app_${randomBytes(8).toString("hex")}`;
}

/** True when `name` has the shape of a database BackfillLab generated. */
export function isManagedDatabaseName(name: string): boolean {
  return MANAGED_DATABASE_NAME.test(name);
}

/**
 * Fails closed unless `name` is a database name BackfillLab generated.
 * Every destructive statement goes through this guard (ADR 0007).
 */
export function assertManagedDatabaseName(name: string): void {
  if (!isManagedDatabaseName(name)) {
    throw new BackfillLabError(
      `Refusing to operate on database "${name}": BackfillLab only touches databases it provisioned.`,
      { code: "DATABASE_UNSAFE_TARGET" },
    );
  }
}

/** Fails closed unless `name` is a role name BackfillLab generated. */
export function assertManagedRoleName(name: string): void {
  if (!MANAGED_ROLE_NAME.test(name)) {
    throw new BackfillLabError(
      `Refusing to operate on role "${name}": BackfillLab only touches roles it created.`,
      { code: "DATABASE_UNSAFE_TARGET" },
    );
  }
}
