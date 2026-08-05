/**
 * Context-assembly drift guard (SPEC.md §7.2).
 *
 * `assembleContext` is the single place the system context is built, and the
 * whole "same brain on every model" claim reduces to one property: the string
 * an Anthropic session receives and the string an OpenRouter session receives
 * for the same task are the same string. Not equivalent, not semantically
 * similar — byte-identical.
 *
 * Two failure modes this file exists to catch:
 *
 *  1. Non-determinism creeping into assembly (a `new Date()`, an unsorted
 *     Map iteration, a `Math.random()` in a section header). It would not fail
 *     any behavioural test — it would just silently destroy prompt-cache hit
 *     rates and make the two engines drift apart turn by turn.
 *  2. The depth gate on the model catalog moving. A leaf worker handed a
 *     routing table it cannot act on wastes tokens and invites delegation
 *     attempts the broker will refuse; a coordinator missing the catalog is
 *     blind. Both are silent.
 */

import { describe, expect, it } from "vitest";

import { assembleContext, type AssembleInput } from "../../src/context/assemble.js";
import { createBroker } from "../../src/delegate/index.js";
import type { ResolvedModel, SessionOpts, SkillMeta } from "../../src/types.js";
import {
  CONFORMANCE_ENV,
  CONFORMANCE_NOW,
  FABLE,
  FLASH,
  KIMI,
  ScriptedEngine,
  SONNET,
  conformanceConfig,
  doneEvent,
  makeBrokerDeps,
} from "./harness.js";

// ─────────────────────────────────────────────────────────────────────────────
// Fixture project
// ─────────────────────────────────────────────────────────────────────────────

const SKILLS: SkillMeta[] = [
  {
    name: "zeta-last",
    description: "Alphabetically last, declared first — proves the sort is real.",
    path: "/repo/.claude/skills/zeta/SKILL.md",
    source: "project",
  },
  {
    name: "alpha-first",
    // Deliberately multi-line: the index must flatten it to one line.
    description: "Alphabetically first,\n  declared second.\n",
    path: "/home/u/.claude/skills/alpha/SKILL.md",
    source: "user",
  },
  {
    name: "plugin:middle",
    description: "A plugin skill, in plugin:name form.",
    path: "/plugins/mid/SKILL.md",
    source: "plugin",
    pluginName: "mid",
  },
];

const CATALOG: ResolvedModel[] = [
  {
    ...KIMI,
    role: "coordinator",
    domains: ["security"],
    contextLength: 1_000_000,
    pricing: { promptUsd: 0.000003, completionUsd: 0.000015 },
    card: "SECURITY-DOMAIN COORDINATOR.",
  },
  {
    ...FLASH,
    domains: ["general", "security"],
    contextLength: 1_000_000,
    pricing: { promptUsd: 0.00000009, completionUsd: 0.00000018, cachedInputUsd: 0.000000018 },
    card: "DEFAULT WORKER.",
  },
  { ...FABLE, role: "coordinator", excludedDomains: ["security"], card: "GENERAL COORDINATOR." },
];

