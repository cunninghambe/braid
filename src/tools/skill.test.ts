import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionEvaluator, SkillMeta, ToolContext } from "../types.js";
import { builtinTools } from "./index.js";
import { createSkillTool, skillTool } from "./skill.js";

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

const sessionRef = { sessionId: "test-session", projectHash: "test-project" };

function allowAll(): PermissionEvaluator {
  const evaluator: PermissionEvaluator = {
    check: () => ({ verdict: "allow" }),
    intersect: () => evaluator,
  };
  return evaluator;
}

function makeCtx(cwd: string): ToolContext {
  return { cwd, permissions: allowAll(), sessionRef };
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "braid-skill-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Writes a SKILL.md at `<dir>/<slug>/SKILL.md` with the given frontmatter + body. */
async function writeSkillFile(
  baseDir: string,
  slug: string,
  frontmatter: { name: string; description: string; allowedTools?: string },
  body: string,
): Promise<string> {
  const skillDir = join(baseDir, slug);
  await mkdir(skillDir, { recursive: true });
  const file = join(skillDir, "SKILL.md");
  const allowedToolsLine = frontmatter.allowedTools ? `allowed-tools: ${frontmatter.allowedTools}\n` : "";
  const content =
    `---\n` +
    `name: ${frontmatter.name}\n` +
    `description: ${frontmatter.description}\n` +
    allowedToolsLine +
    `---\n` +
    body;
  await writeFile(file, content, "utf-8");
  return file;
}

// ─────────────────────────────────────────────────────────────────────────────
// createSkillTool — fixed snapshot
// ─────────────────────────────────────────────────────────────────────────────

describe("Skill tool (createSkillTool, fixed snapshot)", () => {
  it("returns the full SKILL.md body for a real temp-dir skill", async () => {
    const body = "# My Skill\n\nDo the thing carefully.\n";
    const path = await writeSkillFile(dir, "my-skill", { name: "my-skill", description: "Does the thing." }, body);
    const skill: SkillMeta = { name: "my-skill", description: "Does the thing.", path, source: "user" };

    const tool = createSkillTool([skill]);
    const result = await tool.run({ name: "my-skill" }, makeCtx(dir));

    expect(result.isError).toBe(false);
    expect(result.output).toBe(body);
    expect(result.meta).toMatchObject({ name: "my-skill", path, source: "user" });
  });

  it("resolves plugin-style \"plugin:name\" invocation names", async () => {
    const body = "Plugin skill body.\n";
    const path = await writeSkillFile(
      dir,
      "memory-management",
      { name: "memory-management", description: "Manage memory." },
      body,
    );
    const skill: SkillMeta = {
      name: "productivity:memory-management",
      description: "Manage memory.",
      path,
      source: "plugin",
      pluginName: "productivity",
    };

    const tool = createSkillTool([skill]);
    const result = await tool.run({ name: "productivity:memory-management" }, makeCtx(dir));

    expect(result.isError).toBe(false);
    expect(result.output).toBe(body);
    expect(result.meta).toMatchObject({
      name: "productivity:memory-management",
      pluginName: "productivity",
      source: "plugin",
    });
  });

  it("does not match a plugin skill by its bare (unscoped) name", async () => {
    const path = await writeSkillFile(dir, "x", { name: "x", description: "d" }, "body");
    const skill: SkillMeta = { name: "plugin:x", description: "d", path, source: "plugin", pluginName: "plugin" };

    const tool = createSkillTool([skill]);
    const result = await tool.run({ name: "x" }, makeCtx(dir));

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/unknown skill/i);
  });

  it("returns isError with close-match suggestions for an unknown name", async () => {
    const path = await writeSkillFile(dir, "memory-management", { name: "memory-management", description: "d" }, "body");
    const skill: SkillMeta = {
      name: "productivity:memory-management",
      description: "d",
      path,
      source: "plugin",
      pluginName: "productivity",
    };

    const tool = createSkillTool([skill]);
    const result = await tool.run({ name: "productivity:memory-managment" }, makeCtx(dir)); // typo: missing 'e'

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/unknown skill/i);
    expect(result.output).toMatch(/did you mean/i);
    expect(result.output).toContain("productivity:memory-management");
  });

  it("returns isError without a suggestion hint when no skills exist at all", async () => {
    const tool = createSkillTool([]);
    const result = await tool.run({ name: "anything" }, makeCtx(dir));

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/unknown skill/i);
    expect(result.output).not.toMatch(/did you mean/i);
  });

  it("returns isError naming the path and reason when the body is unreadable", async () => {
    // Discovery succeeded and produced a SkillMeta, but the file has since
    // vanished (or was never actually written) — the load must fail cleanly,
    // not throw.
    const missingPath = join(dir, "ghost", "SKILL.md");
    const skill: SkillMeta = { name: "ghost", description: "d", path: missingPath, source: "user" };

    const tool = createSkillTool([skill]);
    const result = await tool.run({ name: "ghost" }, makeCtx(dir));

    expect(result.isError).toBe(true);
    expect(result.output).toContain(missingPath);
    expect(result.output).toMatch(/failed to load/i);
  });

  it("rejects malformed input without throwing", async () => {
    const tool = createSkillTool([]);

    const missingName = await tool.run({}, makeCtx(dir));
    expect(missingName.isError).toBe(true);

    const wrongType = await tool.run({ name: 42 }, makeCtx(dir));
    expect(wrongType.isError).toBe(true);

    const notAnObject = await tool.run("nope", makeCtx(dir));
    expect(notAnObject.isError).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// skillTool — lazy default instance, discovers from ctx.cwd
// ─────────────────────────────────────────────────────────────────────────────

describe("skillTool (lazy default instance)", () => {
  it("discovers and loads a project skill from ctx.cwd", async () => {
    const body = "# Project Skill\n\nBody text.\n";
    await writeSkillFile(
      join(dir, ".claude", "skills"),
      "local-skill",
      { name: "local-skill", description: "A project-local skill." },
      body,
    );

    const result = await skillTool.run({ name: "local-skill" }, makeCtx(dir));

    expect(result.isError).toBe(false);
    expect(result.output).toBe(body);
  });

  it("reports an unknown name against the cwd it was asked about", async () => {
    const result = await skillTool.run({ name: "definitely-not-a-real-skill" }, makeCtx(dir));

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/unknown skill/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// builtinTools registration
// ─────────────────────────────────────────────────────────────────────────────

describe("builtinTools", () => {
  it("includes the Skill tool with a non-empty description", () => {
    const found = builtinTools.find((t) => t.definition.name === "Skill");

    expect(found).toBeDefined();
    expect(found?.definition.description.length ?? 0).toBeGreaterThan(0);
  });
});
