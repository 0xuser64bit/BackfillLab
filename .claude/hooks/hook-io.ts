import { text } from "node:stream/consumers";

/** The subset of Claude Code's PreToolUse hook input these guards read. */
export interface HookInput {
  readonly cwd?: string;
  readonly tool_name?: string;
  readonly tool_input?: {
    readonly command?: unknown;
    readonly file_path?: unknown;
    readonly notebook_path?: unknown;
  };
}

/** Returns a reason to block the tool call, or undefined to allow it. */
export type Guard = (input: HookInput) => string | undefined;

/**
 * Runs a guard as a Claude Code command hook: reads the JSON input from
 * stdin and blocks the tool call (exit code 2, reason on stderr) when the
 * guard returns a reason. Any internal error also blocks: a safety check
 * that cannot run must fail closed.
 */
export async function runGuard(guard: Guard): Promise<void> {
  try {
    const input = JSON.parse(await text(process.stdin)) as HookInput;
    const reason = guard(input);
    if (reason !== undefined) {
      process.stderr.write(`Blocked by repository policy: ${reason}\n`);
      process.exitCode = 2;
    }
  } catch (error) {
    process.stderr.write(
      `Repository hook failed, blocking to stay safe: ${String(error)}\n`,
    );
    process.exitCode = 2;
  }
}
