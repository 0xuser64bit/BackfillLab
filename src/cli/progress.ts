import type { ServerEvent } from "../engine/run.ts";
import type { RunEvent } from "../engine/run-scenario.ts";

export interface Progress {
  readonly onEvent: (event: RunEvent | ServerEvent) => void;
  /** Clears a pending status line before other output is written. */
  readonly clear: () => void;
}

/**
 * Reports progress on stderr: one updating line on a terminal, one line per
 * phase otherwise (so CI logs stay short).
 */
export function createProgress(options: {
  readonly write: (text: string) => void;
  readonly interactive: boolean;
}): Progress {
  let pending = false;
  const status = (text: string) => {
    if (options.interactive) {
      options.write(`\r\u001b[2K${text}`);
      pending = true;
    } else {
      options.write(`${text}\n`);
    }
  };
  const clear = () => {
    if (pending) {
      options.write("\r\u001b[2K");
      pending = false;
    }
  };

  return {
    clear,
    onEvent(event) {
      if (event.type === "server") {
        if (event.state === "starting") {
          status(`Starting disposable PostgreSQL (${event.image})…`);
        } else if (event.state === "ready" && !options.interactive) {
          status(`PostgreSQL ${event.version ?? ""} is ready.`);
        } else if (event.state === "stopping") {
          status("Removing disposable databases…");
        }
        return;
      }
      if (event.type === "phase") {
        const text = {
          setup: "creating the schema and seed data",
          "clean-runs": "running the backfill twice without faults",
          trials: `running ${event.trials ?? 0} trials`,
          cleanup: "dropping its databases",
        }[event.phase];
        status(`${event.scenario}: ${text}…`);
        return;
      }
      if (options.interactive) {
        status(
          `${event.scenario}: ${event.finished}/${event.total} trials done (${event.trial.id} ${event.trial.passed ? "passed" : "FAILED"})`,
        );
      } else if (!event.trial.passed) {
        status(`${event.scenario}: ${event.trial.id} failed`);
      }
    },
  };
}

/**
 * Prefixes every line of interleaved output streams with their source, for
 * example `[crash@3 stderr] connecting…`. A line split across chunks is
 * held until it is complete (or until `flush`), so it is never shown as two.
 */
export function createLinePrefixer(write: (text: string) => void): {
  readonly write: (source: string, text: string) => void;
  readonly flush: () => void;
} {
  const partial = new Map<string, string>();
  return {
    write(source, text) {
      const lines = `${partial.get(source) ?? ""}${text}`.split("\n");
      const rest = lines.pop() ?? "";
      if (rest === "") {
        partial.delete(source);
      } else {
        partial.set(source, rest);
      }
      if (lines.length > 0) {
        write(lines.map((line) => `[${source}] ${line}\n`).join(""));
      }
    },
    flush() {
      for (const [source, rest] of partial) {
        write(`[${source}] ${rest}\n`);
      }
      partial.clear();
    },
  };
}
