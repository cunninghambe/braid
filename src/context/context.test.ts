import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ResolvedModel, SkillMeta } from "../types.js";
import { discoverAgents, splitToolList } from "./agents.js";
import type { AssembleInput } from "./assemble.js";
import { assembleContext } from "./assemble.js";
import { buildEnvInfo, findProjectRoot, loadClaudeMdChain, loadMemoryIndex } from "./knowledge.js";
import { discoverSkills, loadSkillBody } from "./skills.js";

async function writeFileEnsuringDir(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, "utf8");
}

function skillMd(name: string, description: string, extra = ""): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# ${name}\n\nBody of ${name}.\n`;
}

function agentMd(name: string, description: string, extra = ""): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nYou are the ${name} agent.\n`;
}

let homeDir: string;
let projectDir: string;
let memoryDir: string;

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "braid-ctx-home-"));
  projectDir = await mkdtemp(join(tmpdir(), "braid-ctx-project-"));
  memoryDir = await mkdtemp(join(tmpdir(), "braid-ctx-memory-"));
});

afterEach(async () => {
  await rm(homeDir, { recursive: true, force: true });
  await rm(projectDir, { recursive: true, force: true });
  await rm(memoryDir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// skills.ts
// ─────────────────────────────────────────────────────────────────────────────

describe("discoverSkills", () => {
  it("finds user, plugin (plugins/ and external_plugins/), braid, and project skills", async () => {
    await writeFileEnsuringDir(
      join(homeDir, ".claude", "skills", "user-skill", "SKILL.md"),
      skillMd("user-skill", "A user-level skill."),
    );
    await writeFileEnsuringDir(
      join(homeDir, ".claude", "plugins", "marketplaces", "mp1", "plugins", "myplugin", "skills", "plugtool", "SKILL.md"),
      skillMd("plugtool", "A plugin skill under plugins/.", "allowed-tools:\n  - Read\n  - Grep\n"),
    );
    await writeFileEnsuringDir(
      join(
        homeDir,
        ".claude",
        "plugins",
        "marketplaces",
        "mp1",
        "external_plugins",
        "extplug",
        "skills",
        "exttool",
        "SKILL.md",
      ),
      skillMd("exttool", "A plugin skill under external_plugins/."),
    );
    await writeFileEnsuringDir(
      join(homeDir, ".braid", "skills", "braid-only", "SKILL.md"),
      skillMd("braid-only", "A braid-only skill."),
    );
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "skills", "project-skill", "SKILL.md"),
      skillMd("project-skill", "A project-level skill."),
    );

    const { skills, warnings } = await discoverSkills(projectDir, homeDir);
    expect(warnings).toEqual([]);

    const names = skills.map((s) => s.name).sort();
    expect(names).toEqual(["braid-only", "extplug:exttool", "myplugin:plugtool", "project-skill", "user-skill"]);

    const plugtool = skills.find((s) => s.name === "myplugin:plugtool");
    expect(plugtool?.source).toBe("plugin");
    expect(plugtool?.pluginName).toBe("myplugin");
    expect(plugtool?.allowedTools).toEqual(["Read", "Grep"]);

    const exttool = skills.find((s) => s.name === "extplug:exttool");
    expect(exttool?.source).toBe("plugin");
    expect(exttool?.pluginName).toBe("extplug");

    const userSkill = skills.find((s) => s.name === "user-skill");
    expect(userSkill?.source).toBe("user");

    const braidSkill = skills.find((s) => s.name === "braid-only");
    expect(braidSkill?.source).toBe("braid");
  });

  it("applies collision precedence: project > user > plugin > braid", async () => {
    await writeFileEnsuringDir(
      join(homeDir, ".braid", "skills", "collide", "SKILL.md"),
      skillMd("collide", "braid version"),
    );
    await writeFileEnsuringDir(
      join(
        homeDir,
        ".claude",
        "plugins",
        "marketplaces",
        "mp1",
        "plugins",
        "collide",
        "skills",
        "collide",
        "SKILL.md",
      ),
      skillMd("collide", "plugin version"),
    );
    await writeFileEnsuringDir(join(homeDir, ".claude", "skills", "collide", "SKILL.md"), skillMd("collide", "user version"));
    await writeFileEnsuringDir(join(projectDir, ".claude", "skills", "collide", "SKILL.md"), skillMd("collide", "project version"));

    const { skills } = await discoverSkills(projectDir, homeDir);
    // Unscoped "collide" collides across braid/user/project (plugin's namespaced
    // name is "collide:collide", so it doesn't collide with the bare name).
    const collide = skills.find((s) => s.name === "collide");
    expect(collide?.description).toBe("project version");
    expect(collide?.source).toBe("project");

    // Drop the project version and re-check that user beats braid.
    await rm(join(projectDir, ".claude", "skills", "collide", "SKILL.md"));
    const { skills: skills2 } = await discoverSkills(projectDir, homeDir);
    const collide2 = skills2.find((s) => s.name === "collide");
    expect(collide2?.description).toBe("user version");
    expect(collide2?.source).toBe("user");
  });

  it("skips a skill with unparseable frontmatter, recording a warning instead of throwing", async () => {
    await writeFileEnsuringDir(join(projectDir, ".claude", "skills", "good", "SKILL.md"), skillMd("good", "A fine skill."));
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "skills", "bad", "SKILL.md"),
      // Invalid YAML: unbalanced flow sequence inside the frontmatter block.
      "---\nname: bad\ndescription: [unterminated\n---\n\nBody.\n",
    );

    await expect(discoverSkills(projectDir, homeDir)).resolves.toBeDefined();
    const { skills, warnings } = await discoverSkills(projectDir, homeDir);

    expect(skills.map((s) => s.name)).toEqual(["good"]);
    expect(warnings.length).toBeGreaterThan(0);
    expect(warnings.some((w) => w.includes("bad") && w.toLowerCase().includes("frontmatter"))).toBe(true);
  });

  it("skips a skill with no frontmatter block at all", async () => {
    await writeFileEnsuringDir(join(projectDir, ".claude", "skills", "noheader", "SKILL.md"), "# Just a heading\n\nNo frontmatter here.\n");

    const { skills, warnings } = await discoverSkills(projectDir, homeDir);
    expect(skills).toEqual([]);
    expect(warnings.length).toBe(1);
  });

  it("skips a skill missing required name/description fields", async () => {
    await writeFileEnsuringDir(join(projectDir, ".claude", "skills", "noname", "SKILL.md"), "---\ndescription: only a description\n---\n\nBody.\n");

    const { skills, warnings } = await discoverSkills(projectDir, homeDir);
    expect(skills).toEqual([]);
    expect(warnings.some((w) => w.includes("name"))).toBe(true);
  });

  it("returns an empty result, not a throw, when no skill directories exist anywhere", async () => {
    const emptyHome = await mkdtemp(join(tmpdir(), "braid-ctx-emptyhome-"));
    const emptyProject = await mkdtemp(join(tmpdir(), "braid-ctx-emptyproject-"));
    try {
      const { skills, warnings } = await discoverSkills(emptyProject, emptyHome);
      expect(skills).toEqual([]);
      expect(warnings).toEqual([]);
    } finally {
      await rm(emptyHome, { recursive: true, force: true });
      await rm(emptyProject, { recursive: true, force: true });
    }
  });
});

describe("loadSkillBody", () => {
  it("returns the SKILL.md content below the frontmatter", async () => {
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "skills", "readme", "SKILL.md"),
      "---\nname: readme\ndescription: has a body\n---\n\n# readme\n\nHello from the body.\n",
    );
    const { skills } = await discoverSkills(projectDir, homeDir);
    const skill = skills.find((s) => s.name === "readme");
    expect(skill).toBeDefined();
    const body = await loadSkillBody(skill as SkillMeta);
    expect(body).toBe("# readme\n\nHello from the body.\n");
    expect(body).not.toContain("---");
    expect(body).not.toContain("description:");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// agents.ts
// ─────────────────────────────────────────────────────────────────────────────

describe("discoverAgents", () => {
  it("finds project, user, and braid agents", async () => {
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "agents", "bulk-refactor.md"),
      agentMd("bulk-refactor", "Mechanical multi-file edits.", "model: flash\ntools:\n  - Read\n  - Grep\n  - Edit\n"),
    );
    await writeFileEnsuringDir(join(homeDir, ".claude", "agents", "reviewer.md"), agentMd("reviewer", "Reviews diffs.", "model: sonnet\n"));
    await writeFileEnsuringDir(
      join(homeDir, ".braid", "agents", "builder.md"),
      agentMd("builder", "Builds things.", "tools: Read, Grep, Edit\n"),
    );

    const { agents, warnings } = await discoverAgents(projectDir, homeDir);
    expect(warnings).toEqual([]);

    const names = agents.map((a) => a.name).sort();
    expect(names).toEqual(["builder", "bulk-refactor", "reviewer"]);

    const refactor = agents.find((a) => a.name === "bulk-refactor");
    expect(refactor?.model).toBe("flash");
    expect(refactor?.tools).toEqual(["Read", "Grep", "Edit"]);
    expect(refactor?.source).toBe("project");
    expect(refactor?.systemPrompt).toContain("You are the bulk-refactor agent.");

    // tools accepted as a comma-separated string too.
    const builder = agents.find((a) => a.name === "builder");
    expect(builder?.tools).toEqual(["Read", "Grep", "Edit"]);
    expect(builder?.source).toBe("braid");
  });

  it("applies collision precedence: project > user > braid", async () => {
    await writeFileEnsuringDir(join(homeDir, ".braid", "agents", "reviewer.md"), agentMd("reviewer", "braid version"));
    await writeFileEnsuringDir(join(homeDir, ".claude", "agents", "reviewer.md"), agentMd("reviewer", "user version"));
    await writeFileEnsuringDir(join(projectDir, ".claude", "agents", "reviewer.md"), agentMd("reviewer", "project version"));

    const { agents } = await discoverAgents(projectDir, homeDir);
    const reviewer = agents.find((a) => a.name === "reviewer");
    expect(reviewer?.description).toBe("project version");
    expect(reviewer?.source).toBe("project");
  });

  it("handles an absent user agents directory gracefully (no throw, empty result)", async () => {
    // Neither ~/.claude/agents nor ~/.braid/agents nor <project>/.claude/agents exists.
    await expect(discoverAgents(projectDir, homeDir)).resolves.toEqual({ agents: [], warnings: [] });
  });

  it("keeps a parameterized tool whole when its parameters contain commas", async () => {
    // Verbatim shape from claude-security/agents/patch-generator.md, which is
    // installed on real machines: the commas inside Agent(...) are parameter
    // separators, not tool separators. Splitting on every comma turns one tool
    // into two names that match nothing, silently dropping `Agent` from the
    // grant and adding phantoms in its place.
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "agents", "patch-generator.md"),
      agentMd(
        "patch-generator",
        "Implements the fix for one finding.",
        "model: inherit\ntools: Read, Grep, Agent(claude-security:scan-inventory, claude-security:scan-researcher)\n",
      ),
    );

    const { agents, warnings } = await discoverAgents(projectDir, homeDir);
    expect(warnings).toEqual([]);

    const agent = agents.find((a) => a.name === "patch-generator");
    expect(agent?.tools).toEqual([
      "Read",
      "Grep",
      "Agent(claude-security:scan-inventory, claude-security:scan-researcher)",
    ]);
    expect(agent?.tools).not.toContain("Agent(claude-security:scan-inventory");
    expect(agent?.tools).not.toContain("claude-security:scan-researcher)");
    expect(agent?.model).toBe("inherit");
  });

  it("parses the full real-world claude-security tool line", async () => {
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "agents", "claude-security.md"),
      agentMd(
        "claude-security",
        "The dedicated Claude Security orchestrator.",
        "model: opus\ntools: Read, Glob, Grep, Bash, Write, Edit, AskUserQuestion, Workflow, " +
          "Workflow(claude-security:scan), TaskCreate, TaskGet, TaskList, TaskUpdate, TaskOutput, TaskStop, " +
          "Agent(claude-security:scan-inventory, claude-security:scan-researcher, claude-security:scan-verifier, " +
          "claude-security:patch-generator, claude-security:patch-verifier, claude-security:explore)\n",
      ),
    );

    const { agents } = await discoverAgents(projectDir, homeDir);
    const tools = agents.find((a) => a.name === "claude-security")?.tools;

    expect(tools).toEqual([
      "Read",
      "Glob",
      "Grep",
      "Bash",
      "Write",
      "Edit",
      "AskUserQuestion",
      "Workflow",
      "Workflow(claude-security:scan)",
      "TaskCreate",
      "TaskGet",
      "TaskList",
      "TaskUpdate",
      "TaskOutput",
      "TaskStop",
      "Agent(claude-security:scan-inventory, claude-security:scan-researcher, claude-security:scan-verifier, " +
        "claude-security:patch-generator, claude-security:patch-verifier, claude-security:explore)",
    ]);
  });

  it("splits tool lists on top-level commas only, tolerating quotes and unbalanced brackets", () => {
    // A comma inside a quoted argument is data, not a separator.
    expect(splitToolList('Read, Bash(git commit -m "wip, again"), Grep')).toEqual([
      "Read",
      'Bash(git commit -m "wip, again")',
      "Grep",
    ]);
    // Nesting.
    expect(splitToolList("A(b(c, d), e), F")).toEqual(["A(b(c, d), e)", "F"]);
    // Blank segments from stray or trailing commas never become tool names.
    expect(splitToolList("Read, , Grep,")).toEqual(["Read", "Grep"]);
    // An unclosed bracket degrades to one long token rather than throwing or
    // producing a wrong grant.
    expect(splitToolList("Read, Agent(a, b")).toEqual(["Read", "Agent(a, b"]);
    expect(splitToolList("   ")).toEqual([]);
  });

  it("still accepts a YAML list and a plain comma-separated string", async () => {
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "agents", "listed.md"),
      agentMd("listed", "YAML sequence form.", "tools:\n  - Read\n  - Agent(a, b)\n"),
    );
    await writeFileEnsuringDir(
      join(projectDir, ".claude", "agents", "plain.md"),
      agentMd("plain", "Comma-separated form.", "tools: Read, Grep\n"),
    );

    const { agents } = await discoverAgents(projectDir, homeDir);
    expect(agents.find((a) => a.name === "listed")?.tools).toEqual(["Read", "Agent(a, b)"]);
    expect(agents.find((a) => a.name === "plain")?.tools).toEqual(["Read", "Grep"]);
  });

  it("skips a malformed agent file with a warning instead of throwing", async () => {
    await writeFileEnsuringDir(join(projectDir, ".claude", "agents", "good.md"), agentMd("good", "fine"));
    await writeFileEnsuringDir(join(projectDir, ".claude", "agents", "bad.md"), "---\nname: bad\ndescription: [unterminated\n---\n\nBody.\n");

    const { agents, warnings } = await discoverAgents(projectDir, homeDir);
    expect(agents.map((a) => a.name)).toEqual(["good"]);
    expect(warnings.length).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// knowledge.ts
// ─────────────────────────────────────────────────────────────────────────────

describe("loadClaudeMdChain", () => {
  it("orders user-level -> project root -> cwd, honoring both CLAUDE.md and AGENTS.md", async () => {
    await mkdir(join(projectDir, ".git"), { recursive: true });
    const subDir = join(projectDir, "sub");
    await mkdir(subDir, { recursive: true });

    await writeFileEnsuringDir(join(homeDir, ".claude", "CLAUDE.md"), "USER LEVEL");
    await writeFileEnsuringDir(join(projectDir, "CLAUDE.md"), "ROOT CLAUDE");
    await writeFileEnsuringDir(join(projectDir, "AGENTS.md"), "ROOT AGENTS");
    await writeFileEnsuringDir(join(subDir, "CLAUDE.md"), "SUB CLAUDE");

    const { chain, warnings } = await loadClaudeMdChain(subDir, homeDir);
    expect(warnings).toEqual([]);
    expect(chain).toEqual(["USER LEVEL", "ROOT CLAUDE", "ROOT AGENTS", "SUB CLAUDE"]);
  });

  it("returns an empty chain, not a throw, when nothing is present", async () => {
    const { chain, warnings } = await loadClaudeMdChain(projectDir, homeDir);
    expect(chain).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe("findProjectRoot", () => {
  it("walks up to the nearest .git", async () => {
    await mkdir(join(projectDir, ".git"), { recursive: true });
    const nested = join(projectDir, "a", "b", "c");
    await mkdir(nested, { recursive: true });

    const result = await findProjectRoot(nested);
    expect(result.isGitRepo).toBe(true);
    expect(result.root).toBe(projectDir);
  });

  it("falls back to cwd when no .git is found up the tree", async () => {
    const result = await findProjectRoot(projectDir);
    expect(result.isGitRepo).toBe(false);
    expect(result.root).toBe(projectDir);
  });
});

describe("loadMemoryIndex", () => {
  it("reads MEMORY.md verbatim when present", async () => {
    await writeFile(join(memoryDir, "MEMORY.md"), "- some memory fact\n", "utf8");
    const result = await loadMemoryIndex(memoryDir);
    expect(result.content).toBe("- some memory fact\n");
    expect(result.warnings).toEqual([]);
  });

  it("returns undefined content, not a warning, when MEMORY.md is absent", async () => {
    const result = await loadMemoryIndex(memoryDir);
    expect(result.content).toBeUndefined();
    expect(result.warnings).toEqual([]);
  });
});

describe("buildEnvInfo", () => {
  const fixedNow = new Date("2026-08-05T23:59:59.999Z");

  it("reports git repo, branch, cwd, platform, and a stable UTC date", async () => {
    await mkdir(join(projectDir, ".git"), { recursive: true });
    await writeFile(join(projectDir, ".git", "HEAD"), "ref: refs/heads/feature-x\n", "utf8");

    const env = await buildEnvInfo(projectDir, fixedNow);
    expect(env.isGitRepo).toBe(true);
    expect(env.gitBranch).toBe("feature-x");
    expect(env.cwd).toBe(projectDir);
    expect(env.platform).toBe(process.platform);
    expect(env.date).toBe("2026-08-05");
  });

  it("reports isGitRepo: false and no branch outside a repo", async () => {
    const env = await buildEnvInfo(projectDir, fixedNow);
    expect(env.isGitRepo).toBe(false);
    expect(env.gitBranch).toBeUndefined();
  });

  it("reports no branch for a detached HEAD", async () => {
    await mkdir(join(projectDir, ".git"), { recursive: true });
    await writeFile(join(projectDir, ".git", "HEAD"), "abcdef0123456789abcdef0123456789abcdef01\n", "utf8");

    const env = await buildEnvInfo(projectDir, fixedNow);
    expect(env.isGitRepo).toBe(true);
    expect(env.gitBranch).toBeUndefined();
  });

  it("derives the date from the injected `now`, in UTC, regardless of machine timezone", async () => {
    // 23:59:59.999Z on 2026-08-05 stays 2026-08-05 in UTC no matter what TZ this
    // test happens to run under, which is exactly the point of formatting in UTC.
    const env = await buildEnvInfo(projectDir, fixedNow);
    expect(env.date).toBe("2026-08-05");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// assemble.ts
// ─────────────────────────────────────────────────────────────────────────────

function fixtureModels(): ResolvedModel[] {
  return [
    {
      alias: "fable",
      engine: "anthropic",
      id: "claude-fable-5",
      configuredId: "claude-fable-5",
      params: {},
      role: "coordinator",
      excludedDomains: ["security"],
      card: "GENERAL-DOMAIN COORDINATOR — deepest reasoning tier. Subscription (flat). Cannot do security work.",
    },
    {
      alias: "kimi",
      engine: "openrouter",
      id: "moonshotai/kimi-k3",
      configuredId: "moonshotai/kimi-k3",
      params: { reasoning: { effort: "medium" } },
      role: "coordinator",
      domains: ["security"],
      contextLength: 1_000_000,
      pricing: { promptUsd: 0.000003, completionUsd: 0.000015 },
      card: "SECURITY-DOMAIN COORDINATOR. No cyber classifier layer. Metered ($3/$15 per M).",
    },
    {
      alias: "flash",
      engine: "openrouter",
      id: "deepseek/deepseek-v4-flash-0731",
      configuredId: "deepseek/deepseek-v4-flash",
      drifted: true,
      params: { temperature: 0 },
      domains: ["general", "security"],
      contextLength: 1_000_000,
      pricing: { promptUsd: 0.00000009, completionUsd: 0.00000036, cachedInputUsd: 0.000000018 },
      card: "DEFAULT WORKER, AND THE SECURITY WORKER. Sonnet-class coding at commodity price.",
    },
  ];
}

function fixtureSkills(): SkillMeta[] {
  return [
    {
      name: "opencode-delegate",
      description: "Hand coding work to the opencode server on the LAN box.",
      path: "/unused/opencode-delegate/SKILL.md",
      source: "user",
    },
    {
      name: "discord-notify",
      description: "DM the user on Discord via the claude-discord-bridge bot.\nMulti-line description folded.",
      path: "/unused/discord-notify/SKILL.md",
      source: "user",
    },
  ];
}

function baseInput(overrides: Partial<AssembleInput> = {}): AssembleInput {
  return {
    cwd: "C:/fixture/project",
    homeDir: "C:/fixture/home",
    now: new Date("2026-08-05T12:00:00.000Z"),
    skills: fixtureSkills(),
    models: fixtureModels(),
    agentDefinition: undefined,
    depth: 0,
    maxDepth: 2,
    claudeMd: ["# Project CLAUDE.md\n\nUse two-space indent."],
    memoryIndex: "- user prefers concise commit messages\n",
    env: {
      cwd: "C:\\fixture\\project",
      platform: "win32",
      isGitRepo: true,
      gitBranch: "main",
      date: "2026-08-05",
    },
    ...overrides,
  };
}

describe("assembleContext", () => {
  it("matches the fixture-project snapshot (drift guard)", () => {
    const output = assembleContext(baseInput());
    expect(output).toMatchSnapshot();
  });

  it("is deterministic: assembling the same input twice is byte-identical", () => {
    const input = baseInput();
    const first = assembleContext(input);
    const second = assembleContext(structuredClone(input));
    expect(first).toBe(second);
  });

  it("orders the seven parts as specified, each part label appearing in ascending order", () => {
    const output = assembleContext(
      baseInput({ agentDefinition: "You are a named agent.", memoryIndex: "some memory" }),
    );
    const labels = ["1 · PREAMBLE", "2 · AGENT DEFINITION", "3 · SKILLS INDEX", "4 · MODEL CATALOG", "5 · CLAUDE.MD CHAIN", "6 · MEMORY INDEX", "7 · ENVIRONMENT"];
    const indices = labels.map((l) => output.indexOf(l));
    for (const i of indices) expect(i).toBeGreaterThanOrEqual(0);
    for (let i = 1; i < indices.length; i++) {
      expect(indices[i]).toBeGreaterThan(indices[i - 1] as number);
    }
  });

  it("includes the model catalog when depth < maxDepth", () => {
    const output = assembleContext(baseInput({ depth: 0, maxDepth: 2 }));
    expect(output).toContain("4 · MODEL CATALOG");
    expect(output).toContain("### flash");
    expect(output).toContain("### kimi");
  });

  it("omits the model catalog entirely when depth >= maxDepth", () => {
    const atLimit = assembleContext(baseInput({ depth: 2, maxDepth: 2 }));
    expect(atLimit).not.toContain("MODEL CATALOG");
    expect(atLimit).not.toContain("### flash");

    const beyond = assembleContext(baseInput({ depth: 3, maxDepth: 2 }));
    expect(beyond).not.toContain("MODEL CATALOG");
  });

  it("omits the agent definition section when no agent definition is given", () => {
    const output = assembleContext(baseInput({ agentDefinition: undefined }));
    expect(output).not.toContain("AGENT DEFINITION");
  });

  it("includes the agent definition section, verbatim, when one is given", () => {
    const output = assembleContext(baseInput({ agentDefinition: "You are the bulk-refactor agent. Do exactly what's asked." }));
    expect(output).toContain("2 · AGENT DEFINITION");
    expect(output).toContain("You are the bulk-refactor agent. Do exactly what's asked.");
  });

  it("omits the memory index section when none is given", () => {
    const output = assembleContext(baseInput({ memoryIndex: undefined }));
    expect(output).not.toContain("MEMORY INDEX");
  });

  it("renders the skills index as name + one-line description only, sorted, with no SKILL.md bodies", () => {
    const output = assembleContext(baseInput());
    expect(output).toContain("- discord-notify: DM the user on Discord via the claude-discord-bridge bot. Multi-line description folded.");
    expect(output).toContain("- opencode-delegate: Hand coding work to the opencode server on the LAN box.");
    // discord-notify sorts before opencode-delegate.
    expect(output.indexOf("discord-notify")).toBeLessThan(output.indexOf("opencode-delegate"));
    expect(output).not.toContain("/unused/");
  });

  it("states the security-coordinator / Anthropic-refusal delegation guidance in the preamble", () => {
    const output = assembleContext(baseInput());
    expect(output).toContain("kimi");
    expect(output.toLowerCase()).toContain("cybersecurity safety classifier");
    expect(output.toLowerCase()).toContain("prompt-injection");
  });

  it("renders the environment block from `env` and does not leak cwd/homeDir elsewhere", () => {
    const output = assembleContext(baseInput());
    expect(output).toContain("cwd: C:\\fixture\\project");
    expect(output).toContain("platform: win32");
    expect(output).toContain("git repository: yes");
    expect(output).toContain("git branch: main");
    expect(output).toContain("date: 2026-08-05");
    // The un-rendered `cwd`/`homeDir` top-level fixture fields use forward
    // slashes and must not appear verbatim anywhere in the output.
    expect(output).not.toContain("C:/fixture/project");
    expect(output).not.toContain("C:/fixture/home");
  });

  it("renders an empty skills list and empty CLAUDE.md chain without throwing", () => {
    const output = assembleContext(baseInput({ skills: [], claudeMd: [] }));
    expect(output).toContain("No skills are currently discoverable");
    expect(output).toContain("No CLAUDE.md or AGENTS.md files were found");
  });

  it("omits the model catalog body gracefully when models is undefined but depth < maxDepth", () => {
    const output = assembleContext(baseInput({ models: undefined, depth: 0, maxDepth: 2 }));
    expect(output).toContain("4 · MODEL CATALOG");
    expect(output).toContain("No models are registered in the delegation pool");
  });
});
