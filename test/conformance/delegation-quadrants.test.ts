/**
 * Delegation round-trip conformance (SPEC.md §7.4, §6.7, §6.9).
 *
 * Four quadrants, because the harness is two engines and delegation crosses
 * between them freely:
 *
 *   C→C   Claude coordinator  → Claude child      (subscription both ways)
 *   C→OR  Claude coordinator  → OpenRouter child  (the headline pattern)
 *   OR→OR OpenRouter          → OpenRouter        (the security chain)
 *   OR→C  OpenRouter          → Claude child      (handing judgment back)
 *
 * Each quadrant is asserted on the same four axes, run once through a named
 * agent from the registry and once ad-hoc (`model` + `system` + `tools`):
 *
 *   - result plumbing:  the child's final text, the model that actually ran,
 *                       the usage, and the session ref reach the parent;
 *   - depth caps:       a child runs at parent.depth + 1, and a parent already
 *                       at maxDepth spawns nothing at all;
 *   - budget slicing:   a metered child gets a slice of the parent's remaining
 *                       headroom; a flat-rate child gets no slice invented for
 *                       it; the child's spend propagates back up;
 *   - tool grants:      the child's grant is exactly (requested ∩ parent) —
 *                       never wider, no matter what the child asked for.
 *
 * Every engine here is scripted. No network, no provider, no real session tree.
 */

import { describe, expect, it } from "vitest";

import { createBroker } from "../../src/delegate/index.js";
import { createSessionBudget } from "../../src/usage/budget.js";
import type { AgentDefinition, EngineId, SessionOpts } from "../../src/types.js";
import {
  FABLE,
  FLASH,
  KIMI,
  PARENT_TOOL_NAMES,
  ScriptedEngine,
  SONNET,
  conformanceConfig,
  doneEvent,
  grantEvaluator,
  makeBrokerDeps,
  toolDefs,
  usageEvent,
} from "./harness.js";

// ─────────────────────────────────────────────────────────────────────────────
// The matrix
// ─────────────────────────────────────────────────────────────────────────────

interface Quadrant {
  name: string;
  parent: typeof FABLE;
  child: typeof FABLE;
  childEngine: EngineId;
  /** Metered children are the ones a budget slice applies to. */
  metered: boolean;
}

const QUADRANTS: Quadrant[] = [
  { name: "C→C   fable → sonnet", parent: FABLE, child: SONNET, childEngine: "anthropic", metered: false },
  { name: "C→OR  fable → flash", parent: FABLE, child: FLASH, childEngine: "openrouter", metered: true },
  { name: "OR→OR kimi → flash", parent: KIMI, child: FLASH, childEngine: "openrouter", metered: true },
  { name: "OR→C  kimi → sonnet", parent: KIMI, child: SONNET, childEngine: "anthropic", metered: false },
];

interface Rig {
  anthropic: ScriptedEngine;
  openrouter: ScriptedEngine;
  broker: ReturnType<typeof createBroker>;
}

/** A broker whose child model answers with `reply`, plus both scripted engines. */
function rig(
  q: Quadrant,
  reply: string,
  extra: Parameters<typeof makeBrokerDeps>[0] = {},
): Rig {
  const behavior = {
    [q.child.alias]: { turns: [[usageEvent(q.metered ? 0.02 : undefined), doneEvent(reply)]] },
  };
  const anthropic = new ScriptedEngine("anthropic", behavior);
  const openrouter = new ScriptedEngine("openrouter", behavior);
  const broker = createBroker(
    makeBrokerDeps({
      engines: [anthropic, openrouter],
      parentModel: q.parent,
      models: [FABLE, SONNET, KIMI, FLASH],
      ...extra,
    }),
  );
  return { anthropic, openrouter, broker };
}

function childStart(r: Rig, q: Quadrant): SessionOpts {
  const engine = q.childEngine === "anthropic" ? r.anthropic : r.openrouter;
  const opts = engine.starts[0];
  if (!opts) throw new Error(`no child session started on ${q.childEngine}`);
  return opts;
}

