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
  ApprovalFn,
  DelegateFn,
  PermissionEvaluator,
  ResolvedModel,
  ToolContext,
  ToolHandler,
  ToolResult,
} from "../types.js";
import { delegateTool } from "../delegate/index.js";
import { ApprovalMemory, builtinTools, createToolExecutor, type InjectionScreen } from "../tools/index.js";
import { createInjectionScreener } from "./screen.js";
import { createEngineRegistry, type EngineRegistry, type RunToolFn } from "../engines/index.js";
import { createRegistry, type ModelRegistry } from "../models/registry.js";
import { loadConfig } from "../config/load.js";
import { createMcpRegistry, type McpRegistry } from "../mcp/index.js";
import type { BraidConfig } from "../types.js";

export interface Harness {
  config: BraidConfig;
  models: ModelRegistry;
  engines: EngineRegistry;
  /** Built-in tools plus Delegate plus any MCP-backed tools. */
  tools: ToolHandler[];
  mcp?: McpRegistry;
  /** Per-session tool contexts; also where a session's broker and approver are attached. */
  contexts: ToolContextStore;
  /**
   * The shared tool runtime every engine is built on. Exposed so a resumable
   * engine replacement shares the very same closure — including its taint
   * flags — rather than building a fresh one that would amputate the gate.
   */
  runTool: RunToolFn;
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
export class ToolContextStore {
  private readonly contexts = new Map<string, ToolContext>();
  /** Per-session delegation entry points, attached after the session exists. */
  private readonly delegates = new Map<string, DelegateFn>();
  /** Per-session approval prompts. Only a session with a human at a terminal has one. */
  private readonly approvals = new Map<string, ApprovalFn>();
  /** Per-session memory of approvals the human chose to remember. */
  private readonly approvalMemories = new Map<string, ApprovalMemory>();

  constructor(
    private readonly defaultCwd: string,
    private readonly permissions: PermissionEvaluator,
  ) {}

  /**
   * Attach a broker to a session. Must happen before the first tool call:
   * a broker needs the session's ref, model, depth, and grant, none of which
   * exist when the harness is built.
   */
  attachDelegate(sessionId: string, delegate: DelegateFn): void {
    this.delegates.set(sessionId, delegate);
    const ctx = this.contexts.get(sessionId);
    if (ctx) ctx.delegate = delegate;
  }

  /**
   * Attach an interactive approver to ONE session, by id.
   *
   * Per-session and opt-in is the whole security property. Nothing attaches an
   * approver by default, so a headless run and every delegated child keep
   * `ctx.requestApproval === undefined` and an `ask` verdict stays a deny for
   * them — a sub-agent cannot escalate by asking, because there is nobody
   * listening on its channel. Only the REPL, which owns a real terminal,
   * registers one, and only under its own session id.
   *
   * Safe to call repeatedly: the Anthropic engine can reconcile its session id
   * mid-turn (the CLI reports the id it really used), and the REPL re-attaches
   * under the current id so the approver survives that renaming.
   */
  attachApproval(sessionId: string, requestApproval: ApprovalFn): void {
    this.approvals.set(sessionId, requestApproval);
    const ctx = this.contexts.get(sessionId);
    if (ctx) ctx.requestApproval = requestApproval;
  }

  /**
   * The session's remembered-approval set, created on first use.
   *
   * Lives here rather than in the executor because `createRunTool` builds a
   * fresh executor per call — anything held in that closure would be forgotten
   * between two calls of the same turn.
   */
  approvalMemory(sessionId: string): ApprovalMemory {
    const existing = this.approvalMemories.get(sessionId);
    if (existing) return existing;
    const created = new ApprovalMemory();
    this.approvalMemories.set(sessionId, created);
    return created;
  }

