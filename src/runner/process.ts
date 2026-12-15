import { spawn } from "node:child_process";
import { platform } from "node:os";
import { kill } from "node:process";

export interface CommandSpec {
  /** Executable followed by its arguments. No shell is involved. */
  readonly command: readonly [string, ...string[]];
  readonly cwd: string;
  /** The complete environment of the process; nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface CommandResult {
  /** Exit code, or `null` when the process ended by signal or never started. */
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** True when BackfillLab ended the process because it ran too long. */
  readonly timedOut: boolean;
  /** True when BackfillLab killed the process (fault injection or timeout). */
  readonly killed: boolean;
  readonly durationMs: number;
  /** Last part of standard output. */
  readonly stdout: string;
  /** Last part of standard error. */
  readonly stderr: string;
  /** Why the process could not be started (for example, command not found). */
  readonly spawnError?: string;
}

export interface RunningCommand {
  readonly pid: number | undefined;
  /** Kills the process and every process it started (its process group). */
  kill(): void;
  readonly result: Promise<CommandResult>;
}

export interface StartCommandOptions {
  /** Receives output as it arrives, for `--verbose`. */
  readonly onOutput?: (stream: "stdout" | "stderr", text: string) => void;
  /** Characters of each stream to keep. */
  readonly tailLength?: number;
}

const DEFAULT_TAIL_LENGTH = 8_192;
/** After the process exits, how long to wait for its output pipes to close. */
const PIPE_CLOSE_GRACE_MS = 1_000;
const usesProcessGroups = platform() !== "win32";

/**
 * Starts a backfill command in its own process group.
 *
 * When it exits, processes it left behind in its group are killed too, so a
 * finished attempt can never keep writing to the database.
 */
export function startCommand(
  spec: CommandSpec,
  options: StartCommandOptions = {},
): RunningCommand {
  const tailLength = options.tailLength ?? DEFAULT_TAIL_LENGTH;
  const started = performance.now();
  const [executable, ...args] = spec.command;
  const child = spawn(executable, args, {
    cwd: spec.cwd,
    env: { ...spec.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: usesProcessGroups,
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  let killed = false;
  let timedOut = false;

  const killGroup = () => {
    if (child.pid === undefined) {
      return;
    }
    try {
      // Signalling the negative pid reaches the whole process group. This
      // sends a signal to a child we started; it does not touch our own
      // process state.
      kill(usesProcessGroups ? -child.pid : child.pid, "SIGKILL");
    } catch {
      // The group is already gone.
    }
  };

  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text: string) => {
    stdout = (stdout + text).slice(-tailLength);
    options.onOutput?.("stdout", text);
  });
  child.stderr.on("data", (text: string) => {
    stderr = (stderr + text).slice(-tailLength);
    options.onOutput?.("stderr", text);
  });

  const timer = setTimeout(() => {
    timedOut = true;
    killed = true;
    killGroup();
  }, spec.timeoutMs);

  const result = new Promise<CommandResult>((resolve) => {
    const finish = (
      exitCode: number | null,
      signal: string | null,
      spawnError?: string,
    ) => {
      clearTimeout(timer);
      resolve({
        exitCode,
        signal,
        timedOut,
        killed,
        durationMs: Math.round(performance.now() - started),
        stdout,
        stderr,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    };

    child.once("error", (error) => {
      finish(null, null, error.message);
    });
    child.once("exit", (exitCode, signal) => {
      killGroup();
      let settled = false;
      const settle = () => {
        if (!settled) {
          settled = true;
          finish(exitCode, signal);
        }
      };
      child.once("close", settle);
      setTimeout(settle, PIPE_CLOSE_GRACE_MS).unref();
    });
  });

  return {
    pid: child.pid,
    kill() {
      killed = true;
      killGroup();
    },
    result,
  };
}

/** Describes how a command ended, for reports: "exit 0", "killed", "timed out". */
export function describeCommandResult(result: CommandResult): string {
  if (result.spawnError !== undefined) {
    return `failed to start: ${result.spawnError}`;
  }
  if (result.timedOut) {
    return "timed out";
  }
  if (result.killed) {
    return "killed";
  }
  if (result.exitCode !== null) {
    return `exit ${result.exitCode}`;
  }
  return `ended by ${result.signal ?? "unknown signal"}`;
}
