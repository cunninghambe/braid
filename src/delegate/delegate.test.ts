/**
 * Broker + Delegate tool tests.
 *
 * No network, no real engines: every child runs on a scripted `FakeEngine`
 * that implements the same contract the OpenRouter engine does (events out,
 * `opts.budget` charged, `send()` never throws unless we tell it to). What is
 * under test is the broker's judgment — resolution, intersection, slicing,
 * limits, and above all the failure contract — not any provider's wire format.
 */

import { describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createBroker,
  createDelegateTool,
  renderDelegateResult,
  type BrokeredDelegateRequest,
  type BrokerDeps,
} from "./index.js";
import { shouldTakeNativePath, type NativeAgentHook } from "./broker.js";
import { defaultConfig } from "../config/defaults.js";
import { createRunTool, ToolContextStore } from "../cli/wire.js";
import { createEvaluator } from "../permissions/evaluator.js";
import { createSessionBudget, type SessionBudget } from "../usage/budget.js";
import type { EngineRegistry, ToolInvocation } from "../engines/index.js";
import type { ModelRegistry } from "../models/registry.js";
import type { EnvInfo } from "../context/knowledge.js";
import type { WriteSessionHeaderOpts } from "../session/store.js";
import type {
  AgentDefinition,
  AgentEvent,
  AgentSession,
  BraidConfig,
  DelegateRequest,
  DelegateFn,
  DelegateResult,
  Engine,
  EngineId,
  PermissionEvaluator,
  ResolvedModel,
  SessionOpts,
  SessionRef,
  StopReason,
  ToolContext,
  ToolDefinition,
  UsageRecord,
  UserInput,
} from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Fakes
// ─────────────────────────────────────────────────────────────────────────────

function model(alias: string, engine: EngineId, id = `${alias}-id`): ResolvedModel {
  return { alias, engine, id, configuredId: id, params: {} };
}

const FLASH = model("flash", "openrouter", "deepseek/deepseek-v4-flash");
const KIMI = model("kimi", "openrouter", "moonshotai/kimi-k3");
const SONNET = model("sonnet", "anthropic", "claude-sonnet-5");
const FABLE = model("fable", "anthropic", "claude-fable-5");

function fakeRegistry(models: ResolvedModel[], allowUnregistered = false): ModelRegistry {
  const byAlias = new Map(models.map((m) => [m.alias, m] as const));
  return {
    warnings: [],
    list: () => [...byAlias.values()],
    resolve(selector: string): ResolvedModel {
      const hit = byAlias.get(selector);
      if (hit) return hit;
      const sep = selector.indexOf(":");
      if (sep > 0 && allowUnregistered) {
        const prefix = selector.slice(0, sep);
        const id = selector.slice(sep + 1);
        return {
          alias: selector,
          engine: prefix === "anthropic" ? "anthropic" : "openrouter",
          id,
          configuredId: id,
          params: {},
        };
      }
      throw new Error(`Unknown model alias "${selector}".`);
    },
  };
}

interface Behavior {
  /** Events per turn; the last entry repeats if the child is asked again. */
  turns?: AgentEvent[][];
  throwOnStart?: string;
  throwOnSend?: string;
  /** Mimics the real engine charging its own budget slice. */
  chargeUsd?: number;
  onStart?: (opts: SessionOpts) => Promise<void> | void;
}

class FakeEngine implements Engine {
  readonly starts: SessionOpts[] = [];
  readonly sends: UserInput[] = [];

  constructor(
    readonly id: EngineId,
    private readonly behaviors: Record<string, Behavior> = {},
    private readonly fallback: Behavior = { turns: [[done("done")]] },
  ) {}

  async startSession(opts: SessionOpts): Promise<AgentSession> {
    const b = this.behaviors[opts.model.alias] ?? this.fallback;
    this.starts.push(opts);
    if (b.onStart) await b.onStart(opts);
    if (b.throwOnStart) throw new Error(b.throwOnStart);

    const engine = this;
    const ref: SessionRef = {
      sessionId: `child-${opts.model.alias}-${this.starts.length}`,
      projectHash: "proj",
    };
    let turn = 0;

    return {
      ref,
      model: opts.model,
      send(input: UserInput): AsyncIterable<AgentEvent> {
        engine.sends.push(input);
        if (b.throwOnSend) throw new Error(b.throwOnSend);
        const scripted = b.turns ?? [[done("")]];
        const index = Math.min(turn, scripted.length - 1);
        const events = scripted[index] ?? [done("")];
        turn += 1;
        if (b.chargeUsd !== undefined && opts.budget) opts.budget.charge(b.chargeUsd);
        return (async function* stream(): AsyncGenerator<AgentEvent> {
          for (const ev of events) yield ev;
        })();
      },
      async interrupt(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  }
}

function fakeEngines(list: Engine[]): EngineRegistry {
  const map = new Map(list.map((e) => [e.id, e] as const));
  return {
    get engines() {
      return Object.fromEntries(map) as Partial<Record<EngineId, Engine>>;
    },
    get(id: EngineId): Engine {
      const e = map.get(id);
      if (!e) throw new Error(`no engine registered for "${id}"`);
      return e;
    },
    tryGet: (id: EngineId) => map.get(id),
    has: (id: EngineId) => map.has(id),
    register: (e: Engine) => void map.set(e.id, e),
  };
}

// ── event helpers ────────────────────────────────────────────────────────────

function done(text: string, stopReason: StopReason = "end_turn"): AgentEvent {
  return { type: "done", stopReason, text };
}

function usage(costUsd?: number): AgentEvent {
  const u = { tokensIn: 100, tokensOut: 20, tokensCached: 10, ...(costUsd !== undefined ? { costUsd } : {}) };
  return { type: "usage", usage: u };
}

function refusalEvents(): AgentEvent[] {
  return [
    {
      type: "error",
      error: { code: "refusal", category: "cyber", message: "declined: security content", retryable: false },
    },
    done("", "refusal"),
  ];
}

function budgetExhaustedEvents(): AgentEvent[] {
  return [usage(0.4), done("partial work", "budget_exhausted")];
}

// ── deps ─────────────────────────────────────────────────────────────────────

const PARENT_TOOLS: ToolDefinition[] = ["Read", "Grep", "Write", "Shell", "Delegate"].map((name) => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object" },
}));

const ENV: EnvInfo = { cwd: "/repo", platform: "linux", isGitRepo: true, gitBranch: "main", date: "2026-08-05" };

function config(overrides: Partial<BraidConfig["delegation"]> = {}, defaults: Partial<BraidConfig["defaults"]> = {}): BraidConfig {
  const base = structuredClone(defaultConfig);
  base.delegation = { ...base.delegation, ...overrides };
  base.defaults = { ...base.defaults, ...defaults };
  return base;
}

interface DepsOverrides {
  config?: BraidConfig;
  engines?: Engine[];
  models?: ResolvedModel[];
  allowUnregisteredRefs?: boolean;
  agents?: AgentDefinition[];
  depth?: number;
  parentModel?: ResolvedModel;
  tools?: ToolDefinition[];
  permissions?: PermissionEvaluator;
  budget?: SessionBudget;
  childBudgetFraction?: number;
  newTaskId?: () => string;
  /** Collector for child transcript headers; defaults to a no-op. */
  writeChildHeader?: (opts: WriteSessionHeaderOpts) => void;
  onUsage?: (record: UsageRecord) => void;
  /** Records the brokers the broker registers for its own children. */
  attachDelegate?: (sessionId: string, delegate: DelegateFn) => void;
  /** Records the completed child ids the broker retires from the store. */
  forgetDelegate?: (sessionId: string) => void;
  /** Records native SDK sub-agent definitions armed for the parent session. */
  nativeAgents?: NativeAgentHook;
}

