import { type HookInput, runGuard } from "./hook-io.ts";

// PreToolUse guard for Bash. Enforces the git rules in AGENTS.md and keeps
// environment files (which may hold secrets) out of shell commands.
// Permission rules match command text only; this guard parses the command,
// so `git -C . push --force` or `bash -c "git commit --amend"` are caught.

const COMMAND_WRAPPERS = new Set([
  "builtin",
  "command",
  "env",
  "exec",
  "nice",
  "nohup",
  "sudo",
  "time",
  "xargs",
]);
const SHELLS = new Set(["bash", "sh", "zsh"]);
const GIT_OPTIONS_WITH_VALUE = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
]);
const GIT_CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--get-urlmatch",
  "--get-color",
  "--get-colorbool",
  "--list",
  "-l",
]);
const GIT_CONFIG_WRITE_FLAGS = new Set([
  "--add",
  "--edit",
  "-e",
  "--remove-section",
  "--rename-section",
  "--replace-all",
  "--unset",
  "--unset-all",
]);
const GIT_CONFIG_OPTIONS_WITH_VALUE = new Set([
  "--blob",
  "--default",
  "--file",
  "-f",
  "--type",
]);

/**
 * Splits a shell command into simple commands (token lists), honoring
 * quotes and escapes and treating `;`, `&`, `|`, newlines, parentheses,
 * backticks and `$(` as separators. Deliberately conservative: it does not
 * expand variables or globs.
 */
export function splitCommand(command: string): string[][] {
  const segments: string[][] = [];
  let segment: string[] = [];
  let token = "";
  let inToken = false;
  let quote: "'" | '"' | undefined;

  const endToken = () => {
    if (inToken) {
      segment.push(token);
    }
    token = "";
    inToken = false;
  };
  const endSegment = () => {
    endToken();
    if (segment.length > 0) {
      segments.push(segment);
    }
    segment = [];
  };

  for (let index = 0; index < command.length; index += 1) {
    const char = command.charAt(index);
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else if (char === "\\" && quote === '"' && index + 1 < command.length) {
        index += 1;
        token += command.charAt(index);
      } else {
        token += char;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
      inToken = true;
    } else if (char === "\\" && index + 1 < command.length) {
      index += 1;
      token += command.charAt(index);
      inToken = true;
    } else if (char === "$" && command.charAt(index + 1) === "(") {
      index += 1;
      endSegment();
    } else if (";&|()`\n".includes(char)) {
      endSegment();
    } else if (/\s/.test(char)) {
      endToken();
    } else {
      token += char;
      inToken = true;
    }
  }
  endSegment();
  return segments;
}

function isShortFlagCluster(argument: string, flag: string): boolean {
  return /^-[A-Za-z]+$/.test(argument) && argument.includes(flag);
}

function checkGitConfig(args: readonly string[]): string | undefined {
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index] ?? "";
    if (GIT_CONFIG_OPTIONS_WITH_VALUE.has(argument)) {
      index += 1;
    } else if (!argument.startsWith("-")) {
      positional.push(argument);
    }
  }
  const [first] = positional;
  const isRead =
    first === "get" ||
    first === "list" ||
    args.some((argument) => GIT_CONFIG_READ_FLAGS.has(argument)) ||
    (positional.length <= 1 &&
      !["set", "unset", "edit", "rename-section", "remove-section"].includes(
        first ?? "",
      ) &&
      !args.some((argument) => GIT_CONFIG_WRITE_FLAGS.has(argument)));
  return isRead
    ? undefined
    : "changing git configuration is not allowed; ask the user to do it.";
}

function checkGit(args: readonly string[]): string | undefined {
  let index = 0;
  while (index < args.length && (args[index] ?? "").startsWith("-")) {
    index += GIT_OPTIONS_WITH_VALUE.has(args[index] ?? "") ? 2 : 1;
  }
  const subcommand = args[index];
  const rest = args.slice(index + 1);

  if (rest.includes("--no-verify")) {
    return "bypassing git hooks (--no-verify) is not allowed.";
  }
  switch (subcommand) {
    case "push":
      if (
        rest.some(
          (argument) =>
            argument.startsWith("--force") ||
            argument === "--mirror" ||
            isShortFlagCluster(argument, "f") ||
            argument.startsWith("+"),
        )
      ) {
        return "force-pushing rewrites shared history and is never allowed.";
      }
      return undefined;
    case "commit":
      if (rest.includes("--amend")) {
        return "amending rewrites an existing commit; create a new commit instead.";
      }
      if (rest.some((argument) => isShortFlagCluster(argument, "n"))) {
        return "bypassing git hooks (-n) is not allowed.";
      }
      return undefined;
    case "reset":
      return rest.includes("--hard")
        ? "git reset --hard discards uncommitted work; ask the user first."
        : undefined;
    case "clean":
      return rest.some(
        (argument) =>
          argument === "--force" || isShortFlagCluster(argument, "f"),
      )
        ? "git clean deletes untracked files; ask the user first."
        : undefined;
    case "config":
      return checkGitConfig(rest);
    default:
      return undefined;
  }
}

function referencesEnvironmentFile(token: string): boolean {
  const path = token.replace(/^[<>0-9&]+/, "");
  const name = path.slice(path.lastIndexOf("/") + 1);
  return /^\.env(\..+)?$/.test(name) && name !== ".env.example";
}

/** Returns why `command` must not run, or undefined if it may. */
export function checkBashCommand(command: string): string | undefined {
  for (const segment of splitCommand(command)) {
    if (segment.some(referencesEnvironmentFile)) {
      return "environment files may contain secrets; do not read or write them from the shell.";
    }

    let index = 0;
    while (
      index < segment.length &&
      (COMMAND_WRAPPERS.has(segment[index] ?? "") ||
        /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[index] ?? "") ||
        (index > 0 && (segment[index] ?? "").startsWith("-")))
    ) {
      index += 1;
    }
    const program = (segment[index] ?? "").split("/").pop() ?? "";
    const args = segment.slice(index + 1);

    if (SHELLS.has(program) || program === "eval") {
      const script = program === "eval" ? args.join(" ") : nestedScript(args);
      const reason =
        script === undefined ? undefined : checkBashCommand(script);
      if (reason !== undefined) {
        return reason;
      }
    } else if (program === "git") {
      const reason = checkGit(args);
      if (reason !== undefined) {
        return reason;
      }
    }
  }
  return undefined;
}

function nestedScript(args: readonly string[]): string | undefined {
  const flagIndex = args.findIndex((argument) =>
    isShortFlagCluster(argument, "c"),
  );
  return flagIndex === -1 ? undefined : args[flagIndex + 1];
}

export function guardBash(input: HookInput): string | undefined {
  const command = input.tool_input?.command;
  return typeof command === "string" ? checkBashCommand(command) : undefined;
}

if (import.meta.main) {
  await runGuard(guardBash);
}
