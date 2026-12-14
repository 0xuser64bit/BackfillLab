import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type HookInput, runGuard } from "./hook-io.ts";

// PreToolUse guard for file-editing tools. Blocks edits to files that must
// only change through their owning tool, and to environment files that may
// hold secrets.

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Returns why the repository-relative `relativePath` must not be edited by
 * an agent, or undefined if it may. `vendoredSkills` are the skill names
 * recorded in skills-lock.json.
 */
export function checkProtectedPath(
  relativePath: string,
  vendoredSkills: readonly string[],
): string | undefined {
  const normalized = relativePath.split(path.sep).join("/");
  const name = path.posix.basename(normalized);

  if (/^\.env(\..+)?$/.test(name) && name !== ".env.example") {
    return `${normalized} may contain secrets and must not be written by an agent.`;
  }
  if (normalized === "pnpm-lock.yaml") {
    return "pnpm-lock.yaml is generated; change package.json or run pnpm add/remove/update instead.";
  }
  if (
    normalized === "skills-lock.json" ||
    vendoredSkills.some((skill) =>
      normalized.startsWith(`.claude/skills/${skill}/`),
    )
  ) {
    return "vendored skills are managed by the skills CLI; re-run the pinned install (docs/development/setup.md) instead of editing.";
  }
  if (normalized.startsWith("dist/")) {
    return "dist/ is build output; edit src/ and run pnpm build.";
  }
  return undefined;
}

function readVendoredSkills(): string[] {
  try {
    const lock = JSON.parse(
      readFileSync(path.join(repositoryRoot, "skills-lock.json"), "utf8"),
    ) as { skills?: object };
    return Object.keys(lock.skills ?? {});
  } catch {
    return [];
  }
}

export function guardProtectedFiles(input: HookInput): string | undefined {
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  if (typeof target !== "string") {
    return undefined;
  }
  const absolute = path.resolve(input.cwd ?? repositoryRoot, target);
  const relative = path.relative(repositoryRoot, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    return undefined;
  }
  return checkProtectedPath(relative, readVendoredSkills());
}

if (import.meta.main) {
  await runGuard(guardProtectedFiles);
}