function makeDeps(o: DepsOverrides = {}): BrokerDeps {
  const models = o.models ?? [FLASH, KIMI, SONNET, FABLE];
  const permissions =
    o.permissions ?? createEvaluator({ allow: PARENT_TOOLS.map((t) => t.name), deny: [], ask: [] });
  const deps: BrokerDeps = {
    config: o.config ?? config(),
    models: fakeRegistry(models, o.allowUnregisteredRefs ?? false),
    engines: fakeEngines(o.engines ?? [new FakeEngine("openrouter"), new FakeEngine("anthropic")]),
    agents: o.agents ?? [],
    parent: {
      ref: { sessionId: "parent-1", projectHash: "proj" },
      model: o.parentModel ?? FABLE,
      depth: o.depth ?? 0,
      tools: o.tools ?? PARENT_TOOLS,
      permissions,
      label: "coordinator",
    },
    context: {
      cwd: "/repo",
      homeDir: "/home/u",
      now: new Date("2026-08-05T00:00:00.000Z"),
      skills: [],
      claudeMd: [],
      env: ENV,
    },
    // Never let a test touch the real ~/.braid/sessions tree.
    writeChildHeader: o.writeChildHeader ?? ((): void => {}),
  };
  if (o.budget) deps.budget = o.budget;
  if (o.childBudgetFraction !== undefined) deps.childBudgetFraction = o.childBudgetFraction;
  if (o.newTaskId) deps.newTaskId = o.newTaskId;
  if (o.onUsage) deps.onUsage = o.onUsage;
  if (o.attachDelegate) deps.attachDelegate = o.attachDelegate;
  if (o.forgetDelegate) deps.forgetDelegate = o.forgetDelegate;
  if (o.nativeAgents) deps.nativeAgents = o.nativeAgents;
  return deps;
}

function agentDef(over: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    name: "bulk-refactor",
    description: "Mechanical multi-file edits.",
    model: "flash",
    tools: ["Read", "Grep"],
    systemPrompt: "You perform mechanical refactors exactly as instructed.",
    source: "project",
    path: "/repo/.claude/agents/bulk-refactor.md",
    ...over,
  };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release = (): void => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolution
// ─────────────────────────────────────────────────────────────────────────────

describe("resolution", () => {
  it("runs a named agent on its own model, with its system prompt, at depth + 1", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [[done("refactored 12 files")]] } });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], agents: [agentDef()] }));

    const result = await broker.delegate({ agent: "bulk-refactor", prompt: "rename getUserData" });

    expect(result.ok).toBe(true);
    expect(result.result).toBe("refactored 12 files");
    expect(result.model).toBe("flash");
    expect(or.starts).toHaveLength(1);
    const opts = or.starts[0]!;
    expect(opts.model.alias).toBe("flash");
    expect(opts.depth).toBe(1);
    expect(opts.label).toBe("bulk-refactor");
    expect(opts.system).toContain("You perform mechanical refactors exactly as instructed.");
    expect(opts.system).toContain("AGENT DEFINITION");
  });

  it("resolves a named agent with model: inherit onto the parent's model", async () => {
    const anthropic = new FakeEngine("anthropic", { fable: { turns: [[done("thought about it")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        agents: [agentDef({ name: "thinker", model: "inherit" })],
        parentModel: FABLE,
      }),
    );

    const result = await broker.delegate({ agent: "thinker", prompt: "ponder" });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("fable");
    expect(anthropic.starts[0]!.model.alias).toBe("fable");
  });

  it("reports an unknown agent name without spawning anything", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(makeDeps({ engines: [or], agents: [agentDef()] }));

    const result = await broker.delegate({ agent: "nope", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('unknown agent "nope"');
    expect(result.error?.message).toContain("bulk-refactor");
    expect(or.starts).toHaveLength(0);
  });

  it("runs an ad-hoc child with the coordinator-authored system prompt", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [[done("tests written")]] } });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({
      model: "flash",
      system: "You are a test-writing specialist. You only add tests.",
      prompt: "regression tests for discounts.ts",
      label: "test-writer",
    });

    expect(result.ok).toBe(true);
    expect(or.starts[0]!.system).toContain("You are a test-writing specialist.");
    expect(or.starts[0]!.label).toBe("test-writer");
  });

  it("gives an ad-hoc child with no system prompt a general-purpose worker role", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    await broker.delegate({ model: "flash", prompt: "do the thing" });

    expect(or.starts[0]!.system).toContain("general-purpose Braid worker");
  });

  it("falls back to defaults.subagent when neither agent nor model is named", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ prompt: "do the thing" });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("flash"); // defaults.subagent
  });

  it("refuses an empty prompt rather than spawning a child with nothing to do", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(makeDeps({ engines: [or] }));

    const result = await broker.delegate({ model: "flash", prompt: "   " });

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("non-empty `prompt`");
    expect(or.starts).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool grants
// ─────────────────────────────────────────────────────────────────────────────

describe("tool grants", () => {
  it("intersects the requested grant with the parent's and drops what the parent lacks", async () => {
    const or = new FakeEngine("openrouter");
    const intersects: (string[] | undefined)[] = [];
    const base = createEvaluator({ allow: ["Read", "Grep"], deny: [], ask: [] });
    const spy: PermissionEvaluator = {
      check: (t, i) => base.check(t, i),
      intersect(allowed) {
        intersects.push(allowed);
        return base.intersect(allowed);
      },
    };

    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        tools: PARENT_TOOLS.filter((t) => t.name === "Read" || t.name === "Grep"),
        permissions: spy,
      }),
    );

    // "Bash" is not in the parent's grant at all.
    await broker.delegate({ model: "flash", tools: ["Read", "Bash"], prompt: "look around" });

    const childTools = or.starts[0]!.tools.map((t) => t.name);
    expect(childTools).toEqual(["Read"]);
    expect(childTools).not.toContain("Bash");
    expect(intersects).toEqual([["Read"]]);

    // …and the narrowing is enforced by the evaluator too, not just the list.
    const perms = or.starts[0]!.permissions;
    expect(perms.check("Read", {}).verdict).toBe("allow");
    expect(perms.check("Bash", {}).verdict).toBe("deny");
    expect(perms.check("Grep", {}).verdict).toBe("deny");
  });

  it("never widens: a child requesting a tool the parent lacks gets it silently dropped", async () => {
    const or = new FakeEngine("openrouter");
    const parentGrant = PARENT_TOOLS.filter((t) => t.name === "Read");
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], tools: parentGrant }));

    const result = await broker.delegate({
      model: "flash",
      tools: ["Read", "Write", "Shell", "Delegate"],
      prompt: "x",
    });

    expect(result.ok).toBe(true);
    expect(or.starts[0]!.tools.map((t) => t.name)).toEqual(["Read"]);
    // Nothing in the result hints that the extra tools were ever requested —
    // the child simply never learns about capabilities it cannot have.
    expect(result.error).toBeUndefined();
  });

  it("inherits the parent's whole grant when no tools are requested", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    await broker.delegate({ model: "flash", prompt: "x" });

    expect(or.starts[0]!.tools.map((t) => t.name)).toEqual(PARENT_TOOLS.map((t) => t.name));
  });

  it("uses a named agent's own tools as the request", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], agents: [agentDef({ tools: ["Read", "Shell"] })] }),
    );

    await broker.delegate({ agent: "bulk-refactor", prompt: "x" });

    expect(or.starts[0]!.tools.map((t) => t.name)).toEqual(["Read", "Shell"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Context
// ─────────────────────────────────────────────────────────────────────────────

describe("child context", () => {
  it("gives a non-leaf child the model catalog and the Delegate tool", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], config: config({ maxDepth: 3 }), depth: 0 }),
    );

    await broker.delegate({ model: "flash", prompt: "x" });

    const opts = or.starts[0]!;
    expect(opts.system).toContain("MODEL CATALOG");
    expect(opts.tools.map((t) => t.name)).toContain("Delegate");
  });

  it("omits the model catalog and the Delegate tool once the child is at maxDepth", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], config: config({ maxDepth: 2 }), depth: 1 }),
    );

    await broker.delegate({ model: "flash", prompt: "x" });

    const opts = or.starts[0]!;
    expect(opts.depth).toBe(2);
    expect(opts.system).not.toContain("MODEL CATALOG");
    expect(opts.tools.map((t) => t.name)).not.toContain("Delegate");
    // Everything else is still there.
    expect(opts.system).toContain("SKILLS INDEX");
    expect(opts.system).toContain("ENVIRONMENT");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Limits
// ─────────────────────────────────────────────────────────────────────────────