  /**
   * Fetch or create the context for a session, refreshing the per-call fields
   * (abort signal and tool-call id change between calls) while preserving
   * `cwd`, which the Shell tool owns and mutates.
   *
   * `toolCallId` is per-CALL, not per-session, and this one context object is
   * shared by every call in the session — so a handler that needs it must read
   * it synchronously at the top of `run()`, before its first `await`. That is
   * sound because the runtime hands the context straight to `handler.run` with
   * no intervening await (see `createToolExecutor`), so each call observes the
   * id that was just written for it even when read-only tools run
   * concurrently. `Delegate` reads it exactly that way.
   */
  for(inv: {
    sessionRef: { sessionId: string };
    cwd: string;
    permissions: PermissionEvaluator;
    abortSignal: AbortSignal;
    /** Provider-assigned id of the call being executed; threads to `spawnedBy`. */
    toolCallId?: string;
  }): ToolContext {
    const key = inv.sessionRef.sessionId;
    const existing = this.contexts.get(key);
    if (existing) {
      // Refresh only what legitimately changes call to call. `cwd` is
      // deliberately NOT reset — Shell's persistence lives there.
      existing.abortSignal = inv.abortSignal;
      if (inv.toolCallId !== undefined) existing.toolCallId = inv.toolCallId;
      else delete existing.toolCallId;
      return existing;
    }
    const created: ToolContext = {
      cwd: inv.cwd || this.defaultCwd,
      permissions: inv.permissions ?? this.permissions,
      abortSignal: inv.abortSignal,
      sessionRef: inv.sessionRef as ToolContext["sessionRef"],
      delegate: this.delegates.get(key),
      requestApproval: this.approvals.get(key),
    };
    if (inv.toolCallId !== undefined) created.toolCallId = inv.toolCallId;
    this.contexts.set(key, created);
    return created;
  }

