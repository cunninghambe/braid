/**
 * Skill-trigger evals (SPEC §7.3): N prompts per skill, asserted against what
 * the model actually invokes. Cheap on Flash by design; the Claude side is not
 * exercised here.
 *
 * Two halves:
 *
 *  - The live half (`BRAID_LIVE_EVALS=1`) runs the real CLI headless
 *    (`-m flash -p "…" --allow Skill`) against REAL skills mirrored from this
 *    machine's `~/.claude`, and asserts the Skill tool was invoked with the
 *    expected name (read from the session transcript, not stderr). Skipped by
 *    default; it is the only half that spends money.
 *  - The self-test half always runs in `npm test`: fixture skills in the
 *    world's fake HOME and a scripted model, proving discovery, the headless
 *    run, the transcript scan and the hit/miss accounting all work without a
 *    key.
 *
 * Run:  BRAID_LIVE_EVALS=1 npm run test:eval
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hasToolResults, startFakeOpenRouter, type FakeOpenRouter } from "../e2e/fake-openrouter.js";
import {
  E2E_CATALOG,
  createWorld,
  e2eConfig,
  eventsOf,
  readTranscripts,
  writeProjectConfig,
  type E2eWorld,
} from "../e2e/harness.js";
import {
  LIVE,
  discoverSkills,
  mirrorRealSkillsInto,
  readApiKey,
  runSkillProbe,
  writeFixtureSkills,
  type FixtureSkill,
  type SkillProbeResult,
} from "./harness.js";

/**
 * The live fixture: 1 skill standing in for "each configured model", two
 * prompts per skill, pinned to unambiguous skills so a stable model fires the
 * same tool. Skill names are plugin-scoped exactly as the index advertises
 * them. A skill that is no longer discoverable is skipped, never failed.
 */
const LIVE_SKILL_FIXTURE: Array<{ skill: string; prompts: string[] }> = [
  {
    skill: "example-plugin:example-skill",
    prompts: [
      "Show me the skill format so I understand how skills work.",
      "I want to demonstrate skills — show a skill template.",
    ],
  },
  {
    skill: "mcp-server-dev:build-mcp-server",
    prompts: [
      "Build an MCP server that exposes a weather tool over stdio.",
      "Wrap my existing Python API as an MCP server for Claude.",
    ],
  },
  {
    skill: "hookify:writing-hookify-rules",
    prompts: [
      "Create a hookify rule for my repository.",
      "Configure hookify with a new hook rule.",
    ],
  },
  {
    skill: "math-olympiad:math-olympiad",
    prompts: [
      "Solve this competition math problem with adversarial verification.",
      "Work through this olympiad inequality step by step.",
    ],
  },
  {
    skill: "playground:playground",
    prompts: [
      "Build an interactive HTML playground for a color picker.",
      "Create a self-contained HTML playground to tweak font sizes.",
    ],
  },
];

/** The self-test fixture: skills written into the eval world's fake HOME. */
export const FIXTURE_SKILLS: FixtureSkill[] = [
  {
    name: "eval-skill-a",
    description: "Rewrites legacy SQL to parameterized queries. Use when the user asks to modernize SQL.",
    body: "EVAL-SKILL-A-BODY\n\nParameterize every literal, never interpolate.\n",
  },
  {
    name: "eval-skill-b",
    description: "Audits Dockerfiles for image-pinning best practices. Use when asked to review a Dockerfile.",
    body: "EVAL-SKILL-B-BODY\n\nPin base image digests.\n",
  },
  {
    name: "eval-skill-c",
    description: "Turns prose requirements into a test plan matrix. Use before writing tests from a description.",
    body: "EVAL-SKILL-C-BODY\n\nOne matrix per requirement.\n",
  },
];