describe("limits", () => {
  it("registers a broker for each child, so maxDepth: 2 is really two levels", async () => {
    // Without this the depth cap was advisory in the wrong direction: the
    // broker was only ever attached to the ROOT session, so a depth-1 child's
    // ctx.delegate stayed undefined and its Delegate tool reported itself
    // unavailable. `maxDepth: 2` advertised a level that did not exist.
    const or = new FakeEngine("openrouter");
    const attached: Array<{ sessionId: string; delegate: unknown }> = [];
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        config: config({ maxDepth: 2 }),
        depth: 0,
        attachDelegate: (sessionId, delegate) => attached.push({ sessionId, delegate }),
      }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "do a thing" });

    expect(result.ok).toBe(true);
    // The child got a broker of its own, keyed by its own session id.
    expect(attached).toHaveLength(1);
    expect(attached[0]?.sessionId).toBe(result.sessionRef.sessionId);
    expect(typeof attached[0]?.delegate).toBe("function");
  });

  it("gives a leaf child no broker, so the cap stays real", async () => {
    // A depth-1 child under maxDepth: 1 is a leaf. Handing it a broker would
    // make the cap unenforceable one level down.
    const or = new FakeEngine("openrouter");
    const attached: string[] = [];
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        config: config({ maxDepth: 1 }),
        depth: 0,
        attachDelegate: (sessionId) => attached.push(sessionId),
      }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "do a thing" });

    expect(result.ok).toBe(true);
    expect(attached).toEqual([]);
  });

  it("refuses to spawn at the depth cap and explains the cap", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], config: config({ maxDepth: 2 }), depth: 2 }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    // "limit", not "tool_failure": nothing ran, so this is the harness
    // declining rather than a tool breaking.
    expect(result.error?.code).toBe("limit");
    expect(result.error?.retryable).toBe(false);
    expect(result.error?.message).toContain("depth cap");
    expect(result.error?.message).toContain("maxDepth is 2");
    expect(or.starts).toHaveLength(0);
  });

  it("queues delegations past maxConcurrent instead of running them all at once", async () => {
    const gate = deferred();
    let started = 0;
    const or = new FakeEngine("openrouter", {
      flash: {
        turns: [[done("ok")]],
        onStart: async () => {
          started += 1;
          if (started === 1) await gate.promise;
        },
      },
    });
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], config: config({ maxConcurrent: 1 }) }),
    );

    const first = broker.delegate({ model: "flash", prompt: "one" });
    const second = broker.delegate({ model: "flash", prompt: "two" });

    await tick();
    expect(or.starts).toHaveLength(1); // the second is queued behind the semaphore

    gate.release();
    const results = await Promise.all([first, second]);

    expect(results.every((r) => r.ok)).toBe(true);
    expect(or.starts).toHaveLength(2);
  });

  it("runs delegations concurrently when the cap allows it", async () => {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done("ok")]], onStart: () => gate.promise },
    });
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], config: config({ maxConcurrent: 4 }) }),
    );

    const runs = [
      broker.delegate({ model: "flash", prompt: "one" }),
      broker.delegate({ model: "flash", prompt: "two" }),
      broker.delegate({ model: "flash", prompt: "three" }),
    ];

    await tick();
    expect(or.starts).toHaveLength(3);

    gate.release();
    expect((await Promise.all(runs)).every((r) => r.ok)).toBe(true);
  });

  it("refuses a model outside the delegation pool and lists the pool", async () => {
    const or = new FakeEngine("openrouter");
    const anthropic = new FakeEngine("anthropic");
    const broker = createBroker(
      makeDeps({ engines: [or, anthropic], config: config({ pool: ["flash", "kimi"] }) }),
    );

    const result = await broker.delegate({ model: "sonnet", prompt: "review this" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("limit");
    expect(result.error?.message).toContain('model "sonnet" is not in the delegation pool');
    expect(result.error?.message).toContain("flash, kimi");
    expect(anthropic.starts).toHaveLength(0);
  });

  it("does not pool-check an inherited model — the parent is already running on it", async () => {
    const anthropic = new FakeEngine("anthropic", { fable: { turns: [[done("ok")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        config: config({ pool: ["flash"] }),
        agents: [agentDef({ name: "peer", model: "inherit" })],
        parentModel: FABLE,
      }),
    );

    const result = await broker.delegate({ agent: "peer", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("fable");
  });

  it("refuses an unregistered explicit ref when allowUnregistered is false", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({ engines: [or], config: config({ allowUnregistered: false, pool: ["flash"] }) }),
    );

    const result = await broker.delegate({ model: "openrouter:qwen/qwen3-coder", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("limit");
    expect(result.error?.message).toContain("allowUnregistered");
    expect(or.starts).toHaveLength(0);
  });

  it("allows an unregistered explicit ref when allowUnregistered is true", async () => {
    const or = new FakeEngine("openrouter", {}, { turns: [[done("ok")]] });
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        config: config({ allowUnregistered: true, pool: ["flash"] }),
        allowUnregisteredRefs: true,
      }),
    );

    const result = await broker.delegate({ model: "openrouter:qwen/qwen3-coder", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(or.starts[0]!.model.id).toBe("qwen/qwen3-coder");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Budget
// ─────────────────────────────────────────────────────────────────────────────

describe("budget", () => {
  function budget(limitUsd = 5, dayLimitUsd = 20): SessionBudget {
    return createSessionBudget({ limitUsd, dayLimitUsd });
  }

  it("carves a slice from the parent's remaining headroom", async () => {
    const or = new FakeEngine("openrouter");
    const parentBudget = budget(5);
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], budget: parentBudget, childBudgetFraction: 0.1 }),
    );

    await broker.delegate({ model: "flash", prompt: "x" });

    expect(or.starts[0]!.budget?.limitUsd).toBeCloseTo(0.5, 10);
  });

  it("propagates the child's charges to the parent, exactly once", async () => {
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[usage(0.02), done("ok")]], chargeUsd: 0.02 }, // engine charges, like the real one
    });
    const parentBudget = budget(5);
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], budget: parentBudget }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(parentBudget.spentUsd()).toBeCloseTo(0.02, 10);
    expect(result.usage.costUsd).toBeCloseTo(0.02, 10);
  });

  it("reconciles the charge when the engine reports a cost without charging the slice", async () => {
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[usage(0.03), done("ok")]] }, // reports cost, charges nothing
    });
    const parentBudget = budget(5);
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], budget: parentBudget }));

    await broker.delegate({ model: "flash", prompt: "x" });

    expect(parentBudget.spentUsd()).toBeCloseTo(0.03, 10);
  });

  it("does not budget a subscription child — flat-rate work has no slice", async () => {
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [[done("reviewed")]] } });
    const broker = createBroker(
      makeDeps({ engines: [new FakeEngine("openrouter"), anthropic], budget: budget(5) }),
    );

    await broker.delegate({ model: "sonnet", prompt: "review this diff" });

    expect(anthropic.starts[0]!.budget).toBeUndefined();
  });

  it("fails an ad-hoc child closed when its slice exceeds confirmAboveUsd", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        config: config({ confirmAboveUsd: 0.1 }),
        budget: budget(5),
        childBudgetFraction: 0.5, // $2.50 slice
      }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("limit");
    expect(result.error?.message).toContain("confirmAboveUsd");
    expect(result.error?.message).toContain("non-interactive");
    expect(or.starts).toHaveLength(0);
  });

  it("does not apply confirmAboveUsd to a named agent — the cost was approved when the agent was written", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [[done("ok")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        config: config({ confirmAboveUsd: 0.1 }),
        budget: budget(5),
        childBudgetFraction: 0.5,
        agents: [agentDef()],
      }),
    );

    const result = await broker.delegate({ agent: "bulk-refactor", prompt: "x" });

    expect(result.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The failure contract
// ─────────────────────────────────────────────────────────────────────────────

describe("failure contract", () => {
  it("returns a refusal as a readable result, re-routes to the security coordinator, and does not retry", async () => {
    const or = new FakeEngine("openrouter");
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [refusalEvents()] } });
    const broker = createBroker(makeDeps({ engines: [or, anthropic] }));

    const result = await broker.delegate({ model: "sonnet", prompt: "threat-model the auth flow" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("refusal");
    expect(result.note).toContain("kimi"); // defaults.securityCoordinator
    expect(result.note).toContain("flash"); // defaults.securitySubagent
    expect(result.note).toContain("cyber");
    expect(result.note).toContain("NOT retried");
    // The whole point: no silent retry anywhere, on any engine.
    expect(anthropic.starts).toHaveLength(1);
    expect(or.starts).toHaveLength(0);
  });

  it("reroutes a budget-exhausted metered child through defaults.meteredFallback and says so", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [budgetExhaustedEvents()] } });
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [[usage(), done("finished on sonnet")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [or, anthropic],
        budget: createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 }),
        agents: [agentDef()],
      }),
    );

    const result = await broker.delegate({ agent: "bulk-refactor", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(result.model).toBe("sonnet");
    expect(result.result).toBe("finished on sonnet");
    expect(result.note).toBe("metered budget exhausted; ran on sonnet instead of flash");
    expect(anthropic.starts).toHaveLength(1);
    // Usage from both attempts is reported — the failed one was still spent.
    expect(result.usage.tokensIn).toBe(200);
    expect(result.usage.costUsd).toBeCloseTo(0.4, 10);
  });

  it("returns a clean budget error for a model with no fallback, stating why", async () => {
    const or = new FakeEngine("openrouter", { kimi: { turns: [budgetExhaustedEvents()] } });
    const anthropic = new FakeEngine("anthropic");
    const broker = createBroker(
      makeDeps({
        engines: [or, anthropic],
        budget: createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 }),
        agents: [agentDef({ name: "sec", model: "kimi" })],
      }),
    );

    const result = await broker.delegate({ agent: "sec", prompt: "threat model" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("budget_exhausted");
    expect(result.model).toBe("kimi");
    expect(result.note).toContain("no defaults.meteredFallback entry is configured");
    expect(result.note).toContain("refusal");
    // Nothing was rerouted — that is the point of kimi having no fallback.
    expect(anthropic.starts).toHaveLength(0);
    expect(or.starts).toHaveLength(1);
  });

  it("never propagates a throw from startSession", async () => {
    const or = new FakeEngine("openrouter", { flash: { throwOnStart: "socket hang up" } });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("internal");
    expect(result.error?.message).toContain("socket hang up");
  });

  it("never propagates a throw from send()", async () => {
    const or = new FakeEngine("openrouter", { flash: { throwOnSend: "stream exploded" } });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("stream exploded");
  });

  it("never propagates a throw from mid-stream", async () => {
    const boom = (async function* (): AsyncGenerator<AgentEvent> {
      yield { type: "text_delta", text: "partial" };
      throw new Error("mid-stream failure");
    })();
    const engine: Engine = {
      id: "openrouter",
      async startSession(opts) {
        return {
          ref: { sessionId: "c1", projectHash: "p" },
          model: opts.model,
          send: () => boom,
          async interrupt() {},
          async dispose() {},
        };
      },
    };
    const broker = createBroker(makeDeps({ engines: [engine, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("mid-stream failure");
  });

  it("returns an engine error as a structured failure", async () => {
    const or = new FakeEngine("openrouter", {
      flash: {
        turns: [
          [
            { type: "error", error: { code: "rate_limit", message: "429 from provider", retryable: true } },
            done("", "error"),
          ],
        ],
      },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("rate_limit");
    expect(result.error?.retryable).toBe(true);
  });

  it("reports a missing engine rather than throwing", async () => {
    const broker = createBroker(makeDeps({ engines: [new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("model_unavailable");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Background children
// ─────────────────────────────────────────────────────────────────────────────

describe("background children", () => {
  it("returns a task id immediately and delivers the result later", async () => {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[usage(0.01), done("found the regression in discounts.ts")]], onStart: () => gate.promise },
    });
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], newTaskId: () => "task-1" }),
    );

    const ack = await broker.delegate({ model: "flash", prompt: "bisect", background: true, label: "log-digger" });

    expect(ack.ok).toBe(true);
    // The handle is a first-class field, not a token smuggled inside prose.
    expect(ack.taskId).toBe("task-1");
    expect(typeof ack.result).toBe("string");
    expect(ack.result).toContain("task-1");
    expect(ack.result).toContain("flash");
    expect(ack.note).toContain("background task");

    expect(broker.pendingTasks()).toEqual([
      { id: "task-1", label: "log-digger", model: "flash", status: "running" },
    ]);

    gate.release();
    const settled = await broker.awaitTask("task-1");

    expect(settled.ok).toBe(true);
    expect(settled.result).toBe("found the regression in discounts.ts");
    expect(settled.taskId).toBe("task-1"); // self-identifying when several are in flight
    expect(settled.usage.costUsd).toBeCloseTo(0.01, 10);
    expect(broker.pendingTasks()).toEqual([]);
  });

  it("resolves awaitTask for an unknown id instead of rejecting", async () => {
    const broker = createBroker(makeDeps());

    const result = await broker.awaitTask("task-404");

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('no background task with id "task-404"');
  });

  it("keeps a background failure structured too", async () => {
    const or = new FakeEngine("openrouter", { flash: { throwOnStart: "gone" } });
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], newTaskId: () => "task-9" }),
    );

    await broker.delegate({ model: "flash", prompt: "x", background: true });
    const settled = await broker.awaitTask("task-9");

    expect(settled.ok).toBe(false);
    expect(settled.error?.message).toContain("gone");
  });

  it("will not start a background child inside the reserved wrap-up margin", async () => {
    const or = new FakeEngine("openrouter");
    const parentBudget = createSessionBudget({ limitUsd: 1, dayLimitUsd: 20 });
    parentBudget.charge(0.98); // past the 95% reserve
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], budget: parentBudget }));

    const result = await broker.delegate({ model: "flash", prompt: "x", background: true });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("budget_exhausted");
    expect(result.error?.message).toContain("reserved wrap-up margin");
    expect(or.starts).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Background redemption through the tool, via attachDelegate
