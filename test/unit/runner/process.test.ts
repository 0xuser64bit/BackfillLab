import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  describeCommandResult,
  startCommand,
} from "../../../src/runner/process.ts";

const node = process.execPath;

function run(script: string, overrides: { timeoutMs?: number } = {}) {
  return startCommand({
    command: [node, "-e", script],
    cwd: process.cwd(),
    env: { MARKER: "set-by-test" },
    timeoutMs: overrides.timeoutMs ?? 10_000,
  });
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("startCommand", () => {
  it("reports exit code and output of a finished process", async () => {
    const result = await run(
      "process.stdout.write('out:' + process.env.MARKER); console.error('err'); process.exitCode = 3",
    ).result;

    expect(result).toMatchObject({
      exitCode: 3,
      signal: null,
      timedOut: false,
      killed: false,
      stdout: "out:set-by-test",
      stderr: "err\n",
    });
    expect(describeCommandResult(result)).toBe("exit 3");
  });

  it("gives the process exactly the environment it was handed", async () => {
    const result = await run(
      "process.stdout.write(JSON.stringify(Object.keys(process.env).filter(k => k !== '__CF_USER_TEXT_ENCODING')))",
    ).result;

    expect(JSON.parse(result.stdout)).toEqual(["MARKER"]);
  });

  it("kills the whole process group, including processes the command started", async () => {
    let reportPid: (pid: number) => void = () => undefined;
    const reported = new Promise<number>((resolve) => {
      reportPid = resolve;
    });
    const command = startCommand(
      {
        command: [
          node,
          "-e",
          `const { spawn } = require("node:child_process");
           const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
           process.stdout.write(String(grandchild.pid));
           setInterval(() => {}, 1000);`,
        ],
        cwd: process.cwd(),
        env: {},
        timeoutMs: 10_000,
      },
      { onOutput: (_stream, text) => reportPid(Number(text)) },
    );
    const grandchildPid = await reported;
    expect(isAlive(grandchildPid)).toBe(true);

    command.kill();
    const result = await command.result;

    expect(result).toMatchObject({
      killed: true,
      timedOut: false,
      signal: "SIGKILL",
    });
    expect(describeCommandResult(result)).toBe("killed");
    for (let i = 0; i < 100 && isAlive(grandchildPid); i++) {
      await delay(10);
    }
    expect(isAlive(grandchildPid)).toBe(false);
  });

  it("kills processes left behind when the command exits on its own", async () => {
    const result = await run(`
      const { spawn } = require("node:child_process");
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      process.stdout.write(String(grandchild.pid));
      grandchild.unref();
    `).result;

    const grandchildPid = Number(result.stdout);
    expect(result.exitCode).toBe(0);
    expect(grandchildPid).toBeGreaterThan(0);
    for (let i = 0; i < 100 && isAlive(grandchildPid); i++) {
      await delay(10);
    }
    expect(isAlive(grandchildPid)).toBe(false);
  });

  it("times out a process that runs too long", async () => {
    const result = await run("setInterval(() => {}, 1000)", { timeoutMs: 200 })
      .result;

    expect(result).toMatchObject({ timedOut: true, killed: true });
    expect(describeCommandResult(result)).toBe("timed out");
    expect(result.durationMs).toBeGreaterThanOrEqual(150);
  });

  it("reports a command that cannot start", async () => {
    const result = await startCommand({
      command: ["backfilllab-no-such-command"],
      cwd: process.cwd(),
      env: {},
      timeoutMs: 5_000,
    }).result;

    expect(result.exitCode).toBeNull();
    expect(result.spawnError).toMatch(/ENOENT/);
    expect(describeCommandResult(result)).toMatch(/^failed to start: /);
  });

  it("keeps only the tail of long output", async () => {
    const result = await startCommand(
      {
        command: [node, "-e", "process.stdout.write('a'.repeat(5000) + 'END')"],
        cwd: process.cwd(),
        env: {},
        timeoutMs: 5_000,
      },
      { tailLength: 10 },
    ).result;

    expect(result.stdout).toBe("aaaaaaaEND");
  });

  it("streams output to a listener as it arrives", async () => {
    const seen: string[] = [];
    await startCommand(
      {
        command: [node, "-e", "console.log('hello'); console.error('oops')"],
        cwd: process.cwd(),
        env: {},
        timeoutMs: 5_000,
      },
      { onOutput: (stream, text) => seen.push(`${stream}:${text.trim()}`) },
    ).result;

    expect(seen.sort()).toEqual(["stderr:oops", "stdout:hello"]);
  });
});