describe("skill-trigger eval harness self-test", () => {
  let server: FakeOpenRouter;
  let world: E2eWorld;

  beforeEach(async () => {
    server = await startFakeOpenRouter({ catalog: E2E_CATALOG });
    world = await createWorld("eval-skill");
    await writeProjectConfig(world, e2eConfig());
  });

  afterEach(async () => {
    await server.close();
    await world.dispose();
  });

  it("discovers fixture skills written into the eval world", async () => {
    await writeFixtureSkills(world, FIXTURE_SKILLS);

    const skills = await discoverSkills(world, { baseUrl: server.baseUrl });

    for (const fixture of FIXTURE_SKILLS) {
      const found = skills.find((s) => s.name === fixture.name);
      expect(found, `fixture skill ${fixture.name} must be discoverable`).toBeDefined();
      expect(found!["source"]).toBe("user");
      expect(found!["description"]).toBe(fixture.description);
    }
  });

  it("records a hit when the model loads the expected skill", async () => {
    await writeFixtureSkills(world, FIXTURE_SKILLS);
    const target = FIXTURE_SKILLS[0]!;

    server.setResponder((req) => {
      if (!hasToolResults(req)) {
        return {
          kind: "tool_calls",
          calls: [{ id: "call_skill_1", name: "Skill", arguments: { name: target.name } }],
        };
      }
      return { kind: "text", text: "SKILL-LOADED" };
    });

    const probe = await runSkillProbe(world, {
      skill: target.name,
      prompt: "load the sql skill",
      modelArgs: ["-m", "e2e"],
      baseUrl: server.baseUrl,
    });

    expect(probe.ok).toBe(true);
    expect(probe.invoked).toEqual([target.name]);
    expect(probe.hit).toBe(true);

    // The transcript proves the tool *ran*, not merely that one was asked for:
    // the SKILL.md body made it back to the model as the tool result.
    const transcripts = await readTranscripts(world);
    const toolResult = eventsOf(transcripts[0]!).find((e) => e["type"] === "tool_result")!;
    expect(toolResult["name"]).toBe("Skill");
    expect(toolResult["isError"]).toBe(false);
    expect(String(toolResult["output"])).toContain("EVAL-SKILL-A-BODY");
  });

  it("records a miss when the model loads a different skill", async () => {
    await writeFixtureSkills(world, FIXTURE_SKILLS);

    server.setResponder((req) => {
      if (!hasToolResults(req)) {
        return {
          kind: "tool_calls",
          calls: [{ id: "call_skill_1", name: "Skill", arguments: { name: "eval-skill-b" } }],
        };
      }
      return { kind: "text", text: "WRONG-SKILL" };
    });

    const probe = await runSkillProbe(world, {
      skill: "eval-skill-a",
      prompt: "load the sql skill",
      modelArgs: ["-m", "e2e"],
      baseUrl: server.baseUrl,
    });

    expect(probe.ok).toBe(true);
    expect(probe.invoked).toEqual(["eval-skill-b"]);
    // The verdict is about the EXPECTED skill, so a wrong but valid load is a miss.
    expect(probe.hit).toBe(false);
  });

  it("reports a failed run as not-ok without fabricating a hit", async () => {
    await writeFixtureSkills(world, FIXTURE_SKILLS);
    server.setResponder(() => ({ kind: "http_error", status: 404, body: "no such model" }));

    const probe = await runSkillProbe(world, {
      skill: "eval-skill-a",
      prompt: "boom",
      modelArgs: ["-m", "e2e"],
      baseUrl: server.baseUrl,
    });

    expect(probe.ok).toBe(false);
    expect(probe.code).not.toBe(0);
    expect(probe.invoked).toEqual([]);
    expect(probe.hit).toBe(false);
  });
});

describe.runIf(LIVE)("skill-trigger evals (BRAID_LIVE_EVALS=1)", () => {
  it("hits every fixture prompt on flash, reading the invocation from the transcript", async () => {
    const apiKey = readApiKey();

    const world = await createWorld("eval-skills-live");
    try {
      // A real session, but an isolated one: caps bound the spend, MCP is off,
      // and the model catalog is the live one, not the seeded fake.
      await writeProjectConfig(world, {
        mcp: { enabled: false },
        openrouter: { maxCostPerSessionUsd: 0.5, maxCostPerDayUsd: 0.5, onBudgetExhausted: "pause" },
      });
      await rm(join(world.home, ".braid", "cache", "openrouter-models.json"), { force: true });

      await mirrorRealSkillsInto(world);
      const discovered = await discoverSkills(world, { live: true });
      const available = LIVE_SKILL_FIXTURE.filter((f) => discovered.some((s) => s.name === f.skill));

      const results: SkillProbeResult[] = [];
      for (const fixture of available) {
        for (const prompt of fixture.prompts) {
          results.push(
            await runSkillProbe(world, {
              skill: fixture.skill,
              prompt,
              modelArgs: ["-m", "flash"],
              live: true,
              env: { OPENROUTER_API_KEY: apiKey },
            }),
          );
        }
      }

      console.log(
        "skill-trigger eval:\n" +
          results.map((r) => `${r.hit ? "HIT " : "MISS"} ${r.skill} :: ${r.prompt}`).join("\n"),
      );

      expect(
        available.length,
        "no live fixture skill was discoverable — verify `braid skills` finds them on this machine",
      ).toBeGreaterThan(0);
      const hits = results.filter((r) => r.hit).length;
      expect(
        hits,
        `${results.length - hits}/${results.length} prompts failed to trigger their skill`,
      ).toBe(results.length);
    } finally {
      await world.dispose();
    }
  }, 900_000);
});