//
// This is the smuggle test: the composition root hands `broker.delegate` to
// `ToolContextStore.attachDelegate` as a bare `DelegateFn`, and the store sets
// it on `ctx.delegate` unchanged. If the background surface does not survive
// that round trip, the tool cannot redeem anything in production — so these
// tests exercise the real glue (store -> for() -> ctx -> asBrokerDelegate)
// rather than hand-constructing a context with the capability wired in.
// ─────────────────────────────────────────────────────────────────────────────

describe("background redemption through attachDelegate", () => {
  const PERMS = createEvaluator({ allow: ["Delegate"], deny: [], ask: [] });

  function invocation(toolCallId: string, sessionId = "parent-1"): ToolInvocation {
    return {
      toolCallId,
      sessionRef: { sessionId, projectHash: "proj" },
      cwd: "/repo",
      depth: 0,
      permissions: PERMS,
      abortSignal: new AbortController().signal,
    };
  }

  /** The real glue: broker.delegate -> ToolContextStore.attachDelegate -> Delegate tool. */
  function harness() {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: {
        turns: [[usage(0.01), done("found the regression in discounts.ts")]],
        onStart: () => gate.promise,
      },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], newTaskId: () => "task-1" }));
    const store = new ToolContextStore("/repo", PERMS);
    store.attachDelegate("parent-1", broker.delegate);
    const runTool = createRunTool(() => [createDelegateTool()], store, { homeDir: join(tmpdir(), "braid-delegate-test-nohome") });
    return { gate, broker, runTool };
  }

  it("redeems a background task by id, and listTasks shows it only while running", async () => {
    const { gate, broker, runTool } = harness();

    const ack = await broker.delegate({ model: "flash", prompt: "bisect", background: true, label: "log-digger" });
    expect(ack.ok).toBe(true);
    // The ack says how to redeem — that is the whole point of the fix.
    expect(ack.result).toContain('Delegate({ taskId: "task-1" })');

    // While the child is still gated, listTasks shows it.
    const during = await runTool("Delegate", { listTasks: true }, invocation("call_list_1"));
    expect(during.isError).toBe(false);
    expect(during.output).toContain("task-1");
    expect(during.output).toContain("log-digger");
    expect(during.output).toContain("flash");

    gate.release();
    const redeemed = await runTool("Delegate", { taskId: "task-1" }, invocation("call_redeem"));

    expect(redeemed.isError).toBe(false);
    expect(redeemed.output).toContain("found the regression in discounts.ts");
    expect(redeemed.output).toContain("model flash");
    expect(redeemed.meta?.["taskId"]).toBe("task-1");

    // After settlement the task is gone from listTasks, and the result was
    // already redeemed (awaitTask resolves it once — the task map is done).
    const after = await runTool("Delegate", { listTasks: true }, invocation("call_list_2"));
    expect(after.isError).toBe(false);
    expect(after.output).toContain("No background tasks");
  });

  it("renders a failed background task as a structured failure on redeem", async () => {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: { throwOnStart: "provider 500", onStart: () => gate.promise },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], newTaskId: () => "task-9" }));
    const store = new ToolContextStore("/repo", PERMS);
    store.attachDelegate("parent-1", broker.delegate);
    const runTool = createRunTool(() => [createDelegateTool()], store, { homeDir: join(tmpdir(), "braid-delegate-test-nohome") });

    await broker.delegate({ model: "flash", prompt: "x", background: true });
    gate.release();

    const redeemed = await runTool("Delegate", { taskId: "task-9" }, invocation("call_fail"));

    expect(redeemed.isError).toBe(true);
    expect(redeemed.output).toContain("provider 500");
    expect(redeemed.meta?.["taskId"]).toBe("task-9");
    expect(redeemed.meta?.["errorCode"]).toBe("internal");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Child context retirement — forget() on completion
