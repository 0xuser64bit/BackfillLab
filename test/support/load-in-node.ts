import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const loader = new URL("../../src/scenario/load.ts", import.meta.url).href;

/**
 * Loads a scenario in a child Node.js process and resolves to its name.
 *
 * Vitest imports modules through its own pipeline, which ignores the
 * nearest package.json's "type"; only real Node.js shows whether a file
 * loads as an ES module. Rejects with the child's stderr on failure.
 */
export async function loadScenarioInNode(
  file: string,
  cwd: string,
): Promise<string> {
  const script = [
    `import { loadScenario } from ${JSON.stringify(loader)};`,
    `const scenario = await loadScenario(${JSON.stringify(file)}, ${JSON.stringify(cwd)});`,
    "process.stdout.write(scenario.name);",
  ].join("\n");
  const { stdout } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "--eval", script],
    { cwd },
  );
  return stdout;
}
