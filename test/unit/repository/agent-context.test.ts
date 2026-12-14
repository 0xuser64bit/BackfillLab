import { existsSync } from "node:fs";
import { glob, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Agents act on these files without questioning them, so a broken link,
// import or frontmatter block silently degrades every future session.

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

async function listFiles(pattern: string): Promise<string[]> {
  const files: string[] = [];
  for await (const file of glob(pattern, { cwd: repositoryRoot })) {
    files.push(file);
  }
  return files.sort();
}

const contextDocuments = await listFiles(
  "{AGENTS.md,CLAUDE.md,README.md,docs/**/*.md,.claude/agents/*.md,.claude/skills/*/**/*.md}",
);
const skillFiles = await listFiles(".claude/skills/*/SKILL.md");
const agentFiles = await listFiles(".claude/agents/*.md");

async function read(relativePath: string): Promise<string> {
  return readFile(path.join(repositoryRoot, relativePath), "utf8");
}

function withoutFencedCode(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```/gm, "");
}

/** Relative link targets and `@` imports that do not exist on disk. */
function findBrokenReferences(file: string, markdown: string): string[] {
  const directory = path.dirname(path.join(repositoryRoot, file));
  const prose = withoutFencedCode(markdown);
  const targets = [
    ...[...prose.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)].map((m) => m[1]),
    ...[...prose.matchAll(/^@(\S+)$/gm)].map((m) => m[1]),
  ];

  return targets
    .filter((target): target is string => target !== undefined)
    .filter((target) => !/^([a-z]+:|#)/i.test(target))
    .filter((target) => {
      const withoutAnchor = target.split("#")[0] ?? target;
      return !existsSync(path.resolve(directory, withoutAnchor));
    });
}

/**
 * Top-level keys of the YAML frontmatter block, or undefined when the file
 * does not start with one. The strict shape (`---` on line 1, a key on line 2)
 * is what Claude Code documents; formatters have broken it before.
 */
function frontmatterKeys(markdown: string): Map<string, string> | undefined {
  const match = /^---\n(\S[\s\S]*?)\n---\n/.exec(markdown);
  if (match?.[1] === undefined) {
    return undefined;
  }
  const keys = new Map<string, string>();
  for (const line of match[1].split("\n")) {
    const entry = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (entry?.[1] !== undefined) {
      keys.set(entry[1], entry[2] ?? "");
    }
  }
  return keys;
}

describe("agent context documents", () => {
  it("include the canonical entry points", () => {
    expect(contextDocuments).toEqual(
      expect.arrayContaining([
        "AGENTS.md",
        "CLAUDE.md",
        "docs/ai/agent-workflow.md",
      ]),
    );
  });

  it("CLAUDE.md imports AGENTS.md", async () => {
    expect(await read("CLAUDE.md")).toMatch(/^@AGENTS\.md$/m);
  });

  it.each(contextDocuments)(
    "%s links only to files that exist",
    async (file) => {
      expect(findBrokenReferences(file, await read(file))).toEqual([]);
    },
  );
});

describe("Claude Code skills", () => {
  it("exist", () => {
    expect(skillFiles.length).toBeGreaterThan(0);
  });

  it.each(skillFiles)(
    "%s has frontmatter naming its directory",
    async (file) => {
      const keys = frontmatterKeys(await read(file));

      expect(keys?.get("name")).toBe(path.basename(path.dirname(file)));
      expect(keys?.get("description")).toMatch(/\S/);
    },
  );
});

describe("Claude Code subagents", () => {
  it("exist", () => {
    expect(agentFiles.length).toBeGreaterThan(0);
  });

  it.each(agentFiles)("%s has frontmatter naming its file", async (file) => {
    const keys = frontmatterKeys(await read(file));

    expect(keys?.get("name")).toBe(path.basename(file, ".md"));
    expect(keys?.get("description")).toMatch(/\S/);
  });
});
