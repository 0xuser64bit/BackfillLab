import { describe, expect, it } from "vitest";
import { checkProtectedPath } from "../../../.claude/hooks/guard-protected-files.ts";

const vendored = ["supabase-postgres-best-practices"];

describe("checkProtectedPath", () => {
  it.each([
    [".env", "secrets"],
    [".env.local", "secrets"],
    ["config/.env.production", "secrets"],
    ["pnpm-lock.yaml", "generated"],
    ["skills-lock.json", "skills CLI"],
    [".claude/skills/supabase-postgres-best-practices/SKILL.md", "skills CLI"],
    ["dist/cli/main.js", "build output"],
  ])("protects %s", (relativePath, reasonFragment) => {
    expect(checkProtectedPath(relativePath, vendored)).toContain(
      reasonFragment,
    );
  });

  it.each([
    ".env.example",
    "src/cli/program.ts",
    "package.json",
    ".claude/skills/backfill-domain-knowledge/SKILL.md",
    "docs/dist/notes.md",
    "pnpm-workspace.yaml",
  ])("allows %s", (relativePath) => {
    expect(checkProtectedPath(relativePath, vendored)).toBeUndefined();
  });
});
