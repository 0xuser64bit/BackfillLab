/** Log levels in increasing order of verbosity. */
export const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Logger {
  error(message: string): void;
  warn(message: string): void;
  info(message: string): void;
  debug(message: string): void;
}

export interface LoggerOptions {
  /** Most verbose level that is emitted. */
  readonly level: LogLevel;
  /**
   * Receives each complete line, including the trailing newline. The CLI
   * wires this to stderr: stdout is reserved for command results so that
   * output can be piped or parsed.
   */
  readonly write: (line: string) => void;
}

/**
 * Creates a minimal leveled logger for human-readable diagnostics.
 *
 * Lines are formatted as `<level>: <message>`, matching Commander's own
 * `error: ...` output so the CLI speaks with one voice.
 */
export function createLogger(options: LoggerOptions): Logger {
  const threshold = LOG_LEVELS.indexOf(options.level);

  const emit = (level: LogLevel, message: string): void => {
    if (LOG_LEVELS.indexOf(level) <= threshold) {
      options.write(`${level}: ${message}\n`);
    }
  };

  return {
    error: (message) => emit("error", message),
    warn: (message) => emit("warn", message),
    info: (message) => emit("info", message),
    debug: (message) => emit("debug", message),
  };
}
