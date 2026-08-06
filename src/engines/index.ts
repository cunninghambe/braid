/**
 * Engine registry — the seam between the runtime and the two providers.
 *
 * Everything above this layer is engine-agnostic: it resolves a model, looks up
 * `model.engine` here, and calls `startSession`. Engines never import sibling
 * subsystems; anything they need from the outside (today: tool execution)
 * arrives through `EngineDependencies`, which the composition root supplies.
 */

import type { Engine, EngineId } from "../types.js";
import { createAnthropicEngine } from "./anthropic.js";
import type { AnthropicEngineDeps } from "./anthropic.js";
import { createOpenRouterEngine } from "./openrouter.js";
import type { OpenRouterEngineDeps, RunToolFn, ToolInvocation } from "./openrouter.js";

export { createAnthropicEngine } from "./anthropic.js";
export type { AnthropicEngineDeps, SdkQueryFn } from "./anthropic.js";
export { createOpenRouterEngine } from "./openrouter.js";
export type { FetchLike, OpenRouterEngineDeps, RunToolFn, ToolInvocation } from "./openrouter.js";

/**
 * Everything the engines need from the rest of the harness.
 *
 * `runTool` is injected rather than imported so `engines/` has no dependency on
 * `tools/`. The composition root closes over the real tool registry, applies
 * the permission verdict for "ask", and returns a `ToolResult`.
 */
export interface EngineDependencies {
  /** Shared tool runtime entry point (see `RunToolFn`). */
  runTool: RunToolFn;

  /** OpenRouter-specific wiring, from `config.openrouter`. */
  openrouter: Omit<OpenRouterEngineDeps, "runTool">;

  /**
   * The Anthropic engine, supplied by its owning module. Optional so the
   * OpenRouter path is usable on its own (and in tests) before it lands.
   */
  anthropic?: Engine;

  /**
   * Wiring for the Anthropic engine, when the caller wants the registry to
   * build it rather than passing a pre-built instance. Ignored when
   * `anthropic` is set. `{}` is meaningful: it selects every default,
   * including the real Claude Agent SDK — and, since `runTool` is supplied
   * from `deps.runTool` below, the in-process MCP servers that carry
   * `Delegate`, any other tool the Claude Code CLI does not provide natively
   * (SPEC §6.2), and braid's MCP-registry tools republished under their own
   * `mcp__<server>__<tool>` names (SPEC §6.13).
   */
  anthropicDeps?: AnthropicEngineDeps;
}

export interface EngineRegistry {
  /** Engines currently registered, keyed by id. */
  readonly engines: Readonly<Partial<Record<EngineId, Engine>>>;
  /** Look up an engine; throws when the id is not registered. */
  get(id: EngineId): Engine;
  /** Look up an engine without throwing. */
  tryGet(id: EngineId): Engine | undefined;
  has(id: EngineId): boolean;
  /** Register or replace an engine (e.g. the Anthropic engine at startup). */
  register(engine: Engine): void;
}

class Registry implements EngineRegistry {
  private readonly map = new Map<EngineId, Engine>();

  constructor(engines: Engine[]) {
    for (const engine of engines) this.map.set(engine.id, engine);
  }

  get engines(): Readonly<Partial<Record<EngineId, Engine>>> {
    const out: Partial<Record<EngineId, Engine>> = {};
    for (const [id, engine] of this.map) out[id] = engine;
    return out;
  }

  get(id: EngineId): Engine {
    const engine = this.map.get(id);
    if (!engine) {
      const known = [...this.map.keys()].join(", ") || "(none)";
      throw new Error(`no engine registered for "${id}" (registered: ${known})`);
    }
    return engine;
  }

  tryGet(id: EngineId): Engine | undefined {
    return this.map.get(id);
  }

  has(id: EngineId): boolean {
    return this.map.has(id);
  }

  register(engine: Engine): void {
    this.map.set(engine.id, engine);
  }
}

/**
 * Build the registry. Construction is cheap and side-effect free — no network,
 * no credential checks. A missing API key surfaces as an `auth` event on the
 * first `send()`, never as a startup crash.
 */
export function createEngineRegistry(deps: EngineDependencies): EngineRegistry {
  const engines: Engine[] = [
    createOpenRouterEngine({ ...deps.openrouter, runTool: deps.runTool }),
  ];
  if (deps.anthropic) engines.push(deps.anthropic);
  else if (deps.anthropicDeps) {
    // `runTool` first so an explicit `anthropicDeps.runTool` still wins. Both
    // engines get the same runtime: that is what makes a tool braid supplies
    // (Delegate above all) behave identically whichever engine is driving.
    engines.push(
      createAnthropicEngine({ runTool: deps.runTool, ...deps.anthropicDeps }),
    );
  }
  return new Registry(engines);
}