function fixtureInput(overrides: Partial<AssembleInput> = {}): AssembleInput {
  return {
    cwd: "/repo",
    homeDir: "/home/u",
    now: CONFORMANCE_NOW,
    skills: SKILLS,
    models: CATALOG,
    depth: 0,
    maxDepth: 2,
    claudeMd: ["# Project\n\nUse tabs.\n", "# Nested\n\nAnd two-space indents here.\n"],
    memoryIndex: "- [budget notes](budget.md)",
    env: CONFORMANCE_ENV,
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Determinism
// ─────────────────────────────────────────────────────────────────────────────

describe("assembly determinism", () => {
  it("produces byte-identical output across two assemblies of the same input", () => {
    const a = assembleContext(fixtureInput());
    const b = assembleContext(fixtureInput());

    expect(a).toBe(b);
    expect(Buffer.from(a, "utf-8").equals(Buffer.from(b, "utf-8"))).toBe(true);
  });

  it("is invariant to the declaration order of skills and models", () => {
    const forward = assembleContext(fixtureInput());
    const reversed = assembleContext(
      fixtureInput({ skills: [...SKILLS].reverse(), models: [...CATALOG].reverse() }),
    );

    expect(reversed).toBe(forward);
  });

  it("does not vary with wall-clock time between assemblies", async () => {
    const first = assembleContext(fixtureInput());
    await new Promise((resolve) => setTimeout(resolve, 15));
    const second = assembleContext(fixtureInput());

    expect(second).toBe(first);
  });

  it("changes when — and only when — the input changes", () => {
    const base = assembleContext(fixtureInput());
    const sameShapeDifferentDate = assembleContext(
      fixtureInput({ env: { ...CONFORMANCE_ENV, date: "2026-08-06" } }),
    );

    expect(sameShapeDifferentDate).not.toBe(base);
    // The date lives in exactly one section; nothing else may have moved.
    expect(sameShapeDifferentDate.replace("2026-08-06", "2026-08-05")).toBe(base);
  });

  it("emits the seven sections in the order SPEC §6.6 fixes", () => {
    const text = assembleContext(fixtureInput());
    const headings = [...text.matchAll(/^BRAID CONTEXT · (.+)$/gm)].map((m) => m[1]);

    expect(headings).toEqual([
      "1 · PREAMBLE",
      "3 · SKILLS INDEX",
      "4 · MODEL CATALOG",
      "5 · CLAUDE.MD CHAIN",
      "6 · MEMORY INDEX",
      "7 · ENVIRONMENT",
    ]);
  });

  it("slots the agent definition in as section 2 when running as a named agent", () => {
    const text = assembleContext(fixtureInput({ agentDefinition: "You refactor, nothing else." }));
    const headings = [...text.matchAll(/^BRAID CONTEXT · (.+)$/gm)].map((m) => m[1]);

    expect(headings[0]).toBe("1 · PREAMBLE");
    expect(headings[1]).toBe("2 · AGENT DEFINITION");
    expect(text).toContain("You refactor, nothing else.");
  });

  it("flattens multi-line skill descriptions to one line each", () => {
    const text = assembleContext(fixtureInput());

    expect(text).toContain("- alpha-first: Alphabetically first, declared second.");
    // Sorted by name: alpha-first, plugin:middle, zeta-last.
    const order = ["alpha-first", "plugin:middle", "zeta-last"].map((n) => text.indexOf(`- ${n}:`));
    expect(order).toEqual([...order].sort((x, y) => x - y));
    expect(order.every((i) => i > 0)).toBe(true);
  });

  it("matches the pinned golden context", () => {
    expect(assembleContext(fixtureInput())).toMatchSnapshot();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The depth gate on the model catalog
// ─────────────────────────────────────────────────────────────────────────────

describe("model-catalog depth gate", () => {
  it("includes the catalog at depth 0", () => {
    const text = assembleContext(fixtureInput({ depth: 0, maxDepth: 2 }));

    expect(text).toContain("BRAID CONTEXT · 4 · MODEL CATALOG");
    expect(text).toContain("### flash");
    expect(text).toContain("### kimi");
  });

  it("includes the catalog at an intermediate depth that can still delegate", () => {
    const text = assembleContext(fixtureInput({ depth: 1, maxDepth: 2 }));

    expect(text).toContain("BRAID CONTEXT · 4 · MODEL CATALOG");
  });

  it("omits the catalog entirely at depth >= maxDepth", () => {
    for (const depth of [2, 3, 7]) {
      const text = assembleContext(fixtureInput({ depth, maxDepth: 2 }));

      expect(text).not.toContain("MODEL CATALOG");
      expect(text).not.toContain("### flash");
      // Section numbering is fixed labels, not a running counter — the
      // sections that remain keep their own numbers with 4 simply absent.
      expect(text).toContain("BRAID CONTEXT · 3 · SKILLS INDEX");
      expect(text).toContain("BRAID CONTEXT · 5 · CLAUDE.MD CHAIN");
    }
  });

  it("omits the catalog when maxDepth is 0, i.e. delegation is off entirely", () => {
    const text = assembleContext(fixtureInput({ depth: 0, maxDepth: 0 }));

    expect(text).not.toContain("MODEL CATALOG");
  });

  it("renders engine, cost tier, context window, role, domains and card per model", () => {
    const text = assembleContext(fixtureInput());
    const block = text.slice(text.indexOf("### flash"), text.indexOf("### kimi"));

    expect(block).toContain("- Engine: openrouter");
    expect(block).toContain("- Cost tier: $0.09/M in, $0.18/M out, $0.018/M cached");
    expect(block).toContain("- Context window: 1000000 tokens");
    expect(block).toContain("- Domains: general, security");
    expect(block).toContain("- Card: DEFAULT WORKER.");
  });

  it("prices an Anthropic model as flat-rate subscription, never in dollars", () => {
    const text = assembleContext(fixtureInput());
    const block = text.slice(text.indexOf("### fable"), text.indexOf("### flash"));

    expect(block).toContain("- Cost tier: subscription (flat-rate, no per-call price)");
    expect(block).toContain("- Excluded domains (advisory, not a hard block): security");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The cross-engine property: one string, both engines
// ─────────────────────────────────────────────────────────────────────────────

describe("cross-engine context identity", () => {
  /**
   * The strongest form of the guard: drive a real broker to spawn one child on
   * each engine with the same brief, and compare the `system` string each
   * engine was actually handed. Anything that special-cases an engine
   * anywhere between the broker and `startSession` shows up here.
   */
  async function systemFor(alias: string): Promise<{ system: string; opts: SessionOpts }> {
    const anthropic = new ScriptedEngine("anthropic", {}, { turns: [[doneEvent("done")]] });
    const openrouter = new ScriptedEngine("openrouter", {}, { turns: [[doneEvent("done")]] });
    const broker = createBroker(
      makeBrokerDeps({ engines: [anthropic, openrouter], models: [FABLE, SONNET, KIMI, FLASH] }),
    );

    const result = await broker.delegate({
      model: alias,
      system: "You are a conformance worker.",
      prompt: "identical brief",
      label: "worker",
    });
    expect(result.ok).toBe(true);

    const engine = alias === "sonnet" ? anthropic : openrouter;
    const opts = engine.starts[0];
    if (!opts) throw new Error(`no session started for ${alias}`);
    return { system: opts.system, opts };
  }

  it("hands byte-identical system context to an Anthropic child and an OpenRouter child", async () => {
    const anthropicSide = await systemFor("sonnet");
    const openrouterSide = await systemFor("flash");

    expect(openrouterSide.system).toBe(anthropicSide.system);
    expect(anthropicSide.opts.depth).toBe(1);
    expect(openrouterSide.opts.depth).toBe(1);
  });

  it("gives a child at the depth cap no model catalog, on either engine", async () => {
    const anthropic = new ScriptedEngine("anthropic");
    const openrouter = new ScriptedEngine("openrouter");
    // maxDepth 1 means the child spawned from depth 0 is already at the cap.
    const broker = createBroker(
      makeBrokerDeps({
        engines: [anthropic, openrouter],
        config: conformanceConfig({ maxDepth: 1 }),
      }),
    );

    await broker.delegate({ model: "flash", prompt: "leaf work" });
    await broker.delegate({ model: "sonnet", prompt: "leaf work" });

    const or = openrouter.starts[0];
    const an = anthropic.starts[0];
    expect(or?.system).not.toContain("MODEL CATALOG");
    expect(an?.system).not.toContain("MODEL CATALOG");
    // …and no Delegate tool to go with the catalog it does not have.
    expect(or?.tools.map((t) => t.name)).not.toContain("Delegate");
    expect(an?.tools.map((t) => t.name)).not.toContain("Delegate");
  });

  it("keeps the context byte-stable across two children spawned from one session", async () => {
    const openrouter = new ScriptedEngine("openrouter");
    const broker = createBroker(
      makeBrokerDeps({ engines: [new ScriptedEngine("anthropic"), openrouter] }),
    );

    await broker.delegate({ model: "flash", system: "role", prompt: "task one" });
    await broker.delegate({ model: "flash", system: "role", prompt: "task two" });

    expect(openrouter.starts).toHaveLength(2);
    // Same session, same context: the prompt-cache prefix must not move
    // between children just because the brief changed.
    expect(openrouter.starts[1]?.system).toBe(openrouter.starts[0]?.system);
  });
});
