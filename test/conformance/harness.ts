/**
 * Shared fixtures for the conformance suite (SPEC.md §7).
 *
 * Nothing here touches the network, the real `~/.braid` tree, or a real
 * provider. Every engine is scripted, every clock is injected, and every
 * random number comes from a seeded generator — a conformance failure must
 * always be reproducible from the test name alone.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../../src/config/defaults.js";
import type { EnvInfo } from "../../src/context/knowledge.js";
import type { EngineRegistry } from "../../src/engines/index.js";
import type { ModelRegistry } from "../../src/models/registry.js";
import type { BrokerDeps } from "../../src/delegate/index.js";
import { createEvaluator } from "../../src/permissions/evaluator.js";
import type { WriteSessionHeaderOpts } from "../../src/session/store.js";
import type { SessionBudget } from "../../src/usage/budget.js";
import type {
  AgentDefinition,
  AgentEvent,
  AgentSession,
  BraidConfig,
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
} from "../../src/types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Permissions / tool context
// ─────────────────────────────────────────────────────────────────────────────

export function allowAll(): PermissionEvaluator {
  const evaluator: PermissionEvaluator = {
    check: () => ({ verdict: "allow" }),
    intersect: () => evaluator,
  };
  return evaluator;
}

export const CONFORMANCE_SESSION_REF: SessionRef = {
  sessionId: "conformance-session",
  projectHash: "conformance-project",
};

export function makeCtx(cwd: string, permissions: PermissionEvaluator = allowAll()): ToolContext {
  return { cwd, permissions, sessionRef: { ...CONFORMANCE_SESSION_REF } };
}

// ─────────────────────────────────────────────────────────────────────────────
// Temp fixture projects
// ─────────────────────────────────────────────────────────────────────────────

export async function makeTempDir(prefix = "braid-conf-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}

/** fast-glob emits forward slashes on every platform; normalize before comparing. */
export function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Escape a literal string for embedding in a RegExp (paths contain `\` and `.`). */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ─────────────────────────────────────────────────────────────────────────────
// Models, engines, registries
// ─────────────────────────────────────────────────────────────────────────────

export function model(alias: string, engine: EngineId, id = `${alias}-id`): ResolvedModel {
  return { alias, engine, id, configuredId: id, params: {} };
}

/** The four models the quadrant matrix is built from. */
export const FABLE = model("fable", "anthropic", "claude-fable-5");
export const SONNET = model("sonnet", "anthropic", "claude-sonnet-5");
export const KIMI = model("kimi", "openrouter", "moonshotai/kimi-k3");
export const FLASH = model("flash", "openrouter", "deepseek/deepseek-v4-flash");

export function fakeRegistry(models: ResolvedModel[], allowUnregistered = false): ModelRegistry {
  const byAlias = new Map(models.map((m) => [m.alias, m] as const));
  return {
    warnings: [],
    list: () => [...byAlias.values()],
    resolve(selector: string): ResolvedModel {
      const hit = byAlias.get(selector);
      if (hit) return hit;
      const sep = selector.indexOf(":");
      if (sep > 0 && allowUnregistered) {
        const id = selector.slice(sep + 1);
        return {
          alias: selector,
          engine: selector.slice(0, sep) === "anthropic" ? "anthropic" : "openrouter",
          id,
          configuredId: id,
          params: {},
        };
      }
      throw new Error(`Unknown model alias "${selector}".`);
    },
  };
}

export interface EngineBehavior {
  /** Events per turn; the last entry repeats if the child is driven again. */
  turns?: AgentEvent[][];
  /** Mimics a real engine charging the budget slice it was handed. */
  chargeUsd?: number;
  throwOnStart?: string;
}

/**
 * A scripted `Engine`. Records every `SessionOpts` it was started with, which
 * is what the context-drift and tool-grant assertions read.
 */
export class ScriptedEngine implements Engine {
  readonly starts: SessionOpts[] = [];
  readonly sends: UserInput[] = [];

  constructor(
    readonly id: EngineId,
    private readonly behaviors: Record<string, EngineBehavior> = {},
    private readonly fallback: EngineBehavior = { turns: [[doneEvent("ok")]] },
  ) {}

  async startSession(opts: SessionOpts): Promise<AgentSession> {
    const behavior = this.behaviors[opts.model.alias] ?? this.fallback;
    this.starts.push(opts);
    if (behavior.throwOnStart) throw new Error(behavior.throwOnStart);

    const engine = this;
    const ref: SessionRef = {
      sessionId: `child-${opts.model.alias}-${this.starts.length}`,
      projectHash: "conformance-project",
    };
    let turn = 0;

    return {
      ref,
      model: opts.model,
      send(input: UserInput): AsyncIterable<AgentEvent> {
        engine.sends.push(input);
        const scripted = behavior.turns ?? [[doneEvent("")]];
        const index = Math.min(turn, scripted.length - 1);
        const events = scripted[index] ?? [doneEvent("")];
        turn += 1;
        if (behavior.chargeUsd !== undefined && opts.budget) opts.budget.charge(behavior.chargeUsd);
        return (async function* stream(): AsyncGenerator<AgentEvent> {
          for (const event of events) yield event;
        })();
      },
      async interrupt(): Promise<void> {},
      async dispose(): Promise<void> {},
    };
  }
}

export function fakeEngines(list: Engine[]): EngineRegistry {
  const map = new Map(list.map((e) => [e.id, e] as const));
  return {
    get engines() {
      return Object.fromEntries(map) as Partial<Record<EngineId, Engine>>;
    },
    get(id: EngineId): Engine {
      const engine = map.get(id);
      if (!engine) throw new Error(`no engine registered for "${id}"`);
      return engine;
    },
    tryGet: (id: EngineId) => map.get(id),
    has: (id: EngineId) => map.has(id),
    register: (engine: Engine) => void map.set(engine.id, engine),
  };
}

// ── event helpers ────────────────────────────────────────────────────────────

export function doneEvent(text: string, stopReason: StopReason = "end_turn"): AgentEvent {
  return { type: "done", stopReason, text };
}

export function usageEvent(costUsd?: number): AgentEvent {
  return {
    type: "usage",
    usage: {
      tokensIn: 120,
      tokensOut: 30,
      tokensCached: 40,
      ...(costUsd !== undefined ? { costUsd } : {}),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Broker deps
// ─────────────────────────────────────────────────────────────────────────────

export const CONFORMANCE_ENV: EnvInfo = {
  cwd: "/repo",
  platform: "linux",
  isGitRepo: true,
  gitBranch: "main",
  date: "2026-08-05",
};

/** Frozen clock: the assembled context must never depend on wall time. */
export const CONFORMANCE_NOW = new Date("2026-08-05T00:00:00.000Z");

export const PARENT_TOOL_NAMES = ["Read", "Grep", "Glob", "Write", "Edit", "Bash", "Delegate"];

export function toolDefs(names: string[]): ToolDefinition[] {
  return names.map((name) => ({
    name,
    description: `${name} tool`,
    inputSchema: { type: "object" },
    readOnly: name === "Read" || name === "Grep" || name === "Glob",
  }));
}

export function conformanceConfig(
  delegation: Partial<BraidConfig["delegation"]> = {},
  defaults: Partial<BraidConfig["defaults"]> = {},
): BraidConfig {
  const base = structuredClone(defaultConfig);
  base.delegation = { ...base.delegation, ...delegation };
  base.defaults = { ...base.defaults, ...defaults };
  return base;
}

export interface BrokerDepsOverrides {
  config?: BraidConfig;
  engines?: Engine[];
  models?: ResolvedModel[];
  agents?: AgentDefinition[];
  parentModel?: ResolvedModel;
  depth?: number;
  tools?: ToolDefinition[];
  permissions?: PermissionEvaluator;
  budget?: SessionBudget;
  childBudgetFraction?: number;
  onUsage?: (record: UsageRecord) => void;
  writeChildHeader?: (opts: WriteSessionHeaderOpts) => void;
}

export function makeBrokerDeps(overrides: BrokerDepsOverrides = {}): BrokerDeps {
  const tools = overrides.tools ?? toolDefs(PARENT_TOOL_NAMES);
  const deps: BrokerDeps = {
    config: overrides.config ?? conformanceConfig(),
    models: fakeRegistry(overrides.models ?? [FABLE, SONNET, KIMI, FLASH]),
    engines: fakeEngines(
      overrides.engines ?? [new ScriptedEngine("anthropic"), new ScriptedEngine("openrouter")],
    ),
    agents: overrides.agents ?? [],
    parent: {
      ref: { sessionId: "parent-session", projectHash: "conformance-project" },
      model: overrides.parentModel ?? FABLE,
      depth: overrides.depth ?? 0,
      tools,
      permissions:
        overrides.permissions ?? grantEvaluator(tools.map((t) => t.name)),
      label: "coordinator",
    },
    context: {
      cwd: "/repo",
      homeDir: "/home/u",
      now: CONFORMANCE_NOW,
      skills: [],
      claudeMd: [],
      env: CONFORMANCE_ENV,
    },
    // Never let a conformance run touch the real ~/.braid/sessions tree.
    writeChildHeader: overrides.writeChildHeader ?? ((): void => {}),
  };
  if (overrides.budget) deps.budget = overrides.budget;
  if (overrides.childBudgetFraction !== undefined) {
    deps.childBudgetFraction = overrides.childBudgetFraction;
  }
  if (overrides.onUsage) deps.onUsage = overrides.onUsage;
  return deps;
}

/** A real evaluator that allows exactly the named tools and nothing else. */
export function grantEvaluator(allowed: string[]): PermissionEvaluator {
  return createEvaluator({ allow: allowed, deny: [], ask: [] });
}

// ─────────────────────────────────────────────────────────────────────────────
// Deterministic pseudo-randomness (property tests)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * mulberry32 — small, fast, and fully determined by its seed, so a property
 * failure is reproducible by re-running with the same seed rather than being a
 * one-off flake nobody can chase down.
 */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return function next(): number {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(rng: () => number, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) throw new Error("pick() from an empty list");
  return item;
}

export function pickSubset<T>(rng: () => number, items: readonly T[]): T[] {
  return items.filter(() => rng() < 0.5);
}