  forget(sessionId: string): void {
    this.contexts.delete(sessionId);
    this.approvals.delete(sessionId);
    // A session's own broker dies with it: once it has completed there is no
    // session left to issue a `Delegate` call, so keeping the registration
    // would only let a re-created context under the same id delegate on
    // behalf of a session that no longer exists.
    this.delegates.delete(sessionId);
    // Remembered approvals die with the session that granted them — that is
    // what makes `remember: "session"` mean the session and not the process.
    this.approvalMemories.delete(sessionId);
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
  opts: {
    homeDir?: string;
    taintGating?: boolean;
    /** Injection screening for external tool results; spread into the executor. */
    injectionScreen?: InjectionScreen;
  } = {},
): RunToolFn {
  // Per-process, per-session taint flags. The store already keys everything
  // else by session id; live here (not in the store) because a flag is state
  // the tool runtime must mutate on grant, and the store's contract is
  // context/approver plumbing. `True` only: absence means untainted.
  const tainted = new Map<string, boolean>();
  const isTainted = (sessionId: string): boolean => tainted.get(sessionId) === true;
  const markTainted = (sessionId: string, value?: boolean): void => {
    if (value === false) tainted.delete(sessionId);
    else tainted.set(sessionId, true);
  };

  return async (name, input, invocation): Promise<ToolResult> => {
    const ctx = store.for(invocation);
    const executor = createToolExecutor(
      getHandlers(),
      ctx,
      store.approvalMemory(invocation.sessionRef.sessionId),
      {
        ...opts,
        isTainted,
        markTainted,
      },
    );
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

  // Delegate ships alongside the built-ins. Its handler reads
  // `ctx.delegate`, which stays undefined until a session attaches its broker
  // — so an unattached session gets a clean "delegation unavailable" result
  // rather than a missing tool.
  const tools: ToolHandler[] = [...builtinTools, delegateTool];
  let mcp: McpRegistry | undefined;

  // Whether braid's own MCP layer is meant to run this session. It also decides
  // what the Anthropic engine is allowed to load on its own: the Claude Code CLI
  // reads the very same `~/.claude.json` / `<project>/.mcp.json` braid does, so
  // without this the engine would happily reconnect every server the user just
  // told braid not to use, and `mcp.enabled: false` would mean "off on
  // OpenRouter, on for Claude".
  const mcpEnabled = !opts.withoutMcp && config.mcp.enabled;

  if (mcpEnabled) {
    try {
      mcp = await createMcpRegistry({
        cwd: opts.cwd,
        homeDir: opts.homeDir,
        deferLoadingAbove: config.mcp.deferLoadingAbove,
      });
      // Snapshot how many config-stage warnings existed before the connects
      // below: `toolHandlers()` appends the connect-stage warnings (server
      // failures, tool-description drift from pins) to the SAME live array,
      // so a pre-call spread would silently drop them from the harness report.
      const mcpWarningsAtSnapshot = mcp.warnings.length;
      warnings.push(...mcp.warnings);
      tools.push(...(await mcp.toolHandlers()));
      if (mcp.warnings.length > mcpWarningsAtSnapshot) {
        warnings.push(...mcp.warnings.slice(mcpWarningsAtSnapshot));
      }
    } catch (e) {
      // MCP is additive: a broken server must never prevent the harness from
      // running with its built-in tools.
      warnings.push(`mcp: disabled after error — ${(e as Error).message}`);
    }
  }

  const store = new ToolContextStore(opts.cwd, opts.permissions);
  // `?? true`: taintGating is new, so an ancient/no config must not silently
  // disable the default-on gate; `false` in config is the explicit opt-out.
  const runTool = createRunTool(() => tools, store, {
    homeDir: opts.homeDir,
    taintGating: config.taintGating ?? true,
    injectionScreen: buildInjectionScreen(config, models, warnings),
  });

  const engines = createEngineRegistry({
    runTool,
    openrouter: {
      apiKeyEnv: config.openrouter.apiKeyEnv,
      // Compaction tuning flows straight through to the engine's ContextOptions;
      // unset fields fall back to the engine's own defaults (load.ts validation
      // ensures what lands here is in the sane ranges).
      context: config.context,
    },
    // The Anthropic engine drives the locally installed `claude` CLI through
    // the Agent SDK. Braid passes no credentials here and never sets the
    // subprocess environment — the CLI inherits the ambient one and uses
    // whatever auth it already has. That is the entire subscription story.
    //
    // MCP needs nothing else here: the engine reads `SessionOpts.tools`, and
    // every `mcp__<server>__<tool>` handler the registry produced above is in
    // it. The engine republishes each one on an in-process MCP server named
    // `<server>`, so the CLI re-derives the identical `mcp__<server>__<tool>`
    // the OpenRouter engine advertises, served over the single connection
    // braid already owns (SPEC §6.13).
    // `alwaysLoadLimit` mirrors the OpenRouter side's `deferLoadingAbove`, so a
    // large MCP roster is not pinned into every prompt on one engine and
    // deferred on the other.
    anthropicDeps: mcpEnabled
      ? {
          alwaysLoadLimit: config.mcp.deferLoadingAbove,
          approvalMemory: (sessionId: string) => store.approvalMemory(sessionId),
        }
      : {
          strictMcpConfig: true,
          alwaysLoadLimit: config.mcp.deferLoadingAbove,
          approvalMemory: (sessionId: string) => store.approvalMemory(sessionId),
        },
  });

  return {
    config,
    models,
    engines,
    tools,
    mcp,
    contexts: store,
    runTool,
    warnings,
    async dispose() {
      await mcp?.dispose();
    },
  };
}

/**
 * Build the injection screener threaded through `createRunTool` into the tool
 * executor, or undefined when screening is off or unusable.
 *
 * Two silent opt-outs, both by design: `config.injectionScreen === "off"`
 * (explicit), and a missing OpenRouter key at build time (no key, no screen —
 * this is a heuristic paid for in tokens). Screening is detection-only, so a
 * disabled/unwired screen costs the session nothing and blocks nothing.
 */
function buildInjectionScreen(
  config: BraidConfig,
  models: ModelRegistry,
  warnings: string[],
): InjectionScreen | undefined {
  if (config.injectionScreen === "off") return undefined;
  const apiKey = process.env[config.openrouter.apiKeyEnv];
  if (!apiKey || apiKey.length === 0) return undefined;
  const model = screenModel(models, config);
  if (!model) {
    warnings.push("injection screen: no openrouter model available; screening disabled");
    return undefined;
  }
  const screen = createInjectionScreener({ apiKey, model: model.id });
  return { enabled: true, screen };
}

/**
 * The cheapest model to classify with: the registry's `flash` alias when the
 * user still has it (it is the default worker — cheapest, no cyber-refusal
 * layer), else the first openrouter-engine model that resolves, else none.
 * Resolution can throw for an alias whose catalog lookup failed hard, so each
 * candidate is guarded and the first success wins.
 */
function screenModel(models: ModelRegistry, config: BraidConfig): ResolvedModel | undefined {
  if (config.models["flash"]) {
    try {
      return models.resolve("flash");
    } catch {
      // deliberate fall-through to the openrouter scan below
    }
  }
  for (const alias of Object.keys(config.models)) {
    if (config.models[alias]?.engine !== "openrouter") continue;
    try {
      return models.resolve(alias);
    } catch {
      // keep scanning
    }
  }
  return undefined;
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
