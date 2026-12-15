import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished } from "vitest";

/** A new empty directory, removed when the current test finishes. */
export async function temporaryDirectory(): Promise<string> {
  const directory = await realpath(
    await mkdtemp(path.join(tmpdir(), "backfilllab-test-")),
  );
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