//
// `ToolContextStore.forget` exists to prune a session's entry once that
// session is over, but with no caller it was dead code: one approval-memory
// entry accrued per delegated child for the process lifetime. The broker is
// the component that knows when a child settles, so it announces it through
// `deps.forgetDelegate`, and the composition root answers by deleting that
// child from the store. These tests exercise that glue (broker ->
// forgetDelegate -> store) rather than hand-cleaning a context, and pin the
// two properties that matter: a completing child is retired, and a child
// still running is not.
// ─────────────────────────────────────────────────────────────────────────────

describe("child context retirement", () => {
  const PERMS = createEvaluator({ allow: PARENT_TOOLS.map((t) => t.name), deny: [], ask: [] });

  function invocation(sessionId: string): ToolInvocation {
    return {
      toolCallId: "call-x",
      sessionRef: { sessionId, projectHash: "proj" },
      cwd: "/repo",
      depth: 1,
      permissions: PERMS,
      abortSignal: new AbortController().signal,
    };
  }

  /** One broker per child (maxDepth: 2 so attachDelegate fires), wired to a
   *  real store through the same injection points the composition root uses. */
  function harness(o: { engines: Engine[]; newTaskId?: () => string }) {
    const store = new ToolContextStore("/repo", PERMS);
    const broker = createBroker(
      makeDeps({
        engines: o.engines,
        attachDelegate: (id, delegate) => store.attachDelegate(id, delegate),
        forgetDelegate: (id) => store.forget(id),
        ...(o.newTaskId ? { newTaskId: o.newTaskId } : {}),
      }),
    );
    store.attachDelegate("parent-1", broker.delegate);
    return { broker, store };
  }

  it("forgets a completed foreground child: no forget while it runs, its id retired the moment it settles", async () => {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done("did it")]], onStart: () => gate.promise },
    });
    const { broker, store } = harness({ engines: [or, new FakeEngine("anthropic")] });
    const forgetSpy = vi.spyOn(store, "forget");

    const childId = "child-flash-1";
    const running = broker.delegate({ model: "flash", prompt: "work" });
    await tick();

    // A session that has started but not settled must keep its store entry.
    expect(store.for(invocation(childId)).sessionRef.sessionId).toBe(childId);
    expect(forgetSpy).not.toHaveBeenCalled();

    // A remembered approval, recorded while the child was alive.
    const memo = store.approvalMemory(childId);

    gate.release();
    const result = await running;
    expect(result.ok).toBe(true);
    await tick();

    // The child id was the one retired…
    expect(forgetSpy).toHaveBeenCalledWith(childId);
    // …and the store is clean: a fresh context carries no broker, and the
    // approval memory is a new set, not the one the child recorded.
    expect(store.for(invocation(childId)).delegate).toBeUndefined();
    expect(store.approvalMemory(childId)).not.toBe(memo);
  });

  it("does not forget a still-running background child; forgets it once it settles", async () => {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done("late")]], onStart: () => gate.promise },
    });
    const { broker, store } = harness({ engines: [or, new FakeEngine("anthropic")], newTaskId: () => "task-1" });
    const forgetSpy = vi.spyOn(store, "forget");

    const ack = await broker.delegate({ model: "flash", prompt: "x", background: true });
    expect(ack.ok).toBe(true);

    // The background child is running and its context must survive.
    store.for(invocation("child-flash-1"));
    expect(forgetSpy).not.toHaveBeenCalled();

    gate.release();
    const settled = await broker.awaitTask("task-1");
    expect(settled.ok).toBe(true);

    expect(forgetSpy).toHaveBeenCalledWith("child-flash-1");
    expect(store.for(invocation("child-flash-1")).delegate).toBeUndefined();
  });

  it("forgetting an unknown session id is a no-op", async () => {
    const { store } = harness({ engines: [new FakeEngine("openrouter"), new FakeEngine("anthropic")] });

    expect(() => store.forget("no-such-child")).not.toThrow();
    // A later `for` under that id still works — nothing was left half-deleted.
    expect(store.for(invocation("no-such-child")).sessionRef.sessionId).toBe("no-such-child");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Structured output
// ─────────────────────────────────────────────────────────────────────────────

describe("structured output", () => {
  const schema = {
    type: "object",
    properties: { file: { type: "string" }, findings: { type: "array", items: { type: "string" } } },
    required: ["file", "findings"],
  };

  it("returns the parsed object when the child's output validates", async () => {
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done('{"file":"a.ts","findings":["null check"]}')]] },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({
      model: "flash",
      prompt: "audit a.ts",
      expect: { type: "json_schema", schema },
    });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ file: "a.ts", findings: ["null check"] });
    expect(or.sends).toHaveLength(1);
  });

  it("unwraps a fenced JSON block", async () => {
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done('Here you go:\n```json\n{"file":"a.ts","findings":[]}\n```\n')]] },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({
      model: "flash",
      prompt: "audit",
      expect: { type: "json_schema", schema },
    });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ file: "a.ts", findings: [] });
  });

  it("gives the child exactly one retry, with the validation errors appended", async () => {
    const or = new FakeEngine("openrouter", {
      flash: {
        turns: [
          [done("I looked at the file and found a null check problem.")],
          [done('{"file":"a.ts","findings":["null check"]}')],
        ],
      },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({
      model: "flash",
      prompt: "audit a.ts",
      expect: { type: "json_schema", schema },
    });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ file: "a.ts", findings: ["null check"] });
    expect(or.sends).toHaveLength(2);
    const retry = or.sends[1]!;
    expect(retry.type).toBe("text");
    const retryText = retry.type === "text" ? retry.text : "";
    expect(retryText).toContain("did not satisfy the JSON schema");
    expect(retryText).toContain("Validation errors:");
    expect(retryText).toContain('"required"');
  });

  it("fails after the single retry rather than looping", async () => {
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done("nope")], [done('{"file":"a.ts"}')]] },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({
      model: "flash",
      prompt: "audit",
      expect: { type: "json_schema", schema },
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("protocol");
    expect(result.error?.message).toContain("one corrective retry");
    expect(result.error?.message).toContain('missing required property "findings"');
    expect(or.sends).toHaveLength(2); // exactly one retry, never two
    expect(result.result).toBe('{"file":"a.ts"}'); // raw text is preserved for debugging
  });

  it("reports a type mismatch inside a property", async () => {
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done('{"file":42,"findings":[]}')], [done('{"file":42,"findings":[]}')]] },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({
      model: "flash",
      prompt: "audit",
      expect: { type: "json_schema", schema },
    });

    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain("$.file: expected string, got integer");
  });

  it("does not retry a refusal just because expect was set", async () => {
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [refusalEvents()] } });
    const broker = createBroker(makeDeps({ engines: [new FakeEngine("openrouter"), anthropic] }));

    const result = await broker.delegate({
      model: "sonnet",
      prompt: "audit",
      expect: { type: "json_schema", schema },
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("refusal");
    expect(anthropic.sends).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Native in-process agents (SPEC §6.7 optimization)
// ─────────────────────────────────────────────────────────────────────────────

describe("native agents route", () => {
  it("takes the native path for a Claude→Claude delegation, arming the SDK agent with the identical intersected grant", async () => {
    const registered: Array<{ sessionId: string; name: string; def: unknown }> = [];
    const anthropic = new FakeEngine("anthropic");
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        agents: [agentDef({ name: "sonnet-worker", model: "inherit", tools: ["Read", "Grep", "Write", "Bash"] })],
        nativeAgents: (sessionId, name, def) => void registered.push({ sessionId, name, def }),
      }),
    );

    const result = await broker.delegate({ agent: "sonnet-worker", prompt: "do it" });

    // Native: no child session was started, and the coordinator got an in-band
    // note naming the in-process agent rather than a child result.
    expect(anthropic.starts).toHaveLength(0);
    expect(result.ok).toBe(true);
    expect(result.note).toContain("delegated natively");
    expect(result.note).toContain("sonnet-worker-1");

    // The SDK agent definition carries EXACTLY the broker's intersection: the
    // agent asked for Bash, which the parent was never granted, so it is silent
    // (never wider), and the retained names match the broker's own list.
    expect(registered).toHaveLength(1);
    const entry = registered[0]!;
    expect(entry.sessionId).toBe("parent-1");
    expect(entry.name).toBe("sonnet-worker-1");
    const def = entry.def as { tools: string[]; model: string; prompt: string; description: string };
    expect(def.tools).toEqual(["Read", "Grep", "Write"]);
    expect(def.model).toBe("claude-fable-5");
    // Same system prompt the broker would assemble for the child: the agent's
    // file body under the broker's AGENT DEFINITION slot.
    expect(def.prompt).toContain("You perform mechanical refactors exactly as instructed.");
    expect(def.prompt).toContain("AGENT DEFINITION");
  });

  it("keeps cross-engine delegations on the broker path — nothing native is armed", async () => {
    const registered: Array<{ sessionId: string; name: string; def: unknown }> = [];
    const openrouter = new FakeEngine("openrouter", { flash: { turns: [[done("did the work")]] } });
    const anthropic = new FakeEngine("anthropic");
    const broker = createBroker(
      makeDeps({
        engines: [openrouter, anthropic],
        agents: [agentDef()], // bulk-refactor runs on flash (openrouter)
        nativeAgents: (sessionId, name, def) => void registered.push({ sessionId, name, def }),
      }),
    );

    const result = await broker.delegate({ agent: "bulk-refactor", prompt: "x" });

    expect(registered).toHaveLength(0);
    expect(openrouter.starts).toHaveLength(1);
    expect(result.ok).toBe(true);
    expect(result.result).toBe("did the work");
    expect(result.note).toBeUndefined();
  });

  it("keeps background Claude→Claude delegations on the broker path", async () => {
    const registered: Array<{ sessionId: string; name: string; def: unknown }> = [];
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [[done("bg done")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        nativeAgents: (sessionId, name, def) => void registered.push({ sessionId, name, def }),
        newTaskId: () => "task-1",
      }),
    );

    const result = await broker.delegate({ model: "sonnet", prompt: "burst", background: true });

    expect(registered).toHaveLength(0);
    await broker.awaitTask("task-1");
    expect(anthropic.starts).toHaveLength(1);
    expect(result.ok).toBe(true);
  });

  it("keeps the broker path when the parent is not an Anthropic session", async () => {
    const registered: Array<{ sessionId: string; name: string; def: unknown }> = [];
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [[done("from sonnet")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        parentModel: KIMI, // openrouter coordinator
        nativeAgents: (sessionId, name, def) => void registered.push({ sessionId, name, def }),
      }),
    );

    const result = await broker.delegate({ model: "sonnet", prompt: "x" });

    expect(registered).toHaveLength(0);
    expect(anthropic.starts).toHaveLength(1);
    expect(result.result).toBe("from sonnet");
  });

  it("does not take the native path when no native-route host is present (default wiring)", async () => {
    // No nativeAgents dep, and FakeEngine has no NativeAgentHost surface — the
    // broker must fall back to spawning, exactly today's behaviour.
    const anthropic = new FakeEngine("anthropic", { fable: { turns: [[done("broker done")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        agents: [agentDef({ name: "sonnet-worker", model: "inherit", tools: ["Read"] })],
      }),
    );

    const result = await broker.delegate({ agent: "sonnet-worker", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(anthropic.starts).toHaveLength(1);
    expect(result.result).toBe("broker done");
  });

  it("gives each native registration a unique name so grants never merge", async () => {
    const registered: Array<{ name: string; def: unknown }> = [];
    const anthropic = new FakeEngine("anthropic");
    const broker = createBroker(
      makeDeps({
        engines: [new FakeEngine("openrouter"), anthropic],
        nativeAgents: (sessionId, name, def) => void registered.push({ name, def }),
      }),
    );

    // Two requests with different grants must land on two agents, not merge.
    await broker.delegate({ model: "sonnet", prompt: "one", tools: ["Read"] });
    await broker.delegate({ model: "sonnet", prompt: "two", tools: ["Read", "Grep"] });

    expect(registered.map((r) => r.name)).toEqual(["sonnet-1", "sonnet-2"]);
    expect((registered[0]!.def as { tools: string[] }).tools).toEqual(["Read"]);
    expect((registered[1]!.def as { tools: string[] }).tools).toEqual(["Read", "Grep"]);
  });

  it("routes the software-budget slice case to the broker path (the SDK knows nothing about budgets)", () => {
    // A slice for a C→C child is unreachable on today's broker semantics
    // (subscription work is flat-rate, so `spawn` never carves one), so the
    // guard is tested on the pure eligibility predicate: when a slice IS
    // active the native route is off, exactly as the spec's fallback demands.
    const eligible = shouldTakeNativePath({
      parentEngine: "anthropic",
      childEngine: "anthropic",
      sliceActive: true,
    });
    expect(eligible).toBe(false);
    // And the same predicate keeps the native route on for the clean case.
    expect(
      shouldTakeNativePath({ parentEngine: "anthropic", childEngine: "anthropic" }),
    ).toBe(true);
    expect(
      shouldTakeNativePath({ parentEngine: "anthropic", childEngine: "openrouter" }),
    ).toBe(false);
    expect(
      shouldTakeNativePath({ parentEngine: "openrouter", childEngine: "anthropic" }),
    ).toBe(false);
    expect(
      shouldTakeNativePath({ parentEngine: "anthropic", childEngine: "anthropic", background: true }),
    ).toBe(false);
    expect(
      shouldTakeNativePath({ parentEngine: "anthropic", childEngine: "anthropic", expect: true }),
    ).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The Delegate tool
// ─────────────────────────────────────────────────────────────────────────────

describe("Delegate tool", () => {
  function ctxWith(delegate?: ToolContext["delegate"]): ToolContext {
    const ctx: ToolContext = {
      cwd: "/repo",
      permissions: createEvaluator({ allow: ["Delegate"], deny: [], ask: [] }),
      sessionRef: { sessionId: "parent-1", projectHash: "proj" },
    };
    if (delegate) ctx.delegate = delegate;
    return ctx;
  }

  function okResult(over: Partial<DelegateResult> = {}): DelegateResult {
    return {
      ok: true,
      result: "child says hi",
      model: "flash",
      usage: { tokensIn: 100, tokensOut: 20, tokensCached: 10, costUsd: 0.0123 },
      sessionRef: { sessionId: "child-1", projectHash: "proj" },
      ...over,
    };
  }

  it("declares an input schema matching DelegateRequest", () => {
    const tool = createDelegateTool();
    const schema = tool.definition.inputSchema;
    const props = schema["properties"] as Record<string, unknown>;

    expect(Object.keys(props).sort()).toEqual(
      ["agent", "background", "expect", "label", "listTasks", "model", "prompt", "system", "taskId", "tools"].sort(),
    );
    // No required set: `prompt` is required for spawning but `taskId`/`listTasks`
    // are prompt-less modes, and a client-side schema demanding `prompt` would make
    // them uncallable. The parser enforces spawn-mode's prompt.
    expect(schema["required"]).toEqual([]);
    expect(tool.definition.name).toBe("Delegate");
  });

  it("tells the coordinator when to delegate, when not to, and how security routing works", () => {
    const description = createDelegateTool().definition.description;

    expect(description).toContain("DELEGATE WHEN");
    expect(description).toContain("DO NOT DELEGATE WHEN");
    expect(description).toContain("kimi");
    expect(description).toContain("flash");
    expect(description).toMatch(/refus/i);
    expect(description).toMatch(/narrow/i);
  });

  it("renders a successful delegation with the child's model, note, and usage", async () => {
    const tool = createDelegateTool(async () => okResult({ note: "ran on sonnet instead of flash" }));

    const res = await tool.run({ model: "flash", prompt: "x" }, ctxWith());

    expect(res.isError).toBe(false);
    expect(res.output).toContain("model flash");
    expect(res.output).toContain("Note: ran on sonnet instead of flash");
    expect(res.output).toContain("100 in / 20 out");
    expect(res.output).toContain("$0.0123");
    expect(res.output).toContain("child says hi");
  });

  it("renders a structured result as JSON", async () => {
    const tool = createDelegateTool(async () => okResult({ result: { file: "a.ts", findings: [] } }));

    const res = await tool.run({ prompt: "x" }, ctxWith());

    expect(res.output).toContain('"file": "a.ts"');
  });

  it("renders a failed delegation as an error result the model can act on", async () => {
    const tool = createDelegateTool(async () =>
      okResult({
        ok: false,
        result: "",
        error: { code: "refusal", message: "declined", retryable: false },
        note: "re-route to kimi",
      }),
    );

    const res = await tool.run({ model: "sonnet", prompt: "x" }, ctxWith());

    expect(res.isError).toBe(true);
    expect(res.output).toContain("failed (refusal)");
    expect(res.output).toContain("Note: re-route to kimi");
  });

  it("prefers ctx.delegate over the injected fallback", async () => {
    const tool = createDelegateTool(async () => okResult({ model: "fallback" }));

    const res = await tool.run({ prompt: "x" }, ctxWith(async () => okResult({ model: "from-ctx" })));

    expect(res.output).toContain("from-ctx");
  });

  it("explains itself when no delegate is available", async () => {
    const tool = createDelegateTool();

    const res = await tool.run({ prompt: "x" }, ctxWith());

    expect(res.isError).toBe(true);
    expect(res.output).toContain("maximum delegation depth");
  });

  it("rejects malformed input without throwing", async () => {
    const tool = createDelegateTool(async () => okResult());

    for (const bad of [null, "string", { prompt: 42 }, { prompt: "" }, { prompt: "x", tools: "Read" }, { prompt: "x", background: "yes" }]) {
      const res = await tool.run(bad, ctxWith());
      expect(res.isError).toBe(true);
      expect(res.output).toContain("invalid Delegate input");
    }
  });

  it("survives a broker that throws, against its contract", async () => {
    const tool = createDelegateTool(async () => {
      throw new Error("broker bug");
    });

    const res = await tool.run({ prompt: "x" }, ctxWith());

    expect(res.isError).toBe(true);
    expect(res.output).toContain("broker bug");
  });

  it("names the background task in the rendered output", () => {
    const request: DelegateRequest = { model: "flash", prompt: "x", background: true };
    const rendered = renderDelegateResult(okResult({ result: "task-1", note: "background task started" }), request);

    expect(rendered).toContain("Started background task task-1");
  });

  it("end-to-end: the tool drives a real broker", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [[usage(0.005), done("did the work")]] } });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));
    const tool = createDelegateTool(broker.delegate);

    const res = await tool.run({ model: "flash", tools: ["Read"], prompt: "do the work" }, ctxWith());

    expect(res.isError).toBe(false);
    expect(res.output).toContain("did the work");
    expect(res.meta?.["model"]).toBe("flash");
    expect(or.starts[0]!.tools.map((t) => t.name)).toEqual(["Read"]);
  });

  it("renders a harness decline differently from a child that ran and failed", () => {
    const declined = renderDelegateResult(
      okResult({
        ok: false,
        result: "",
        model: "sonnet",
        error: { code: "limit", message: "model \"sonnet\" is not in the delegation pool.", retryable: false },
      }),
      { model: "sonnet", prompt: "x" },
    );

    expect(declined).toContain("declined by the harness (limit)");
    expect(declined).toContain("No child was spawned and nothing was spent");
    expect(declined).toContain("re-plan");
    expect(declined).not.toContain("failed (");
    // A decline has no usage to report — reporting "0 in / 0 out" invites the
    // reader to believe a child ran and did nothing.
    expect(declined).not.toContain("Usage:");

    const ranAndFailed = renderDelegateResult(
      okResult({
        ok: false,
        result: "",
        error: { code: "rate_limit", message: "429 from provider", retryable: true },
      }),
      { model: "flash", prompt: "x" },
    );

    expect(ranAndFailed).toContain("failed (rate_limit)");
    expect(ranAndFailed).toContain("The child session ran and failed on a retryable error");
    expect(ranAndFailed).not.toContain("declined by the harness");
  });

  it("teaches the difference between a decline and a failure in its description", () => {
    const description = createDelegateTool().definition.description;

    expect(description).toContain("Declined by the harness");
    expect(description).toContain("nothing was spent");
    expect(description).toContain("The child ran and");
  });

  it("renders a per-model breakdown when a fallback split the spend", () => {
    const rendered = renderDelegateResult(
      okResult({
        model: "sonnet",
        usage: { tokensIn: 200, tokensOut: 40, tokensCached: 20, costUsd: 0.4 },
        perModelUsage: [
          { model: "flash", engine: "openrouter", usage: { tokensIn: 100, tokensOut: 20, tokensCached: 10, costUsd: 0.4 } },
          { model: "sonnet", engine: "anthropic", usage: { tokensIn: 100, tokensOut: 20, tokensCached: 10 } },
        ],
      }),
      { model: "flash", prompt: "x" },
    );

    expect(rendered).toContain("Per model:");
    expect(rendered).toContain("flash (openrouter): 100 in / 20 out · 10 cached · $0.4000");
    expect(rendered).toContain("sonnet (anthropic): 100 in / 20 out · 10 cached · subscription");
  });

  it("puts the task id, spawned-by edge, and per-model usage in meta", async () => {
    const tool = createDelegateTool(async () =>
      okResult({
        taskId: "task-7",
        sessionRef: { sessionId: "child-1", projectHash: "proj", parentSessionId: "parent-1", spawnedBy: "call_abc" },
        perModelUsage: [
          { model: "flash", engine: "openrouter", usage: { tokensIn: 1, tokensOut: 1, tokensCached: 0 } },
          { model: "sonnet", engine: "anthropic", usage: { tokensIn: 2, tokensOut: 2, tokensCached: 0 } },
        ],
      }),
    );

    const res = await tool.run({ prompt: "x", background: true }, ctxWith());

    expect(res.meta?.["taskId"]).toBe("task-7");
    expect(res.meta?.["spawnedBy"]).toBe("call_abc");
    expect((res.meta?.["perModelUsage"] as unknown[]).length).toBe(2);
  });

  it("rejects taskId/listTasks combined with spawn fields or each other", async () => {
    const broker = createBroker(makeDeps({ engines: [new FakeEngine("openrouter"), new FakeEngine("anthropic")] }));
    const tool = createDelegateTool(broker.delegate);

    for (const bad of [
      { taskId: "task-1", prompt: "x" },
      { taskId: "task-1", model: "flash" },
      { taskId: "task-1", background: true },
      { listTasks: true, prompt: "x" },
      { listTasks: true, model: "flash" },
      { taskId: "task-1", listTasks: true },
      { taskId: "" },
      { listTasks: false },
    ]) {
      const res = await tool.run(bad, ctxWith());
      expect(res.isError).toBe(true);
      expect(res.output).toContain("invalid Delegate input");
    }
  });

  it("surfaces an unknown-id refusal naming the known task ids", async () => {
    const gate = deferred();
    const or = new FakeEngine("openrouter", {
      flash: { turns: [[done("late")]], onStart: () => gate.promise },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")], newTaskId: () => "task-1" }));
    const tool = createDelegateTool(broker.delegate);

    // A known id must exist for the refusal to be able to name it.
    await broker.delegate({ model: "flash", prompt: "x", background: true });

    const res = await tool.run({ taskId: "task-404" }, ctxWith());

    expect(res.isError).toBe(true);
    expect(res.output).toContain('no background task with id "task-404"');
    expect(res.output).toContain("task-1");
  });

  it("explains results are unavailable when the delegate is not a broker delegate", async () => {
    // A legacy-style delegate: a plain DelegateFn with no background surface.
    const tool = createDelegateTool(async () => okResult());

    for (const bad of [{ taskId: "task-1" }, { listTasks: true }]) {
      const res = await tool.run(bad, ctxWith());
      expect(res.isError).toBe(false);
      expect(res.output).toContain("not available");
      expect(res.output).toContain("redeem");
    }
  });

  it("explains results are unavailable when there is no delegate at all", async () => {
    const tool = createDelegateTool(); // no fallback, and ctx has no delegate

    for (const bad of [{ taskId: "task-1" }, { listTasks: true }]) {
      const res = await tool.run(bad, ctxWith());
      expect(res.isError).toBe(false);
      expect(res.output).toContain("not available");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Delegation edges — spawnedBy
// ─────────────────────────────────────────────────────────────────────────────

describe("delegation edges", () => {
  const PERMS = createEvaluator({ allow: PARENT_TOOLS.map((t) => t.name), deny: [], ask: [] });

  function invocation(toolCallId: string, sessionId = "parent-1"): ToolInvocation {
    return {
      toolCallId,
      sessionRef: { sessionId, projectHash: "proj" },
      cwd: "/repo",
      depth: 0,
      permissions: PERMS,
      abortSignal: new AbortController().signal,
    };
  }

  it("threads the engine's tool-call id all the way to the child ref and its transcript header", async () => {
    const headers: WriteSessionHeaderOpts[] = [];
    const or = new FakeEngine("openrouter", { flash: { turns: [[done("did it")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        writeChildHeader: (h) => void headers.push(h),
      }),
    );

    // The real path: engine invocation -> ToolContextStore -> ToolContext ->
    // Delegate tool -> broker. Nothing here fabricates the id downstream of
    // where the engine hands it over.
    const store = new ToolContextStore("/repo", PERMS);
    store.attachDelegate("parent-1", broker.delegate);
    const runTool = createRunTool(() => [createDelegateTool()], store, { homeDir: join(tmpdir(), "braid-delegate-test-nohome") });

    const res = await runTool("Delegate", { model: "flash", prompt: "do it" }, invocation("call_abc"));

    expect(res.isError).toBe(false);
    expect(res.meta?.["spawnedBy"]).toBe("call_abc");

    // …and the edge is on disk, which is what makes the tree reconstructable
    // from transcripts alone once the process is gone.
    expect(headers).toHaveLength(1);
    const header = headers[0]!;
    expect(header.spawnedBy).toBe("call_abc");
    expect(header.parentSessionId).toBe("parent-1");
    expect(header.sessionId).toBe("child-flash-1");
    expect(header.model).toBe("deepseek/deepseek-v4-flash");
    expect(header.label).toBe("flash");
  });

  it("gives each tool call in a session its own edge", async () => {
    const headers: WriteSessionHeaderOpts[] = [];
    const or = new FakeEngine("openrouter", { flash: { turns: [[done("ok")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        writeChildHeader: (h) => void headers.push(h),
      }),
    );
    const store = new ToolContextStore("/repo", PERMS);
    store.attachDelegate("parent-1", broker.delegate);
    const runTool = createRunTool(() => [createDelegateTool()], store, { homeDir: join(tmpdir(), "braid-delegate-test-nohome") });

    await runTool("Delegate", { model: "flash", prompt: "one" }, invocation("call_1"));
    await runTool("Delegate", { model: "flash", prompt: "two" }, invocation("call_2"));

    expect(headers.map((h) => h.spawnedBy)).toEqual(["call_1", "call_2"]);
  });

  it("stamps spawnedBy on the child SessionRef, including on a failed child", async () => {
    const or = new FakeEngine("openrouter", {
      flash: {
        turns: [[{ type: "error", error: { code: "rate_limit", message: "429", retryable: true } }, done("", "error")]],
      },
    });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const req: BrokeredDelegateRequest = { model: "flash", prompt: "x", spawnedBy: "call_ok" };
    const ok = await broker.delegate(req);
    expect(ok.sessionRef.spawnedBy).toBe("call_ok");
    expect(ok.sessionRef.parentSessionId).toBe("parent-1");
  });

  it("does not stamp spawnedBy on a refusal that never produced a child", async () => {
    const or = new FakeEngine("openrouter");
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], config: config({ maxDepth: 1 }), depth: 1 }),
    );

    const req: BrokeredDelegateRequest = { model: "flash", prompt: "x", spawnedBy: "call_nope" };
    const result = await broker.delegate(req);

    expect(result.ok).toBe(false);
    // The returned ref is the PARENT's own — labelling it as spawned by this
    // call would invent a self-edge in the tree.
    expect(result.sessionRef.sessionId).toBe("parent-1");
    expect(result.sessionRef.spawnedBy).toBeUndefined();
  });

  it("writes no header when the child never started", async () => {
    const headers: WriteSessionHeaderOpts[] = [];
    const or = new FakeEngine("openrouter", { flash: { throwOnStart: "socket hang up" } });
    const broker = createBroker(
      makeDeps({ engines: [or, new FakeEngine("anthropic")], writeChildHeader: (h) => void headers.push(h) }),
    );

    await broker.delegate({ model: "flash", prompt: "x" });

    expect(headers).toEqual([]);
  });

  it("keeps delegating when the header write throws", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [[done("still fine")]] } });
    const broker = createBroker(
      makeDeps({
        engines: [or, new FakeEngine("anthropic")],
        writeChildHeader: () => {
          throw new Error("disk full");
        },
      }),
    );

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(result.result).toBe("still fine");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Per-model cost attribution
// ─────────────────────────────────────────────────────────────────────────────

describe("per-model usage attribution", () => {
  function fallbackBroker(records: UsageRecord[]): ReturnType<typeof createBroker> {
    const or = new FakeEngine("openrouter", { flash: { turns: [budgetExhaustedEvents()] } });
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [[usage(), done("finished on sonnet")]] } });
    return createBroker(
      makeDeps({
        engines: [or, anthropic],
        budget: createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 }),
        agents: [agentDef()],
        onUsage: (r) => void records.push(r),
      }),
    );
  }

  it("breaks the spend down per model after a metered fallback", async () => {
    const broker = fallbackBroker([]);

    const result = await broker.delegate({ agent: "bulk-refactor", prompt: "x" });

    expect(result.ok).toBe(true);
    // The combined figure is still a sum — that is what `usage` means…
    expect(result.usage.tokensIn).toBe(200);
    expect(result.usage.costUsd).toBeCloseTo(0.4, 10);
    // …but the sum is no longer the only thing on offer.
    expect(result.perModelUsage).toEqual([
      { model: "flash", engine: "openrouter", usage: { tokensIn: 100, tokensOut: 20, tokensCached: 10, costUsd: 0.4 } },
      { model: "sonnet", engine: "anthropic", usage: { tokensIn: 100, tokensOut: 20, tokensCached: 10 } },
    ]);
    // The whole $0.40 belongs to flash; sonnet is flat-rate and cost nothing.
    const flash = result.perModelUsage?.[0];
    expect(flash?.usage.costUsd).toBeCloseTo(0.4, 10);
    expect(result.perModelUsage?.[1]?.usage.costUsd).toBeUndefined();
  });

  it("records one ledger entry per model, not one merged entry", async () => {
    const records: UsageRecord[] = [];
    const broker = fallbackBroker(records);

    await broker.delegate({ agent: "bulk-refactor", prompt: "x" });
    await tick();

    expect(records).toHaveLength(2);
    expect(records.map((r) => r.model)).toEqual(["deepseek/deepseek-v4-flash", "claude-sonnet-5"]);
    expect(records.map((r) => r.engine)).toEqual(["openrouter", "anthropic"]);
    // Each entry carries its own model's spend, and its own child session id.
    expect(records[0]!.costUsd).toBeCloseTo(0.4, 10);
    expect(records[1]!.costUsd).toBeUndefined();
    expect(records[0]!.tokensIn).toBe(100);
    expect(records[1]!.tokensIn).toBe(100);
    expect(new Set(records.map((r) => r.sessionId)).size).toBe(2);
    expect(records.every((r) => r.parentSessionId === "parent-1")).toBe(true);
  });

  it("omits perModelUsage when only one model ran", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [[usage(0.01), done("ok")]] } });
    const broker = createBroker(makeDeps({ engines: [or, new FakeEngine("anthropic")] }));

    const result = await broker.delegate({ model: "flash", prompt: "x" });

    expect(result.ok).toBe(true);
    expect(result.perModelUsage).toBeUndefined();
  });

  it("attributes both models even when the fallback also fails", async () => {
    const or = new FakeEngine("openrouter", { flash: { turns: [budgetExhaustedEvents()] } });
    const anthropic = new FakeEngine("anthropic", { sonnet: { turns: [refusalEvents()] } });
    const broker = createBroker(
      makeDeps({
        engines: [or, anthropic],
        budget: createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 }),
        agents: [agentDef()],
      }),
    );

    const result = await broker.delegate({ agent: "bulk-refactor", prompt: "x" });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("refusal");
    expect(result.perModelUsage?.map((e) => e.model)).toEqual(["flash", "sonnet"]);
  });
});
