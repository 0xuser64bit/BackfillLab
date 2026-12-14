import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

/** Runs a hook script the way Claude Code does: JSON on stdin. */
function runHook(script: string, input: unknown) {
  const result = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL(`../../../.claude/hooks/${script}`, import.meta.url),
      ),
    ],
    { input: typeof input === "string" ? input : JSON.stringify(input) },
  );
  return { status: result.status, stderr: result.stderr.toString() };
}

describe("hook scripts (child process)", () => {
  it("guard-bash exits 2 with the reason on stderr for a blocked command", () => {
    const result = runHook("guard-bash.ts", {
      tool_name: "Bash",
      tool_input: { command: "git push --force" },
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Blocked by repository policy");
  });

  it("guard-bash exits 0 silently for an allowed command", () => {
    const result = runHook("guard-bash.ts", {
      tool_name: "Bash",
      tool_input: { command: "pnpm verify" },
    });

    expect(result).toEqual({ status: 0, stderr: "" });
  });

  it("guard-protected-files resolves absolute paths against the repository", () => {
    const result = runHook("guard-protected-files.ts", {
      cwd: repositoryRoot,
      tool_name: "Edit",
      tool_input: { file_path: `${repositoryRoot}pnpm-lock.yaml` },
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("pnpm-lock.yaml is generated");
  });

  it("guard-protected-files ignores files outside the repository", () => {
    const result = runHook("guard-protected-files.ts", {
      cwd: repositoryRoot,
      tool_name: "Write",
      tool_input: { file_path: "/tmp/elsewhere/.env" },
    });

    expect(result).toEqual({ status: 0, stderr: "" });
  });

  it("fails closed on malformed input", () => {
    const result = runHook("guard-bash.ts", "not json");

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("blocking to stay safe");
  });
});
