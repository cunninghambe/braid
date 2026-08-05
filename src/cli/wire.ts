/**
 * Composition root.
 *
 * The only module that is allowed to know about every subsystem at once.
 * Subsystems stay mutually independent (engines never import tools, tools never
 * import engines); this file closes the loop between them.
 *
 * The interesting part is `createRunTool`. The engine holds the session's cwd,
 * permissions, and abort signal; the tool runtime needs all three to build a
 * `ToolContext`. Rather than passing a fresh context per call, we keep ONE
 * mutable context per session — because `Shell` implements working-directory
 * persistence by mutating `ctx.cwd` after each command. Rebuilding the context
 * per invocation would silently discard every `cd`.
 */

import type {
  PermissionEvaluator,
  ResolvedModel,
  ToolContext,
  ToolHandler,
  ToolResult,
} from "../types.js";
import { builtinTools, createToolExecutor } from "../tools/index.js";
import { createEngineRegistry, type EngineRegistry, type RunToolFn } from "../engines/index.js";
import { createRegistry, type ModelRegistry } from "../models/registry.js";
import { loadConfig } from "../config/load.js";
import { createMcpRegistry, type McpRegistry } from "../mcp/index.js";
import type { BraidConfig } from "../types.js";

export interface Harness {
  config: BraidConfig;
  models: ModelRegistry;
  engines: EngineRegistry;
  /** Built-in tools plus any MCP-backed tools discovered at startup. */
  tools: ToolHandler[];
  mcp?: McpRegistry;
  /** Everything non-fatal that happened while assembling the harness. */
  warnings: string[];
  dispose(): Promise<void>;
}

export interface BuildHarnessOptions {
  cwd: string;
  homeDir: string;
  permissions: PermissionEvaluator;
  /** Skip MCP discovery entirely (faster startup for commands that never call tools). */
  withoutMcp?: boolean;
}

/**
 * Per-session tool context store.
 *
 * Keyed by session id so sibling sub-agents get independent working
 * directories: a `cd` inside one delegated child must not move another.
 */
class ToolContextStore {
  private readonly contexts = new Map<string, ToolContext>();

  constructor(
    private readonly defaultCwd: string,
    private readonly permissions: PermissionEvaluator,
  ) {}

  /**
   * Fetch or create the context for a session, refreshing the per-call fields
   * (abort signal changes between turns) while preserving `cwd`, which the
   * Shell tool owns and mutates.
   */
  for(inv: {
    sessionRef: { sessionId: string };
    cwd: string;
    permissions: PermissionEvaluator;
    abortSignal: AbortSignal;
  }): ToolContext {
    const key = inv.sessionRef.sessionId;
    const existing = this.contexts.get(key);
    if (existing) {
      // Refresh only what legitimately changes turn to turn. `cwd` is
      // deliberately NOT reset — Shell's persistence lives there.
      existing.abortSignal = inv.abortSignal;
      return existing;
    }
    const created: ToolContext = {
      cwd: inv.cwd || this.defaultCwd,
      permissions: inv.permissions ?? this.permissions,
      abortSignal: inv.abortSignal,
      sessionRef: inv.sessionRef as ToolContext["sessionRef"],
    };
    this.contexts.set(key, created);
    return created;
  }

  forget(sessionId: string): void {
    this.contexts.delete(sessionId);
  }
}

/**
 * Bridge the engine's `runTool` contract to the shared tool runtime.
 *
 * Tool lookup is late-bound (`getHandlers`) so MCP tools that arrive after a
 * server connects are callable without rebuilding the engine.
 */
export function createRunTool(
  getHandlers: () => ToolHandler[],
  store: ToolContextStore,
): RunToolFn {
  return async (name, input, invocation): Promise<ToolResult> => {
    const ctx = store.for(invocation);
    const executor = createToolExecutor(getHandlers(), ctx);
    return executor(name, input);
  };
}

/**
 * Assemble the harness: config -> models -> tools (+ MCP) -> engines.
 *
 * Nothing here performs a network call that can block startup. The model
 * registry reads a cached catalog (refreshing only when stale), and MCP
 * servers connect lazily — one of them is an ssh tunnel to a remote box, and
 * `braid --version` must never hang on a sleeping machine.
 */
export async function buildHarness(opts: BuildHarnessOptions): Promise<Harness> {
  const warnings: string[] = [];

  const { config, warnings: configWarnings } = await loadConfig(opts.cwd);
  warnings.push(...configWarnings);

  const models = await createRegistry(config);
  warnings.push(...models.warnings);

  const tools: ToolHandler[] = [...builtinTools];
  let mcp: McpRegistry | undefined;

  if (!opts.withoutMcp && config.mcp.enabled) {
    try {
      mcp = await createMcpRegistry({
        cwd: opts.cwd,
        homeDir: opts.homeDir,
        deferLoadingAbove: config.mcp.deferLoadingAbove,
      });
      warnings.push(...mcp.warnings);
      tools.push(...(await mcp.toolHandlers()));
    } catch (e) {
      // MCP is additive: a broken server must never prevent the harness from
      // running with its built-in tools.
      warnings.push(`mcp: disabled after error — ${(e as Error).message}`);
    }
  }

  const store = new ToolContextStore(opts.cwd, opts.permissions);
  const runTool = createRunTool(() => tools, store);

  const engines = createEngineRegistry({
    runTool,
    openrouter: { apiKeyEnv: config.openrouter.apiKeyEnv },
  });

  return {
    config,
    models,
    engines,
    tools,
    mcp,
    warnings,
    async dispose() {
      await mcp?.dispose();
    },
  };
}

/**
 * Pick the coordinator model for a session.
 *
 * Security work routes to a different coordinator because every Anthropic
 * model declines it (see SPEC 6.7) — this is a capability boundary, not a
 * policy one, and choosing wrong costs a wasted round-trip and a refusal.
 */
export function selectCoordinator(
  config: BraidConfig,
  models: ModelRegistry,
  opts: { explicit?: string; security?: boolean },
): ResolvedModel {
  if (opts.explicit) return models.resolve(opts.explicit);
  if (opts.security) {
    const alias = config.defaults.securityCoordinator ?? config.defaults.coordinator;
    return models.resolve(alias);
  }
  return models.resolve(config.defaults.coordinator);
}
