import { describe, expect, it } from "vitest";
import {
  checkBashCommand,
  splitCommand,
} from "../../../.claude/hooks/guard-bash.ts";

describe("splitCommand", () => {
  it("splits on shell operators and keeps quoted text together", () => {
    expect(
      splitCommand(`git add . && git commit -m "fix: a && b" ; echo 'x|y'`),
    ).toEqual([
      ["git", "add", "."],
      ["git", "commit", "-m", "fix: a && b"],
      ["echo", "x|y"],
    ]);
  });

  it("treats subshells and command substitution as separate commands", () => {
    expect(splitCommand("echo $(git rev-parse HEAD) `date`")).toEqual([
      ["echo"],
      ["git", "rev-parse", "HEAD"],
      ["date"],
    ]);
  });
});

describe("checkBashCommand", () => {
  it.each([
    ["git push --force", "force-push"],
    ["git push -f origin main", "force-push"],
    ["git push -uf origin main", "force-push"],
    ["git push --force-with-lease", "force-push"],
    ["git push origin +main", "force-push"],
    ["git -C ../repo push --force", "force-push"],
    ["cd repo && git push --mirror", "force-push"],
    ["git commit --amend --no-edit", "amending"],
    ['git commit -m "x" --no-verify', "--no-verify"],
    ["git commit -nm wip", "(-n)"],
    ["git push --no-verify", "--no-verify"],
    ["git reset --hard HEAD~1", "reset --hard"],
    ["git clean -fd", "git clean"],
    ["git config user.email someone@example.test", "git configuration"],
    ["git config --global core.editor vim", "git configuration"],
    ["git config set user.name x", "git configuration"],
    ["git config --unset user.name", "git configuration"],
    ['bash -c "git push --force"', "force-push"],
    ["FOO=1 sudo git commit --amend", "amending"],
    ['eval "git reset --hard"', "reset --hard"],
    ["cat .env", "environment files"],
    ["source ./config/.env.local", "environment files"],
    ["grep KEY < .env.production", "environment files"],
  ])("blocks %s", (command, reasonFragment) => {
    expect(checkBashCommand(command)).toContain(reasonFragment);
  });

  it.each([
    "git status",
    "git push",
    "git push origin main",
    "git push --set-upstream origin feature",
    'git commit -m "docs: explain why --amend and --force are blocked"',
    "git commit -am 'feat: add thing'",
    "git reset HEAD~1",
    "git reset --soft HEAD~1",
    "git clean -n",
    "git config user.name",
    "git config --get user.email",
    "git config --list --show-origin",
    "git config get user.name",
    "git log --oneline -5 && git diff --staged",
    "pnpm verify",
    "cat .env.example",
    "rm -f dist/cli/main.js",
  ])("allows %s", (command) => {
    expect(checkBashCommand(command)).toBeUndefined();
  });

  it("treats any .env token as a file reference, even a quoted string", () => {
    // A shell parser cannot tell `cat ".env"` from `echo ".env"`; for
    // secrets the guard prefers a false positive. Use the Edit tool instead.
    expect(checkBashCommand("echo '.env' >> .gitignore")).toContain(
      "environment files",
    );
  });
});
