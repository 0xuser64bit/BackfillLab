import { describe, expect, it } from "vitest";
import {
  createLogger,
  LOG_LEVELS,
  type LogLevel,
} from "../../../src/shared/logger.ts";

function captureLogger(level: LogLevel) {
  const lines: string[] = [];
  const logger = createLogger({ level, write: (line) => lines.push(line) });
  return { logger, lines };
}

function logAtEveryLevel(logger: ReturnType<typeof createLogger>): void {
  logger.error("e");
  logger.warn("w");
  logger.info("i");
  logger.debug("d");
}

describe("createLogger", () => {
  it.each<[LogLevel, string[]]>([
    ["error", ["error: e\n"]],
    ["warn", ["error: e\n", "warn: w\n"]],
    ["info", ["error: e\n", "warn: w\n", "info: i\n"]],
    ["debug", ["error: e\n", "warn: w\n", "info: i\n", "debug: d\n"]],
  ])(
    "at level %s emits only that level and less verbose ones",
    (level, expected) => {
      const { logger, lines } = captureLogger(level);

      logAtEveryLevel(logger);

      expect(lines).toEqual(expected);
    },
  );

  it("orders levels from least to most verbose", () => {
    expect(LOG_LEVELS).toEqual(["error", "warn", "info", "debug"]);
  });

  it("writes multi-line messages as a single write call", () => {
    const { logger, lines } = captureLogger("error");

    logger.error("first line\nsecond line");

    expect(lines).toEqual(["error: first line\nsecond line\n"]);
  });
});