function agentFor(q: Quadrant, over: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: "quadrant-agent",
    description: "Conformance agent.",
    model: q.child.alias,
    tools: ["Read", "Grep"],
    systemPrompt: "You are the registered conformance agent.",
    source: "project",
    path: "/repo/.claude/agents/quadrant-agent.md",
    ...over,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Result plumbing + depth, per quadrant, ad-hoc and named
// ─────────────────────────────────────────────────────────────────────────────

describe.each(QUADRANTS)("$name", (q) => {
  it("plumbs an ad-hoc child's result, model, usage and session ref back to the parent", async () => {
    const r = rig(q, "child finished the task");

    const result = await r.broker.delegate({
      model: q.child.alias,
      system: "You are an ad-hoc conformance worker.",
      prompt: "do the task",
      label: "adhoc",
    });

    expect(result.ok).toBe(true);
    expect(result.result).toBe("child finished the task");
    expect(result.model).toBe(q.child.alias);
    expect(result.error).toBeUndefined();
    expect(result.usage.tokensIn).toBe(120);
    expect(result.usage.tokensOut).toBe(30);
    expect(result.usage.tokensCached).toBe(40);
    expect(result.sessionRef.parentSessionId).toBe("parent-session");
    // A single-model delegation needs no per-model breakdown — that field is
    // reserved for the metered fallback, where a sum would hide attribution.
    expect(result.perModelUsage).toBeUndefined();
  });

  it("plumbs a named agent's result and runs it on the agent's own model", async () => {
    const r = rig(q, "agent finished the task", { agents: [agentFor(q)] });

    const result = await r.broker.delegate({ agent: "quadrant-agent", prompt: "do the task" });

    expect(result.ok).toBe(true);
    expect(result.result).toBe("agent finished the task");
    expect(result.model).toBe(q.child.alias);

    const opts = childStart(r, q);
    expect(opts.label).toBe("quadrant-agent");
    expect(opts.system).toContain("You are the registered conformance agent.");
    expect(opts.system).toContain("2 · AGENT DEFINITION");
  });

  it("starts the child on the right engine, at depth parent+1", async () => {
    const r = rig(q, "ok");

    await r.broker.delegate({ model: q.child.alias, prompt: "do the task" });

    const other = q.childEngine === "anthropic" ? r.openrouter : r.anthropic;
    expect(other.starts).toHaveLength(0);
    const opts = childStart(r, q);
    expect(opts.depth).toBe(1);
    expect(opts.model.alias).toBe(q.child.alias);
    expect(opts.model.engine).toBe(q.childEngine);
    expect(opts.cwd).toBe("/repo");
  });

  it("hands the child the prompt verbatim as its first and only user input", async () => {
    const r = rig(q, "ok");

    await r.broker.delegate({ model: q.child.alias, prompt: "the self-contained brief" });

    const engine = q.childEngine === "anthropic" ? r.anthropic : r.openrouter;
    expect(engine.sends).toEqual([{ type: "text", text: "the self-contained brief" }]);
  });

  it("refuses to spawn anything once the parent is already at maxDepth", async () => {
    const r = rig(q, "ok", { depth: 2, config: conformanceConfig({ maxDepth: 2 }) });

    const result = await r.broker.delegate({ model: q.child.alias, prompt: "too deep" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("limit");
    expect(result.error?.retryable).toBe(false);
    expect(result.error?.message).toContain("delegation depth cap reached");
    // "limit" means nothing ran: no session on either engine, no spend.
    expect(r.anthropic.starts).toHaveLength(0);
    expect(r.openrouter.starts).toHaveLength(0);
    expect(result.usage).toEqual({ tokensIn: 0, tokensOut: 0, tokensCached: 0 });
  });

  it("strips Delegate from a child that would sit at the depth cap", async () => {
    const r = rig(q, "ok", { config: conformanceConfig({ maxDepth: 1 }) });

    await r.broker.delegate({ model: q.child.alias, prompt: "leaf work" });

    const names = childStart(r, q).tools.map((t) => t.name);
    expect(names).not.toContain("Delegate");
    expect(names).toContain("Read");
  });

  it("slices a budget for a metered child and none for a flat-rate one", async () => {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const r = rig(q, "ok", { budget });

    await r.broker.delegate({ model: q.child.alias, prompt: "spend something" });

    const slice = childStart(r, q).budget;
    if (q.metered) {
      // 10% of the parent's remaining headroom — SPEC Appendix A1's $0.50.
      expect(slice?.limitUsd).toBeCloseTo(0.5, 10);
      // The child charged $0.02; it propagates all the way up to the root.
      expect(budget.spentUsd()).toBeCloseTo(0.02, 10);
      expect(budget.remainingUsd()).toBeCloseTo(4.98, 10);
    } else {
      // Subscription work is flat-rate. Inventing a dollar slice for it would
      // both misreport cost and trip confirmAboveUsd on free work.
      expect(slice).toBeUndefined();
      expect(budget.spentUsd()).toBe(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool grants — intersection, never widening
// ─────────────────────────────────────────────────────────────────────────────

describe("tool-grant intersection", () => {
  const PARENT_GRANT = ["Read", "Grep", "Edit", "Delegate"];

  function grantRig(extra: Parameters<typeof makeBrokerDeps>[0] = {}): Rig {
    const anthropic = new ScriptedEngine("anthropic");
    const openrouter = new ScriptedEngine("openrouter");
    const tools = toolDefs(PARENT_GRANT);
    const broker = createBroker(
      makeBrokerDeps({
        engines: [anthropic, openrouter],
        tools,
        permissions: grantEvaluator(PARENT_GRANT),
        ...extra,
      }),
    );
    return { anthropic, openrouter, broker };
  }

  it.each(QUADRANTS)("$name — drops a requested tool the parent does not hold", async (q) => {
    const anthropic = new ScriptedEngine("anthropic");
    const openrouter = new ScriptedEngine("openrouter");
    const broker = createBroker(
      makeBrokerDeps({
        engines: [anthropic, openrouter],
        parentModel: q.parent,
        tools: toolDefs(PARENT_GRANT),
        permissions: grantEvaluator(PARENT_GRANT),
      }),
    );

    await broker.delegate({
      model: q.child.alias,
      // Bash and Write are NOT in the parent's grant. Glob is not either.
      tools: ["Read", "Bash", "Write", "Glob"],
      prompt: "do the task",
    });

    const engine = q.childEngine === "anthropic" ? anthropic : openrouter;
    const names = engine.starts[0]?.tools.map((t) => t.name) ?? [];
    expect(names).toEqual(["Read"]);
    expect(names).not.toContain("Bash");
    expect(names).not.toContain("Write");
    expect(names).not.toContain("Glob");
  });

  it("passes the parent's whole grant through when the child requests nothing", async () => {
    const r = grantRig();

    await r.broker.delegate({ model: "flash", prompt: "do the task" });

    expect(r.openrouter.starts[0]?.tools.map((t) => t.name)).toEqual(PARENT_GRANT);
  });

  it("cannot widen even when the request is a strict superset of the parent's grant", async () => {
    const r = grantRig();

    await r.broker.delegate({
      model: "flash",
      tools: [...PARENT_GRANT, "Bash", "Write", "Glob", "Skill", "mcp__hetzner__run_command"],
      prompt: "do the task",
    });

    const names = r.openrouter.starts[0]?.tools.map((t) => t.name) ?? [];
    expect(new Set(names)).toEqual(new Set(PARENT_GRANT));
  });

  it("intersects a named agent's declared tools with the parent's grant too", async () => {
    const r = grantRig({
      agents: [
        {
          name: "greedy",
          description: "Asks for more than its parent has.",
          model: "flash",
          tools: ["Read", "Bash", "Write"],
          systemPrompt: "You want every tool.",
          source: "project",
          path: "/repo/.claude/agents/greedy.md",
        },
      ],
    });

    await r.broker.delegate({ agent: "greedy", prompt: "do the task" });

    expect(r.openrouter.starts[0]?.tools.map((t) => t.name)).toEqual(["Read"]);
  });

  it("narrows the child's permission evaluator, not just its tool list", async () => {
    const r = grantRig();

    await r.broker.delegate({ model: "flash", tools: ["Read"], prompt: "do the task" });

    const permissions = r.openrouter.starts[0]?.permissions;
    expect(permissions?.check("Read", { file_path: "/repo/a.ts" }).verdict).toBe("allow");
    // Edit is in the PARENT's grant but not the child's: denied by the
    // granted-tool gate, with a reason that says so.
    const edit = permissions?.check("Edit", { file_path: "/repo/a.ts" });
    expect(edit?.verdict).toBe("deny");
    expect(edit?.reason).toContain("not in this session's granted tool set");
  });

  it("keeps narrowing across a second delegation hop", async () => {
    const r = grantRig();

    await r.broker.delegate({ model: "flash", tools: ["Read", "Grep", "Delegate"], prompt: "one" });
    const childPermissions = r.openrouter.starts[0]?.permissions;
    if (!childPermissions) throw new Error("no child session");

    // The grandchild asks for Edit, which the child no longer has.
    const grandchild = childPermissions.intersect(["Read", "Edit"]);

    expect(grandchild.check("Read", {}).verdict).toBe("allow");
    expect(grandchild.check("Edit", {}).verdict).toBe("deny");
    expect(grandchild.check("Grep", {}).verdict).toBe("deny");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Budget slicing across a fan-out
// ─────────────────────────────────────────────────────────────────────────────

describe("budget slicing", () => {
  it("slices each child from the parent's *remaining* headroom, not its original limit", async () => {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const openrouter = new ScriptedEngine(
      "openrouter",
      { flash: { turns: [[usageEvent(0.4), doneEvent("done")]], chargeUsd: 0.4 } },
    );
    const broker = createBroker(
      makeBrokerDeps({ engines: [new ScriptedEngine("anthropic"), openrouter], budget }),
    );

    await broker.delegate({ model: "flash", prompt: "first" });
    await broker.delegate({ model: "flash", prompt: "second" });

    expect(openrouter.starts[0]?.budget?.limitUsd).toBeCloseTo(0.5, 10); // 10% of 5.00
    expect(openrouter.starts[1]?.budget?.limitUsd).toBeCloseTo(0.46, 10); // 10% of 4.60
    expect(budget.spentUsd()).toBeCloseTo(0.8, 10);
  });

  it("declines an ad-hoc child whose slice would exceed confirmAboveUsd, spawning nothing", async () => {
    const budget = createSessionBudget({ limitUsd: 100, dayLimitUsd: 500 });
    const openrouter = new ScriptedEngine("openrouter");
    const broker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), openrouter],
        budget,
        config: conformanceConfig({ confirmAboveUsd: 1 }),
      }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "expensive" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("limit"); // the harness declined; nothing ran
    expect(result.error?.message).toContain("confirmAboveUsd");
    expect(openrouter.starts).toHaveLength(0);
    expect(budget.spentUsd()).toBe(0);
  });

  it("does not gate a NAMED agent on confirmAboveUsd — the agent file is the approval", async () => {
    const budget = createSessionBudget({ limitUsd: 100, dayLimitUsd: 500 });
    const openrouter = new ScriptedEngine("openrouter", { flash: { turns: [[doneEvent("done")]] } });
    const broker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), openrouter],
        budget,
        config: conformanceConfig({ confirmAboveUsd: 1 }),
        agents: [
          {
            name: "vetted",
            description: "A registered agent.",
            model: "flash",
            systemPrompt: "You are vetted.",
            source: "project",
            path: "/repo/.claude/agents/vetted.md",
          },
        ],
      }),
    );

    const result = await broker.delegate({ agent: "vetted", prompt: "expensive but vetted" });

    expect(result.ok).toBe(true);
    expect(openrouter.starts[0]?.budget?.limitUsd).toBeCloseTo(10, 10);
  });

  it("reroutes a budget-exhausted metered child to its capability-matched fallback, once", async () => {
    const budget = createSessionBudget({ limitUsd: 1, dayLimitUsd: 20 });
    const openrouter = new ScriptedEngine("openrouter", {
      flash: { turns: [[usageEvent(0.1), doneEvent("ran out", "budget_exhausted")]] },
    });
    const anthropic = new ScriptedEngine("anthropic", {
      sonnet: { turns: [[usageEvent(), doneEvent("finished on the fallback")]] },
    });
    const broker = createBroker(
      makeBrokerDeps({
        engines: [anthropic, openrouter],
        budget,
        config: conformanceConfig({}, { meteredFallback: { flash: "sonnet" } }),
        agents: [
          {
            name: "worker",
            description: "Metered worker.",
            model: "flash",
            systemPrompt: "You are the worker.",
            source: "project",
            path: "/repo/.claude/agents/worker.md",
          },
        ],
      }),
    );

    const result = await broker.delegate({ agent: "worker", prompt: "do the task" });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("sonnet");
    expect(result.result).toBe("finished on the fallback");
    expect(result.note).toContain("metered budget exhausted");
    expect(result.note).toContain("ran on sonnet instead of flash");
    // Attribution survives the reroute: the sum is not filed under one model.
    expect(result.perModelUsage?.map((e) => e.model)).toEqual(["flash", "sonnet"]);
    expect(result.perModelUsage?.[0]?.engine).toBe("openrouter");
    expect(result.perModelUsage?.[1]?.engine).toBe("anthropic");
    // Exactly one reroute — no ping-ponging back to flash.
    expect(openrouter.starts).toHaveLength(1);
    expect(anthropic.starts).toHaveLength(1);
  });

  it("does not reroute a model with no meteredFallback entry, and says why", async () => {
    const budget = createSessionBudget({ limitUsd: 1, dayLimitUsd: 20 });
    const openrouter = new ScriptedEngine("openrouter", {
      kimi: { turns: [[usageEvent(0.1), doneEvent("", "budget_exhausted")]] },
    });
    const anthropic = new ScriptedEngine("anthropic");
    const broker = createBroker(
      makeBrokerDeps({
        engines: [anthropic, openrouter],
        budget,
        config: conformanceConfig({}, { meteredFallback: { flash: "sonnet" } }),
        agents: [
          {
            name: "security-worker",
            description: "Security worker.",
            model: "kimi",
            systemPrompt: "You are the security worker.",
            source: "project",
            path: "/repo/.claude/agents/security-worker.md",
          },
        ],
      }),
    );

    const result = await broker.delegate({ agent: "security-worker", prompt: "threat model" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("budget_exhausted");
    expect(result.note).toContain("no defaults.meteredFallback entry is configured");
    // Rerouting security work to an Anthropic model would trade a budget stop
    // for a refusal, which is why this reroute is deliberately absent.
    expect(anthropic.starts).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Failure contract: the broker never throws into the parent's loop
// ─────────────────────────────────────────────────────────────────────────────

describe("failure contract", () => {
  it.each(QUADRANTS)("$name — an engine that throws on start becomes a readable result", async (q) => {
    const behavior = { [q.child.alias]: { throwOnStart: "provider exploded" } };
    const anthropic = new ScriptedEngine("anthropic", behavior);
    const openrouter = new ScriptedEngine("openrouter", behavior);
    const broker = createBroker(
      makeBrokerDeps({ engines: [anthropic, openrouter], parentModel: q.parent }),
    );

    const result = await broker.delegate({ model: q.child.alias, prompt: "do the task" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("internal");
    expect(result.error?.message).toContain("provider exploded");
  });

  it("declines a model outside the delegation pool without spawning it", async () => {
    const openrouter = new ScriptedEngine("openrouter");
    const broker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), openrouter],
        config: conformanceConfig({ pool: ["fable", "sonnet"] }),
      }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "do the task" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("limit");
    expect(result.error?.message).toContain("not in the delegation pool");
    expect(openrouter.starts).toHaveLength(0);
  });

  it("records a usage ledger entry per child, labelled and parented", async () => {
    const records: Array<Record<string, unknown>> = [];
    const openrouter = new ScriptedEngine("openrouter", {
      flash: { turns: [[usageEvent(0.03), doneEvent("done")]] },
    });
    const broker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), openrouter],
        onUsage: (record) => void records.push(record as unknown as Record<string, unknown>),
      }),
    );

    await broker.delegate({ model: "flash", prompt: "do the task", label: "ledger-child" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      engine: "openrouter",
      model: "deepseek/deepseek-v4-flash",
      label: "ledger-child",
      parentSessionId: "parent-session",
      tokensIn: 120,
      tokensOut: 30,
      costUsd: 0.03,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Named-vs-ad-hoc parity: the same work, two front doors
// ─────────────────────────────────────────────────────────────────────────────

describe("named agent and ad-hoc parity", () => {
  it("produces the same engine, depth, cwd and tool grant either way", async () => {
    const behavior = { flash: { turns: [[doneEvent("done")]] } };

    const namedEngine = new ScriptedEngine("openrouter", behavior);
    const namedBroker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), namedEngine],
        tools: toolDefs(PARENT_TOOL_NAMES),
        permissions: grantEvaluator(PARENT_TOOL_NAMES),
        agents: [
          {
            name: "twin",
            description: "Twin of the ad-hoc child.",
            model: "flash",
            tools: ["Read", "Grep"],
            systemPrompt: "Identical role text.",
            source: "project",
            path: "/repo/.claude/agents/twin.md",
          },
        ],
      }),
    );

    const adHocEngine = new ScriptedEngine("openrouter", behavior);
    const adHocBroker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), adHocEngine],
        tools: toolDefs(PARENT_TOOL_NAMES),
        permissions: grantEvaluator(PARENT_TOOL_NAMES),
      }),
    );

    await namedBroker.delegate({ agent: "twin", prompt: "same brief" });
    await adHocBroker.delegate({
      model: "flash",
      system: "Identical role text.",
      tools: ["Read", "Grep"],
      prompt: "same brief",
      label: "twin",
    });

    const named = namedEngine.starts[0];
    const adHoc = adHocEngine.starts[0];
    expect(named?.model.alias).toBe(adHoc?.model.alias);
    expect(named?.depth).toBe(adHoc?.depth);
    expect(named?.cwd).toBe(adHoc?.cwd);
    expect(named?.label).toBe(adHoc?.label);
    expect(named?.tools.map((t) => t.name)).toEqual(adHoc?.tools.map((t) => t.name));
    // Same role text in the same slot ⇒ byte-identical assembled context.
    expect(named?.system).toBe(adHoc?.system);
  });
});
