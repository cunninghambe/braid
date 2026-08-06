/**
 * End-to-end: the inspection commands.
 *
 * These spawn the built CLI exactly as a user would (`node dist/cli/index.js
 * doctor`) and assert on real stdout/stderr and real exit codes. Nothing is
 * stubbed above the network boundary.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { startFakeOpenRouter, type FakeOpenRouter } from "./fake-openrouter.js";
import {
  E2E_CATALOG,
  createWorld,
  ensureBuilt,
  parseJsonOutput,
  repoRoot,
  runBraid,
  type E2eWorld,
} from "./harness.js";

let server: FakeOpenRouter;
const worlds: E2eWorld[] = [];

async function world(label: string): Promise<E2eWorld> {
  const w = await createWorld(label);
  worlds.push(w);
  return w;
}

beforeAll(async () => {
  await ensureBuilt();
  // Every run is preloaded with the network redirect, which requires a target
  // even for commands that never make a request.
  server = await startFakeOpenRouter({ catalog: E2E_CATALOG });
}, 240_000);

afterAll(async () => {
  // `server` may be unset if beforeAll's ensureBuilt threw (e.g. src had a
  // transient compile error): guard so the real failure is the headline, not
  // a cascading "Cannot read properties of undefined".
  await server?.close();
});

afterEach(async () => {
  while (worlds.length > 0) await worlds.pop()!.dispose();
});

describe("braid --version / --help", () => {
  it("prints the version and exits 0", async () => {
    const w = await world("version");
    const result = await runBraid(w, ["--version"], { baseUrl: server.baseUrl });

    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe("braid 0.1.0");
  }, 90_000);

  it("prints usage for --help and exits 0", async () => {
    const w = await world("help");
    const result = await runBraid(w, ["--help"], { baseUrl: server.baseUrl });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("doctor");
    expect(result.stdout).toContain("--dangerously-allow-all");
  }, 90_000);
});

describe("braid doctor", () => {
  it("reports environment state and exits 0 on a healthy environment", async () => {
    const w = await world("doctor");
    const result = await runBraid(w, ["doctor"], { baseUrl: server.baseUrl });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("braid doctor");

    // Every check doctor promises to report is present and labelled.
    for (const name of [
      "node",
      "OPENROUTER_API_KEY",
      "claude CLI",
      "ripgrep",
      "skills",
      "permissions",
      "mcp servers",
      "braid state",
    ]) {
      expect(result.stdout).toContain(name);
    }

    // It reports the runtime it is actually running on.
    expect(result.stdout).toContain(`v${process.versions.node}`);
    // The placeholder key we injected is detected as present, not missing.
    expect(result.stdout).toMatch(/OPENROUTER_API_KEY\s+set \(/);
    // No FAIL rows, so the summary is the clean one and the exit code is 0.
    expect(result.stdout).not.toContain("FAIL");
    expect(result.stdout).toMatch(/All checks passed\.|No failures, \d+ warning/);
  }, 90_000);

  it("emits machine-readable checks with --output-format json", async () => {
    const w = await world("doctor-json");
    const result = await runBraid(w, ["doctor", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(0);
    const doc = parseJsonOutput(result);
    expect(doc["version"]).toBe("0.1.0");

    const checks = doc["checks"] as Array<Record<string, unknown>>;
    expect(Array.isArray(checks)).toBe(true);
    expect(checks.length).toBeGreaterThan(5);
    for (const check of checks) {
      expect(typeof check["name"]).toBe("string");
      expect(["ok", "warn", "fail"]).toContain(check["status"]);
      expect(typeof check["detail"]).toBe("string");
    }
    expect(checks.map((c) => c["name"])).toContain("braid state");
  }, 90_000);

  it("exits 1 when a check fails", async () => {
    const w = await world("doctor-fail");
    // An unparseable ~/.claude.json is a hard failure for the mcp check.
    await writeFile(join(w.home, ".claude.json"), "{ this is not json", "utf8");

    const result = await runBraid(w, ["doctor"], { baseUrl: server.baseUrl });

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("FAIL");
    expect(result.stdout).toContain("mcp servers");
    expect(result.stdout).toMatch(/failure\(s\)/);
  }, 90_000);
});

describe("braid models", () => {
  it("lists the registry with engines, context and pricing", async () => {
    const w = await world("models");
    const result = await runBraid(w, ["models"], { baseUrl: server.baseUrl });

    expect(result.code).toBe(0);
    for (const alias of ["fable", "opus", "sonnet", "haiku", "kimi", "flash"]) {
      expect(result.stdout).toContain(alias);
    }
    expect(result.stdout).toContain("anthropic");
    expect(result.stdout).toContain("openrouter");
    // Anthropic models are subscription; OpenRouter models are priced per token.
    expect(result.stdout).toContain("subscription (flat)");
    expect(result.stdout).toMatch(/\$\d+\.\d\d\/\$\d+\.\d\d per M/);
    // `flash` is track:"latest" and the seeded catalog has a newer snapshot,
    // so the registry resolves the drift and says so.
    expect(result.stdout).toContain("deepseek/deepseek-v4-flash-0731");
    expect(result.stdout).toContain("(drifted from deepseek/deepseek-v4-flash)");
  }, 90_000);

  it("emits the resolved registry as JSON", async () => {
    const w = await world("models-json");
    const result = await runBraid(w, ["models", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(0);
    const models = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(Array.isArray(models)).toBe(true);

    const byAlias = new Map(models.map((m) => [m["alias"] as string, m]));
    expect([...byAlias.keys()].sort()).toEqual(["fable", "flash", "haiku", "kimi", "opus", "sonnet"]);

    const fable = byAlias.get("fable")!;
    expect(fable["engine"]).toBe("anthropic");
    expect(fable["id"]).toBe("claude-fable-5");
    expect(fable["pricing"]).toBeUndefined();

    const kimi = byAlias.get("kimi")!;
    expect(kimi["engine"]).toBe("openrouter");
    expect(kimi["id"]).toBe("moonshotai/kimi-k3");
    expect(kimi["contextLength"]).toBe(1_000_000);
    expect((kimi["pricing"] as Record<string, number>)["promptUsd"]).toBeCloseTo(0.000003, 10);

    const flash = byAlias.get("flash")!;
    expect(flash["id"]).toBe("deepseek/deepseek-v4-flash-0731");
    expect(flash["configuredId"]).toBe("deepseek/deepseek-v4-flash");
    expect(flash["drifted"]).toBe(true);
  }, 90_000);
});

describe("braid skills", () => {
  it("discovers project and braid-level skills and shows one by name", async () => {
    const w = await world("skills");

    const projectSkill = join(w.project, ".claude", "skills", "e2e-project-skill");
    await mkdir(projectSkill, { recursive: true });
    await writeFile(
      join(projectSkill, "SKILL.md"),
      "---\nname: e2e-project-skill\ndescription: A project-scoped skill created by the e2e suite.\n---\n\nBODY-OF-THE-PROJECT-SKILL\n",
      "utf8",
    );

    const braidSkill = join(w.home, ".braid", "skills", "e2e-braid-skill");
    await mkdir(braidSkill, { recursive: true });
    await writeFile(
      join(braidSkill, "SKILL.md"),
      "---\nname: e2e-braid-skill\ndescription: A braid-scoped skill created by the e2e suite.\n---\n\nBODY-OF-THE-BRAID-SKILL\n",
      "utf8",
    );

    const list = await runBraid(w, ["skills"], { baseUrl: server.baseUrl });
    expect(list.code).toBe(0);
    expect(list.stdout).toContain("2 skills");
    expect(list.stdout).toContain("1 braid");
    expect(list.stdout).toContain("1 project");
    expect(list.stdout).toContain("e2e-project-skill");
    expect(list.stdout).toContain("A project-scoped skill created by the e2e suite.");
    expect(list.stdout).toContain("e2e-braid-skill");

    const show = await runBraid(w, ["skills", "show", "e2e-project-skill"], {
      baseUrl: server.baseUrl,
    });
    expect(show.code).toBe(0);
    expect(show.stdout).toContain("BODY-OF-THE-PROJECT-SKILL");
    // `show` prints the body, not the frontmatter.
    expect(show.stdout).not.toContain("description:");

    const missing = await runBraid(w, ["skills", "show", "no-such-skill"], {
      baseUrl: server.baseUrl,
    });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain('no skill named "no-such-skill"');
  }, 90_000);

  it("discovers the real skills installed on this machine", async (t) => {
    const w = await world("skills-real");
    // Deliberately NOT hermetic: this is the check that skill discovery works
    // against a real ~/.claude tree. `braid skills` only reads, so pointing it
    // at the real home cannot mutate anything.
    const realHome = homedir();
    const result = await runBraid(w, ["skills", "--output-format", "json"], {
      baseUrl: server.baseUrl,
      cwd: repoRoot,
      env: { HOME: realHome, USERPROFILE: realHome },
      timeoutMs: 120_000,
    });

    expect(result.code).toBe(0);
    const skills = JSON.parse(result.stdout) as Array<Record<string, unknown>>;
    expect(Array.isArray(skills)).toBe(true);
    if (skills.length === 0) {
      // The point of this test is that discovery works against a REAL
      // ~/.claude tree; a machine with no skills installed (a CI runner)
      // has nothing real to discover, so there is nothing to assert.
      t.skip(
        "no real skills under ~/.claude/skills, ~/.claude/plugins/marketplaces/**, or ~/.braid/skills on this machine",
      );
      return;
    }
    expect(skills.length).toBeGreaterThan(0);

    for (const skill of skills) {
      expect(typeof skill["name"]).toBe("string");
      expect((skill["name"] as string).length).toBeGreaterThan(0);
      expect(typeof skill["description"]).toBe("string");
      expect(["user", "project", "plugin", "braid"]).toContain(skill["source"]);
      // Every discovered skill points at a real SKILL.md.
      expect(String(skill["path"])).toMatch(/SKILL\.md$/);
    }

    // Plugin skills are namespaced "<plugin>:<name>" — assert the convention
    // holds for any that this machine happens to have.
    for (const skill of skills.filter((s) => s["source"] === "plugin")) {
      expect(String(skill["name"])).toContain(":");
      expect(typeof skill["pluginName"]).toBe("string");
    }
  }, 180_000);
});
