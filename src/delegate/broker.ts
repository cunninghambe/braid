/**
 * Delegation broker (SPEC.md §6.7, with the budget rules from §6.9).
 *
 * The broker is the one place that turns a coordinator's `Delegate` call into a
 * real child session on the right engine, and turns whatever happens to that
 * child back into a value the parent model can read. Two properties are
 * load-bearing:
 *
 *  1. **It never throws into the parent's loop.** Every failure — a bad
 *     selector, a depth-cap hit, a pool violation, a refusal, an exhausted
 *     budget, an engine that blows up mid-stream — comes back as a
 *     `DelegateResult` with `ok: false` and a populated `error`. A coordinator
 *     that misjudged something learns it in-band, on the first attempt, and
 *     can re-plan.
 *  2. **A child can never do more than its parent.** Tool grants intersect
 *     (`PermissionEvaluator.intersect`), never widen: a tool the parent lacks
 *     is silently dropped from the child's grant rather than granted.
 *
 * Dependency direction: this module imports *types* from its siblings and
 * receives their *behavior* injected (`ModelRegistry`, `EngineRegistry`,
 * `SessionBudget`). The exceptions are two stateless functions imported
 * directly so the broker is usable without ceremony, each overridable through
 * `deps` for tests: `assembleContext` (via `deps.assembleSystem`) and
 * `writeSessionHeader` (via `deps.writeChildHeader`).
 */

import { assembleContext, type AssembleInput } from "../context/assemble.js";
import type { EnvInfo } from "../context/knowledge.js";
// Type-only, erased at compile time: the broker never loads the SDK bundle. It
// just wants the shape of the `agents` option so a native sub-agent definition
// carries exactly the broker's narrowing (SPEC §6.7 optimization).
import type { AgentDefinition as SdkAgentDefinition } from "@anthropic-ai/claude-agent-sdk";
import type { EngineRegistry } from "../engines/index.js";
import type { ModelRegistry } from "../models/registry.js";
import { writeSessionHeader, type WriteSessionHeaderOpts } from "../session/store.js";
import type { SessionBudget } from "../usage/budget.js";
import type {
  AgentDefinition,
  AgentEvent,
  BraidConfig,
  DelegateFn,
  DelegateRequest,
  DelegateResult,
  Engine,
  EngineId,
  HarnessError,
  JsonSchema,
  PermissionEvaluator,
  ResolvedModel,
  SessionRef,
  SkillMeta,
  StopReason,
  ToolDefinition,
  TurnUsage,
  UsageRecord,
} from "../types.js";

/**
 * A `DelegateRequest` plus the harness-side metadata the broker needs but the
 * model never supplies.
 *
 * `DelegateRequest` is the frozen model-facing contract, and `spawnedBy` is not
 * part of it: the tool-call id is assigned by the provider, read off the
 * `ToolContext` by the `Delegate` tool, and attached here. A `DelegateFn` still
 * takes a plain `DelegateRequest` — this is a structural superset, so callers
 * that have the id can pass it and callers that don't are unaffected.
 */
export interface BrokeredDelegateRequest extends DelegateRequest {
  /**
   * Tool-call id in the parent that is spawning this child. Set by the
   * `Delegate` tool from `ToolContext.toolCallId`, never by the model — the
   * tool's input schema is `additionalProperties: false` and its parser copies
   * only known keys, so a model cannot forge an edge in the delegation tree.
   */
  spawnedBy?: string;
}

/** One model's share of a delegation's spend (see `DelegateResult.perModelUsage`). */
export type ModelUsageEntry = NonNullable<DelegateResult["perModelUsage"]>[number];

/**
 * Registers a native SDK sub-agent definition with a session (SPEC §6.7
 * "Optimization (not yet built)").
 *
 * The SDK's `Options.agents` is a `Record<name, AgentDefinition>` the parent
 * Anthropic session passes to the CLI, whose in-process `Task` tool can then
 * run the named agent without a brand-new child session — the "native"
 * short-circuit that replaces the broker round-trip for Claude→Claude work.
 * The definition must carry EXACTLY the broker's intersected tool grant, the
 * broker-assembled system prompt, and the resolved model id, so a child that
 * never passes through the broker still cannot be handed more than its parent.
 */
export type NativeAgentHook = (sessionId: string, name: string, def: SdkAgentDefinition) => void;

/**
 * Decide whether a delegation may take the native in-process route instead of
 * the broker's full child-session round-trip.
 *
 * Correctness invariants outrank the optimization: every case the SDK's
 * `agents` mechanism cannot express (or that the broker owns and the SDK knows
 * nothing about) forces the broker path, stated one reason per clause. The one
 * asymmetry worth noting: for a genuine Claude→Claude child the broker never
 * carves a budget slice anyway (subscription work is flat-rate, §6.9), so the
 * `sliceActive` guard is belt-and-braces against future changes, not a live
 * gate on today's semantics.
 */
export interface NativeEligibilityInput {
  /** Engine the delegating session runs on. */
  parentEngine: EngineId;
  /** Engine the requested child would run on. */
  childEngine: EngineId;
  background?: boolean;
  expect?: boolean;
  sliceActive?: boolean;
}

export function shouldTakeNativePath(input: NativeEligibilityInput): boolean {
  // Cross-engine (either direction): the in-process agents mechanism only
  // exists within one Anthropic CLI, so everything else stays on the broker.
  if (input.parentEngine !== "anthropic" || input.childEngine !== "anthropic") return false;
  // Background: the broker owns the task-id / redeem surface that background
  // children hang off; the SDK's `background` flag has no redeemer here.
  if (input.background === true) return false;
  // `expect`: the one-corrective-retry schema loop lives in the broker and has
  // no SDK-side counterpart on an in-process agent.
  if (input.expect === true) return false;
  // Budget slicing is broker-owned; the SDK cannot account a sliced child.
  if (input.sliceActive === true) return false;
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** The tool a leaf worker must not be handed (see `childToolNames`). */
export const DELEGATE_TOOL_NAME = "Delegate";

/**
 * Fraction of the parent's *remaining* headroom carved for one child.
 * 0.1 reproduces SPEC Appendix A1 exactly: a $5 session budget yields the
 * "$0.50 budget slice" the walkthrough describes, which also sits below the
 * default `delegation.confirmAboveUsd` of $1 so ad-hoc children work out of
 * the box.
 */
const DEFAULT_CHILD_BUDGET_FRACTION = 0.1;

/** Ad-hoc child with no coordinator-authored `system`. */
const GENERAL_PURPOSE_WORKER_PROMPT = [
  "You are a general-purpose Braid worker running as a delegated sub-agent.",
  "",
  "Your coordinator has handed you one self-contained task. Do exactly that task:",
  "do not redesign beyond the brief, do not expand scope, and do not leave TODOs or",
  "stubs behind. Use the tools you have been granted; if a tool you need was not",
  "granted, say so plainly in your final message instead of working around it.",
  "",
  "Your final message is the entire result your coordinator will see — it cannot",
  "watch you work. State what you did, name every file you touched by path, and",
  "report anything you could not finish and why.",
].join("\n");

// ─────────────────────────────────────────────────────────────────────────────
// Dependencies
// ─────────────────────────────────────────────────────────────────────────────

/** Identity and grant of the session doing the delegating. */
export interface ParentSession {
  ref: SessionRef;
  model: ResolvedModel;
  /** 0 for a coordinator. A child spawned from here runs at `depth + 1`. */
  depth: number;
  /** The parent's own tool grant — the hard ceiling for every descendant. */
  tools: ToolDefinition[];
  permissions: PermissionEvaluator;
  label?: string;
}

/** The parts of the child's system context that don't vary per child. */
export interface BrokerContextInput {
  cwd: string;
  homeDir: string;
  /** Captured once per session: the assembled context must be byte-stable. */
  now: Date;
  skills: SkillMeta[];
  claudeMd: string[];
  memoryIndex?: string;
  env: EnvInfo;
}

export interface BrokerDeps {
  config: BraidConfig;
  models: ModelRegistry;
  engines: EngineRegistry;
  /** Named agents visible from this session (see `discoverAgents`). */
  agents: AgentDefinition[];
  parent: ParentSession;
  context: BrokerContextInput;
  /**
   * Metered budget for this session subtree. Children are sliced from it and
   * their charges propagate back up. Absent means unmetered (a subscription
   * coordinator with no OpenRouter budget wired) — children then run uncapped,
   * which is exactly what a flat-rate session already does.
   */
  budget?: SessionBudget;
  /** Override `DEFAULT_CHILD_BUDGET_FRACTION`. Must be in (0, 1]. */
  childBudgetFraction?: number;
  /** Cancels in-flight children (the parent was interrupted). */
  abortSignal?: AbortSignal;
  /** Ledger sink. Never awaited on the delegation path; failures are ignored. */
  onUsage?: (record: UsageRecord) => void | Promise<void>;
  /**
   * Register a broker for a freshly-spawned child, so the child can delegate
   * too.
   *
   * Injected because the broker does not own the tool-context registry — the
   * composition root does, exactly as with `runTool`. Omit it and delegation
   * is one level deep no matter what `delegation.maxDepth` says.
   */
  attachDelegate?: (sessionId: string, delegate: DelegateFn) => void;
  /**
   * Destination for native in-process sub-agent definitions (SPEC §6.7
   * "Optimization (not yet built)").
   *
   * A Claude→Claude foreground delegation with no budget slice (and no
   * `expect`) takes the native route: the broker registers an SDK agent whose
   * tools are EXACTLY the broker's intersection, whose prompt is the
   * broker-assembled system, and whose model is the resolved id, so the SDK
   * can run the child in-process via its own `Task` tool instead of a fresh
   * child session. The hook must forward to the PARENT Anthropic session —
   * say, `session.registerNativeAgent` — keyed by that session's id.
   *
   * ABSENT MEANS BROKER-ONLY, and that is the deliberate default. Making the
   * native route unconditional would silently drop refusal/expect/background
   * handling (an in-process agent never runs through the broker, so a refusal
   * would never surface to the re-route guidance, §6.7), which is why the
   * route is opted into by the composition root exactly like `attachDelegate`:
   * the mechanism lives here, the wiring lives with whoever owns the sessions.
   */
  nativeAgents?: NativeAgentHook;
  /**
   * Retire a completed child's context from the tool-context registry, keyed
   * by that child's session id.
   *
   * Called once a child's session has settled. Foreground and background
   * completions both converge on `spawn`, so this single hook turns the
   * store's `forget` into a live cleanup path instead of the dead code it
   * would otherwise be: without it one approval-memory entry (plus the
   * child's broker registration and cached cwd) accrues per delegated child
   * for the process lifetime. Keyed like `attachDelegate` — the entity that
   * owns the registry is the entity that must be asked to prune it. Omit it
   * and completed children linger, which is exactly today's behavior.
   */
  forgetDelegate?: (sessionId: string) => void;
  /** Injectable for deterministic background task ids in tests. */
  newTaskId?: () => string;
  /** Injectable context assembler; defaults to `assembleContext`. */
  assembleSystem?: (input: AssembleInput) => string;
  /**
   * Writes the child session's transcript header. Defaults to
   * `session/store.ts`'s `writeSessionHeader`, which is what makes a delegation
   * tree reconstructable from transcripts alone: the header is the only record
   * carrying `parentSessionId` and `spawnedBy`. Overridable so tests (and any
   * caller that owns its own transcript layout) don't touch the real
   * `~/.braid/sessions` tree.
   */
  writeChildHeader?: (opts: WriteSessionHeaderOpts) => void | Promise<void>;
}

  /** A background child, as seen by the harness (not by the model). */
export interface BackgroundTaskInfo {
  id: string;
  label: string;
  /** Alias of the model the child runs on. */
  model: string;
  status: "running" | "done";
}

/**
 * A `DelegateFn` carrying the broker's background-redeem surface.
 *
 * Call sites pass `broker.delegate` typed as a plain `DelegateFn` — that is the
 * `ToolContext.delegate` contract, and the composition root must not be edited
 * to pass anything wider. So the redeem endpoint rides on the function object
 * itself: assigning properties keeps the call signature intact, and
 * `asBrokerDelegate` recovers them on the far side of `attachDelegate`.
 */
export interface BrokerDelegate extends DelegateFn {
  awaitTask(id: string): Promise<DelegateResult>;
  pendingTasks(): BackgroundTaskInfo[];
}

/**
 * Narrow a `DelegateFn` to a `BrokerDelegate` when it carries the background
 * surface, `undefined` when it doesn't (or is absent entirely). The latter is
 * how the `Delegate` tool tells the legacy attach path — which only ever had
 * the spawn endpoint — from a real broker's delegate.
 */
export function asBrokerDelegate(fn: DelegateFn | undefined): BrokerDelegate | undefined {
  if (!fn) return undefined;
  const candidate = fn as unknown as Partial<BrokerDelegate>;
  return typeof candidate.awaitTask === "function" && typeof candidate.pendingTasks === "function"
    ? (candidate as BrokerDelegate)
    : undefined;
}

export interface DelegateBroker {
  /** Hand this to `ToolContext.delegate`; the redeem surface rides on it. */
  readonly delegate: BrokerDelegate;
  /** Background children that have not settled yet. */
  pendingTasks(): BackgroundTaskInfo[];
  /**
   * Retrieve a background child's result, waiting if it is still running.
   * Never rejects: an unknown id resolves to an `ok: false` result.
   */
  awaitTask(id: string): Promise<DelegateResult>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Broker
// ─────────────────────────────────────────────────────────────────────────────

interface TaskEntry {
  info: BackgroundTaskInfo;
  promise: Promise<DelegateResult>;
}

/** A validated request, resolved down to something spawnable. */
interface SpawnPlan {
  model: ResolvedModel;
  /** Set when this child came from the agent registry. */
  agentName?: string;
  /** Body of the child's agent-definition slot. */
  systemBody: string;
  /** Already intersected with the parent's grant. */
  toolNames: string[];
  label: string;
  /** Ad-hoc children are the ones `confirmAboveUsd` gates. */
  adHoc: boolean;
  prompt: string;
  expect?: { type: "json_schema"; schema: JsonSchema };
  /** Parent tool-call id, stamped onto every child this plan produces. */
  spawnedBy?: string;
}

/** Either something spawnable, or the refusal that takes its place. */
type Planned = { kind: "spawn"; plan: SpawnPlan } | { kind: "reject"; result: DelegateResult };

/** State carried across a metered fallback's second attempt. */
interface SpawnOpts {
  allowFallback: boolean;
  /** True for a `background: true` child; keeps it off the native route (§6.7). */
  background?: boolean;
  carriedUsage?: TurnUsage;
  carriedNote?: string;
  /** Spend of the models that already ran, kept unmerged for attribution. */
  carriedPerModel?: ModelUsageEntry[];
}

export function createBroker(deps: BrokerDeps): DelegateBroker {
  const { config, parent } = deps;
  const maxDepth = config.delegation.maxDepth;
  const childDepth = parent.depth + 1;
  const assemble = deps.assembleSystem ?? assembleContext;
  const semaphore = new Semaphore(Math.max(1, config.delegation.maxConcurrent));
  const tasks = new Map<string, TaskEntry>();
  const fraction = normalizeFraction(deps.childBudgetFraction);
  const writeHeader = deps.writeChildHeader ?? writeSessionHeader;

  // The native-route destination. Deliberately opt-in: absent the `nativeAgents`
  // hook the broker path is the only path (see the dep's why-comment) — nothing
  // is auto-detected, so a session that never opted in cannot silently start
  // skipping the refusal/expect/background machinery.
  const nativeHook = deps.nativeAgents;
  const nativeEligible = parent.model.engine === "anthropic" && nativeHook !== undefined;

  let taskSeq = 0;
  const nextTaskId = deps.newTaskId ?? ((): string => `task-${++taskSeq}`);

  // Each native registration gets its own monotonic suffix so two requests can
  // never collide on one agent name and thereby WIDEN an earlier grant — a
  // narrower first request followed by a wider second one must stay two
  // separate, individually-narrowed agents (the narrowing invariant).
  let nativeSeq = 0;
  const nextNativeName = (base: string): string => {
    const safe = base.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 40) || "braid-agent";
    nativeSeq += 1;
    return `${safe}-${nativeSeq}`;
  };

  // ── resolution ────────────────────────────────────────────────────────────

  /**
   * Turn a request into a plan, or into the refusal that replaces it.
   *
   * Everything here is cheap and synchronous, and runs *before* the
   * concurrency semaphore: a request that can never run must not wait behind
   * one that can.
   */
  function plan(req: BrokeredDelegateRequest): Planned {
    const prompt = typeof req.prompt === "string" ? req.prompt : "";
    if (prompt.trim().length === 0) {
      return rejected(
        req.agent ?? req.model ?? "(unresolved)",
        toolFailure(
          "Delegate requires a non-empty `prompt`: the child cannot see this " +
            "conversation, so the prompt must be a self-contained brief.",
        ),
      );
    }

    // Depth cap. Checked before anything else so a leaf's stray delegation is
    // cheap, and so the message explains the cap rather than a downstream
    // symptom of it.
    if (parent.depth >= maxDepth) {
      return rejected(
        req.agent ?? req.model ?? "(not spawned)",
        declined(
          `delegation depth cap reached: this session is at depth ${parent.depth} ` +
            `and delegation.maxDepth is ${maxDepth}, so no child was spawned. ` +
            `Do this work yourself, or report back to your coordinator so it can ` +
            `re-plan at a shallower depth.`,
        ),
      );
    }

    let agent: AgentDefinition | undefined;
    if (req.agent !== undefined && req.agent !== "") {
      agent = deps.agents.find((a) => a.name === req.agent);
      if (!agent) {
        const known = deps.agents.map((a) => a.name).sort().join(", ") || "(none discovered)";
        return rejected(
          req.agent,
          toolFailure(`unknown agent "${req.agent}". Available agents: ${known}.`),
        );
      }
    }

    // Which selector to resolve.
    //
    //   named agent : its own `model:` field; absent or "inherit" -> the parent's.
    //   ad-hoc      : the requested `model`; "inherit" -> the parent's;
    //                 absent -> defaults.subagent.
    //
    // An inherited model is never pool-checked: the parent is already running on
    // it, so refusing its child on pool grounds would be incoherent. Neither is
    // `defaults.subagent` — that is the harness's own choice, not the model's.
    const selector = agent ? agent.model : req.model;
    let model: ResolvedModel;
    if (selector === "inherit" || selector === "" || (agent && selector === undefined)) {
      model = parent.model;
    } else if (selector === undefined) {
      const resolved = tryResolve(config.defaults.subagent);
      if ("error" in resolved) return rejected(config.defaults.subagent, resolved.error);
      model = resolved.model;
    } else {
      const poolError = checkPool(selector);
      if (poolError) return rejected(selector, poolError);
      const resolved = tryResolve(selector);
      if ("error" in resolved) return rejected(selector, resolved.error);
      model = resolved.model;
    }

    // Tool grant: requested ∩ parent. A named agent's `tools:` is its request;
    // an ad-hoc child's `tools` is the coordinator's. Either way the parent's
    // grant is the ceiling, and anything outside it is dropped without comment
    // (a child must never learn about a capability it cannot have).
    const requested = agent ? (agent.tools ?? req.tools) : req.tools;
    const toolNames = childToolNames(requested);

    const systemBody = agent
      ? agent.systemPrompt
      : typeof req.system === "string" && req.system.trim().length > 0
        ? req.system
        : GENERAL_PURPOSE_WORKER_PROMPT;

    const label = req.label ?? agent?.name ?? model.alias;

    const built: SpawnPlan = {
      model,
      systemBody,
      toolNames,
      label,
      adHoc: agent === undefined,
      prompt,
    };
    if (agent) built.agentName = agent.name;
    if (req.expect) built.expect = req.expect;
    if (typeof req.spawnedBy === "string" && req.spawnedBy.length > 0) built.spawnedBy = req.spawnedBy;
    return { kind: "spawn", plan: built };
  }

  function rejected(modelLabel: string, error: HarnessError): Planned {
    return { kind: "reject", result: refuse(modelLabel, error) };
  }

  function tryResolve(selector: string): { model: ResolvedModel } | { error: HarnessError } {
    try {
      return { model: deps.models.resolve(selector) };
    } catch (err) {
      return {
        error: {
          code: "model_unavailable",
          message: `cannot resolve model "${selector}": ${describe(err)}`,
          retryable: false,
          cause: err,
        },
      };
    }
  }

  /** `delegation.pool` gates aliases. Explicit refs are gated by the registry's
   *  own `allowUnregistered` check instead — they are by definition not aliases. */
  function checkPool(selector: string): HarnessError | undefined {
    const pool = config.delegation.pool;
    if (!Array.isArray(pool) || pool.length === 0) return undefined; // unrestricted
    if (selector.includes(":")) {
      if (config.delegation.allowUnregistered) return undefined;
      return declined(
        `unregistered model ref "${selector}" is not selectable ` +
          `(delegation.allowUnregistered is false). Selectable models: ${pool.join(", ")}.`,
      );
    }
    if (pool.includes(selector)) return undefined;
    return declined(
      `model "${selector}" is not in the delegation pool. ` +
        `Selectable models this session: ${pool.join(", ")}.`,
    );
  }

  /**
   * requested ∩ parent grant. `undefined` inherits the parent's grant whole.
   * A child at or past `maxDepth` also loses `Delegate` itself — it has no
   * model catalog to route with (§6.7 depth rule) and the broker would refuse
   * the call anyway, so handing it the tool only invites a wasted round trip.
   */
  function childToolNames(requested: string[] | undefined): string[] {
    const parentNames = parent.tools.map((t) => t.name);
    const wanted = requested === undefined ? parentNames : requested;
    const wantedSet = new Set(wanted);
    const names = parentNames.filter((n) => wantedSet.has(n));
    if (childDepth >= maxDepth) return names.filter((n) => n !== DELEGATE_TOOL_NAME);
    return names;
  }

  // ── execution ─────────────────────────────────────────────────────────────

  async function spawn(
    p: SpawnPlan,
    opts: SpawnOpts,
  ): Promise<DelegateResult> {
    // Spend attributed to models that ran on earlier attempts (a metered
    // fallback). Nothing below adds to it until a model has actually run.
    const carriedPerModel = opts.carriedPerModel ?? [];

    // Budget slice. Only metered children draw from it; a subscription child is
    // flat-rate, so slicing one would invent a cost that does not exist and
    // would trip `confirmAboveUsd` for free work.
    const metered = p.model.engine !== "anthropic";
    const slice = metered && deps.budget ? deps.budget.sliceFor(fraction) : undefined;

    if (slice && p.adHoc && slice.limitUsd > config.delegation.confirmAboveUsd) {
      return failure(
        p,
        declined(
          `ad-hoc child on "${p.model.alias}" would be given a $${slice.limitUsd.toFixed(2)} ` +
            `budget slice, above delegation.confirmAboveUsd ($${config.delegation.confirmAboveUsd.toFixed(2)}). ` +
            `Approval is interactive and this is a non-interactive run, so the delegation was refused ` +
            `rather than approved by default. Use a named agent, narrow the task, or raise the threshold.`,
        ),
        opts.carriedUsage ?? zeroUsage(),
        undefined,
        carriedPerModel,
      );
    }

    if (slice && slice.limitUsd <= 0) {
      // No headroom at all: go straight to the fallback decision rather than
      // starting a session that is exhausted before its first token.
      return budgetOutcome(
        p,
        budgetError(p, "the session's metered budget is already exhausted"),
        opts.carriedUsage ?? zeroUsage(),
        opts,
        undefined,
        carriedPerModel,
      );
    }

    let engine: Engine;
    try {
      engine = deps.engines.get(p.model.engine);
    } catch (err) {
      return failure(
        p,
        {
          code: "model_unavailable",
          message: `no engine registered for "${p.model.engine}": ${describe(err)}`,
          retryable: false,
          cause: err,
        },
        opts.carriedUsage ?? zeroUsage(),
        undefined,
        carriedPerModel,
      );
    }

    const system = assemble({
      cwd: deps.context.cwd,
      homeDir: deps.context.homeDir,
      now: deps.context.now,
      skills: deps.context.skills,
      // Omitted at the leaf: a worker that cannot delegate should not be told
      // how to (§6.7). `assembleContext` gates on depth too — belt and braces.
      models: childDepth < maxDepth ? deps.models.list() : undefined,
      agentDefinition: p.systemBody,
      depth: childDepth,
      maxDepth,
      claudeMd: deps.context.claudeMd,
      memoryIndex: deps.context.memoryIndex,
      env: deps.context.env,
    });

    const toolSet = new Set(p.toolNames);
    const childTools = parent.tools.filter((t) => toolSet.has(t.name));
    const childPermissions = parent.permissions.intersect(p.toolNames);

    // ── native route (SPEC §6.7 optimization) ────────────────────────────────
    //
    // A Claude→Claude foreground delegation with no budget slice runs the child
    // IN-PROCESS on the parent's own CLI instead of a fresh child session: the
    // broker arms an SDK `agents` definition on the parent session and hands the
    // coordinator a note to invoke it there. The definition carries EXACTLY the
    // broker's intersected `p.toolNames` (never wider), the assembled `system`,
    // and the resolved model id — so the narrowing invariant holds atomically on
    // this path. Everything that cannot be expressed this way falls through to
    // the broker path below (each reason named in `shouldTakeNativePath`), and
    // every pre-spawn guard (pool, depth cap, budget slice, confirmAboveUsd) has
    // already run above, so the two routes refuse with identical results.
    if (nativeEligible && shouldTakeNativePath({
      parentEngine: parent.model.engine,
      childEngine: p.model.engine,
      background: opts.background,
      expect: p.expect !== undefined,
      sliceActive: slice !== undefined,
    })) {
      const name = nextNativeName(p.label);
      const definition: SdkAgentDefinition = {
        description: p.agentName
          ? `Braid agent "${p.agentName}", narrowed to this delegation's grant by the broker.`
          : `Braid ad-hoc sub-agent on ${p.model.id}, narrowed by the broker.`,
        tools: [...p.toolNames],
        prompt: system,
        model: p.model.id,
      };
      nativeHook(parent.ref.sessionId, name, definition);
      return withPerModel(
        {
          ok: true,
          result: "",
          model: p.model.alias,
          usage: opts.carriedUsage ?? zeroUsage(),
          sessionRef: childRef(undefined, p.spawnedBy),
          note:
            `delegated natively: no child session was started; instead the sub-agent ` +
            `"${name}" is armed in-process on this session's SDK agents (model ${p.model.id}, ` +
            `tools exactly [${p.toolNames.join(", ")}]) with the broker's assembled system prompt. ` +
            `A child spawned that way can only ever hold this intersected grant — never wider. ` +
            `Complete the task by invoking it in-process via the CLI's native Task tool. ` +
            `(This route is only taken for foreground Anthropic→Anthropic work with no budget slice ` +
            `or expect-schema; everything else — cross-engine, background, budgets — uses the broker path.)`,
        },
        [],
      );
    }

    let run: ChildRun;
    try {
      run = await runChild({
        engine,
        model: p.model,
        system,
        tools: childTools,
        permissions: childPermissions,
        cwd: deps.context.cwd,
        depth: childDepth,
        budget: slice,
        label: p.label,
        abortSignal: deps.abortSignal,
        prompt: p.prompt,
        expect: p.expect,
        // Give the child its own broker so it can delegate in turn — without
        // this, `delegation.maxDepth` above 1 advertises a depth that does not
        // exist: a child's `ctx.delegate` stays undefined and its `Delegate`
        // tool reports "unavailable". Only built while the child is still
        // above the cap; a leaf gets nothing, which is what makes the depth
        // limit real rather than advisory. The sub-broker inherits the child's
        // budget slice, so a grandchild's spend still lands on the same
        // parent chain.
        onChildSession: (ref) => {
          if (childDepth >= maxDepth || !deps.attachDelegate) return;
          const sub = createBroker({
            ...deps,
            parent: {
              ref,
              model: p.model,
              depth: childDepth,
              tools: childTools,
              permissions: childPermissions,
              ...(p.label ? { label: p.label } : {}),
            },
            ...(slice ? { budget: slice } : {}),
          });
          deps.attachDelegate(ref.sessionId, sub.delegate);
        },
      });
    } catch (err) {
      // A throwing engine is a programmer error somewhere below us. It must
      // still reach the parent as a readable tool result, never as a throw.
      return failure(
        p,
        {
          code: "internal",
          message: `child session on "${p.model.alias}" failed to run: ${describe(err)}`,
          retryable: false,
          cause: err,
        },
        opts.carriedUsage ?? zeroUsage(),
        undefined,
        carriedPerModel,
      );
    }

    // The child's session is over — its turn (and its corrective retry, if
    // any) has run and `runChild` has disposed it. Retire its context by its
    // own session id so one approval-memory entry does not accrue per
    // delegated child for the process lifetime, and so the child's broker
    // registration cannot outlive the session that owned it. This is the one
    // path both foreground and background completions share, so the cleanup
    // cannot be missed by taking the other.
    if (run.ref) deps.forgetDelegate?.(run.ref.sessionId);

    // The child's transcript header. Written for every child that started —
    // succeeded, refused, or failed — because `parentSessionId` + `spawnedBy`
    // live only here, and a delegation edge that is only in memory is an edge
    // nobody can reconstruct afterwards.
    await recordHeader(p, run.ref);

    // Per-model attribution. `run.usage` is this attempt's spend alone; the
    // merged `usage` below is the sum, and after a metered fallback a sum under
    // one model name is exactly the thing that makes cost unattributable.
    const perModel: ModelUsageEntry[] = [
      ...carriedPerModel,
      { model: p.model.alias, engine: p.model.engine, usage: run.usage },
    ];

    // Charge exactly once. The engine contract is that a session charges its
    // own `budget`; a session that reports a cost without charging (or an
    // engine that never got a budget) is reconciled here so the parent's
    // ledger is right either way.
    const reported = run.usage.costUsd ?? 0;
    if (slice && reported > 0) {
      const alreadyCharged = slice.spentUsd();
      const delta = reported - alreadyCharged;
      if (delta > 0) slice.charge(delta);
    } else if (!slice && reported > 0 && deps.budget) {
      deps.budget.charge(reported);
    }

    recordUsage(p, run);

    const usage = opts.carriedUsage ? mergeUsage(opts.carriedUsage, run.usage) : run.usage;
    const outcome = classify(run);

    if (outcome === "refusal") return refusalResult(p, run, usage, perModel);
    if (outcome === "budget") {
      return budgetOutcome(
        p,
        run.error ?? budgetError(p, "the child's budget slice was exhausted"),
        usage,
        opts,
        run.ref,
        perModel,
      );
    }
    if (outcome === "error") {
      return failure(
        p,
        run.error ?? {
          code: "internal",
          message: `child on "${p.model.alias}" stopped with reason "${run.stopReason}" and no result`,
          retryable: false,
        },
        usage,
        run.ref,
        perModel,
      );
    }

    // Structured output: the child had its one retry inside `runChild`.
    if (p.expect && !run.validation?.ok) {
      const errors = run.validation?.errors ?? ["no response to validate"];
      return withPerModel(
        {
          ok: false,
          result: run.text,
          model: p.model.alias,
          usage,
          sessionRef: childRef(run.ref, p.spawnedBy),
          note: combineNotes(opts.carriedNote, undefined),
          error: {
            code: "protocol",
            message:
              `child on "${p.model.alias}" did not produce output matching the requested ` +
              `JSON schema, after one corrective retry: ${errors.join("; ")}`,
            retryable: false,
          },
        },
        perModel,
      );
    }

    const notes: (string | undefined)[] = [opts.carriedNote];
    if (run.stopReason === "max_tokens") {
      notes.push("child stopped at its output-token limit; the result may be truncated");
    }

    return withPerModel(
      {
        ok: true,
        result: p.expect && run.validation?.ok ? run.validation.value : run.text,
        model: p.model.alias,
        usage,
        sessionRef: childRef(run.ref, p.spawnedBy),
        note: combineNotes(...notes),
      },
      perModel,
    );
  }

  /**
   * Write the child's transcript header. Never throws and never fails a
   * delegation: a missing header costs a reconstructable edge, not a result.
   */
  async function recordHeader(p: SpawnPlan, ref: SessionRef | undefined): Promise<void> {
    if (!ref) return;
    const header: WriteSessionHeaderOpts = {
      sessionId: ref.sessionId,
      projectHash: ref.projectHash || parent.ref.projectHash,
      model: p.model.id,
      cwd: deps.context.cwd,
      parentSessionId: parent.ref.sessionId,
      label: p.label,
      homeDir: deps.context.homeDir,
    };
    if (p.spawnedBy !== undefined) header.spawnedBy = p.spawnedBy;
    try {
      await writeHeader(header);
    } catch {
      // Transcript bookkeeping must never break delegation.
    }
  }

  /**
   * Budget exhaustion on a metered child (§6.9 fallback rule).
   *
   * A configured `defaults.meteredFallback` alias means "same capability, other
   * budget" — re-run there once and say so. No entry means the reroute would
   * change the *kind* of failure rather than fix it (rerouting security work to
   * an Anthropic model converts a budget stop into a refusal), so the budget
   * error is reported with that reason stated.
   */
  async function budgetOutcome(
    p: SpawnPlan,
    error: HarnessError,
    usage: TurnUsage,
    opts: SpawnOpts,
    ref?: SessionRef,
    perModel: ModelUsageEntry[] = [],
  ): Promise<DelegateResult> {
    const fallbackAlias = config.defaults.meteredFallback?.[p.model.alias];

    if (!opts.allowFallback || fallbackAlias === undefined) {
      const why =
        fallbackAlias === undefined
          ? `no defaults.meteredFallback entry is configured for "${p.model.alias}", so the ` +
            `delegation was not rerouted — a fallback is only safe when the substitute is ` +
            `capability-matched, and rerouting this model's work to a different one would ` +
            `trade a budget stop for a different failure (for security work on a non-Anthropic ` +
            `model, an outright refusal).`
          : `already running on the fallback model, so no further reroute was attempted.`;
      return withPerModel(
        {
          ok: false,
          result: "",
          model: p.model.alias,
          usage,
          sessionRef: childRef(ref, p.spawnedBy),
          note: combineNotes(opts.carriedNote, `metered budget exhausted; ${why}`),
          error,
        },
        perModel,
      );
    }

    const resolved = tryResolve(fallbackAlias);
    if ("error" in resolved) {
      return withPerModel(
        {
          ok: false,
          result: "",
          model: p.model.alias,
          usage,
          sessionRef: childRef(ref, p.spawnedBy),
          note: combineNotes(
            opts.carriedNote,
            `metered budget exhausted; the configured fallback "${fallbackAlias}" could not be ` +
              `resolved (${resolved.error.message}), so nothing was rerouted.`,
          ),
          error,
        },
        perModel,
      );
    }

    const fallbackModel = resolved.model;
    // Rerouting to another metered model with no headroom left just repeats the
    // failure one model over. Only reroute when the substitute is flat-rate or
    // there is still budget to spend.
    const fallbackMetered = fallbackModel.engine !== "anthropic";
    if (fallbackMetered && deps.budget && deps.budget.remainingUsd() <= 0) {
      return withPerModel(
        {
          ok: false,
          result: "",
          model: p.model.alias,
          usage,
          sessionRef: childRef(ref, p.spawnedBy),
          note: combineNotes(
            opts.carriedNote,
            `metered budget exhausted; the configured fallback "${fallbackAlias}" is also metered ` +
              `and the session has no headroom left, so nothing was rerouted.`,
          ),
          error,
        },
        perModel,
      );
    }

    const note = `metered budget exhausted; ran on ${fallbackAlias} instead of ${p.model.alias}`;
    return spawn(
      { ...p, model: fallbackModel },
      {
        allowFallback: false,
        carriedUsage: usage,
        carriedNote: combineNotes(opts.carriedNote, note),
        carriedPerModel: perModel,
      },
    );
  }

  /** A refusal is reported, never retried elsewhere (§6.7). */
  function refusalResult(
    p: SpawnPlan,
    run: ChildRun,
    usage: TurnUsage,
    perModel: ModelUsageEntry[],
  ): DelegateResult {
    const securityCoordinator = config.defaults.securityCoordinator;
    const securityWorker = config.defaults.securitySubagent ?? config.defaults.subagent;
    const category = run.error?.category ?? "unspecified";

    const reroute =
      securityCoordinator !== undefined
        ? `Re-route this work to the security coordinator "${securityCoordinator}" ` +
          `(Delegate(model: "${securityCoordinator}", ...)), which delegates the mechanical parts ` +
          `to its worker "${securityWorker}". Neither carries a cyber classifier, so the chain runs ` +
          `end-to-end classifier-free.`
        : `No securityCoordinator is configured, so there is no classifier-free model to re-route to; ` +
          `report this back rather than retrying.`;

    return withPerModel({
      ok: false,
      result: run.text,
      model: p.model.alias,
      usage,
      sessionRef: childRef(run.ref, p.spawnedBy),
      note:
        `refused by "${p.model.alias}" (category: ${category}). Every Anthropic model carries a ` +
        `cybersecurity safety classifier that declines most security content, including benign, ` +
        `authorized work. ${reroute} This was NOT retried on another model: a refusal often means ` +
        `the task was mis-scoped rather than mis-routed, so re-scope or re-plan before re-delegating.`,
      error: run.error ?? {
        code: "refusal",
        message: `child on "${p.model.alias}" refused the task`,
        retryable: false,
      },
    }, perModel);
  }

  // ── result builders ───────────────────────────────────────────────────────

  function refuse(modelLabel: string, error: HarnessError): DelegateResult {
    return {
      ok: false,
      result: "",
      model: modelLabel,
      usage: zeroUsage(),
      sessionRef: { ...parent.ref },
      error,
    };
  }

  function failure(
    p: SpawnPlan,
    error: HarnessError,
    usage: TurnUsage,
    ref?: SessionRef,
    perModel: ModelUsageEntry[] = [],
  ): DelegateResult {
    return withPerModel(
      {
        ok: false,
        result: "",
        model: p.model.alias,
        usage,
        sessionRef: childRef(ref, p.spawnedBy),
        error,
      },
      perModel,
    );
  }

  /**
   * The child's ref, linked back to the parent for transcript reconstruction:
   * `parentSessionId` names the parent session, `spawnedBy` names the exact
   * tool call inside it. Together they are the edge.
   *
   * With no child ref there is no child — nothing was spawned — so the parent's
   * own ref is returned unstamped rather than being labelled as its own child.
   */
  function childRef(ref: SessionRef | undefined, spawnedBy?: string): SessionRef {
    if (!ref) return { ...parent.ref };
    const out: SessionRef = { ...ref, parentSessionId: ref.parentSessionId ?? parent.ref.sessionId };
    const id = ref.spawnedBy ?? spawnedBy;
    if (id !== undefined) out.spawnedBy = id;
    return out;
  }

  function budgetError(p: SpawnPlan, why: string): HarnessError {
    return {
      code: "budget_exhausted",
      message: `child on "${p.model.alias}" could not complete: ${why}.`,
      retryable: false,
    };
  }

  function recordUsage(p: SpawnPlan, run: ChildRun): void {
    if (!deps.onUsage) return;
    const record: UsageRecord = {
      ts: new Date().toISOString(),
      sessionId: run.ref?.sessionId ?? parent.ref.sessionId,
      parentSessionId: parent.ref.sessionId,
      label: p.label,
      engine: p.model.engine,
      model: p.model.id,
      tokensIn: run.usage.tokensIn,
      tokensOut: run.usage.tokensOut,
      tokensCached: run.usage.tokensCached,
    };
    if (run.usage.costUsd !== undefined) record.costUsd = run.usage.costUsd;
    try {
      void Promise.resolve(deps.onUsage(record)).catch(() => undefined);
    } catch {
      // Metering must never break delegation.
    }
  }

  // ── entry points ───────────────────────────────────────────────────────────

  function pendingTasks(): BackgroundTaskInfo[] {
    return [...tasks.values()].filter((t) => t.info.status === "running").map((t) => ({ ...t.info }));
  }

  async function awaitTask(id: string): Promise<DelegateResult> {
    const entry = tasks.get(id);
    if (!entry) {
      const known = [...tasks.keys()].join(", ") || "(none)";
      return refuse(
        "(unknown task)",
        toolFailure(`no background task with id "${id}". Known task ids: ${known}.`),
      );
    }
    try {
      return await entry.promise;
    } catch (err) {
      return refuse("(background task)", {
        code: "internal",
        message: `background task "${id}" failed: ${describe(err)}`,
        retryable: false,
        cause: err,
      });
    }
  }

  const delegate = Object.assign(
    async (req: DelegateRequest): Promise<DelegateResult> => {
      let planned: Planned;
      try {
        // `DelegateFn` is typed on the model-facing request; the `Delegate` tool
        // hands over the structural superset that also carries `spawnedBy`.
        planned = plan((req ?? {}) as BrokeredDelegateRequest);
      } catch (err) {
        return refuse(req?.agent ?? req?.model ?? "(unresolved)", {
          code: "internal",
          message: `delegation could not be planned: ${describe(err)}`,
          retryable: false,
          cause: err,
        });
      }
      if (planned.kind === "reject") return planned.result;
      const p = planned.plan;

      if (req.background === true) {
        // §6.9: the last ~5% of budget is reserved for wrap-up, so new background
        // children don't blow the cap mid-fan-out.
        if (deps.budget && p.model.engine !== "anthropic" && !deps.budget.canStartBackgroundChild()) {
          return failure(
            p,
            {
              code: "budget_exhausted",
              message:
                `background child on "${p.model.alias}" was not started: the session is inside the ` +
                `reserved wrap-up margin of its metered budget. Run this in the foreground if it is ` +
                `essential, or finish and report.`,
              retryable: false,
            },
            zeroUsage(),
          );
        }

        const id = nextTaskId();
        const info: BackgroundTaskInfo = { id, label: p.label, model: p.model.alias, status: "running" };
        const promise = (async (): Promise<DelegateResult> => {
          const release = await semaphore.acquire();
          try {
            const settled = await spawn(p, { allowFallback: true, background: true });
            // The settled result is retrieved by task id; carrying the id back
            // keeps it self-identifying for a caller holding several at once.
            settled.taskId = id;
            return settled;
          } catch (err) {
            const failed = failure(
              p,
              { code: "internal", message: `background child failed: ${describe(err)}`, retryable: false, cause: err },
              zeroUsage(),
            );
            failed.taskId = id;
            return failed;
          } finally {
            release();
            info.status = "done";
          }
        })();
        // Nobody may have awaited it yet; an unhandled rejection would be fatal.
        promise.catch(() => undefined);
        tasks.set(id, { info, promise });

        const ack: DelegateResult = {
          ok: true,
          // `taskId` is the handle; `result` is prose. They were the same string
          // once, which meant a coordinator reading the result got an opaque
          // token and anything reading the handle had to know it was in there.
          taskId: id,
          result:
            `Background task "${id}" is running on ${p.model.alias} (label: ${p.label}). ` +
            `Redeem its result later with Delegate({ taskId: "${id}" }).`,
          model: p.model.alias,
          usage: zeroUsage(),
          sessionRef: { sessionId: id, projectHash: parent.ref.projectHash, parentSessionId: parent.ref.sessionId },
          note:
            `background task "${id}" started on ${p.model.alias} (label: ${p.label}). It runs while you ` +
            `continue; redeem it later with Delegate({ taskId: "${id}" }). Do not wait on it by polling — ` +
            `carry on with work that does not depend on it.`,
        };
        if (p.spawnedBy !== undefined) ack.sessionRef.spawnedBy = p.spawnedBy;
        return ack;
      }

      const release = await semaphore.acquire();
      try {
        return await spawn(p, { allowFallback: true });
      } catch (err) {
        return failure(
          p,
          { code: "internal", message: `delegation failed: ${describe(err)}`, retryable: false, cause: err },
          zeroUsage(),
        );
      } finally {
        release();
      }
    },
    // The redeem/list surface rides on the function object (see `BrokerDelegate`
    // and `asBrokerDelegate`): the same thing `attachDelegate` hands over typed
    // as a bare `DelegateFn` is also the one callers narrow back with.
    { awaitTask, pendingTasks },
  );

  return { delegate, pendingTasks, awaitTask };
}

function normalizeFraction(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CHILD_BUDGET_FRACTION;
  if (!Number.isFinite(value) || value <= 0 || value > 1) return DEFAULT_CHILD_BUDGET_FRACTION;
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Running the child session
// ─────────────────────────────────────────────────────────────────────────────

interface ChildRun {
  text: string;
  usage: TurnUsage;
  stopReason: StopReason;
  error?: HarnessError;
  ref?: SessionRef;
  validation?: ValidationOutcome;
}

interface RunChildOpts {
  engine: Engine;
  model: ResolvedModel;
  system: string;
  tools: ToolDefinition[];
  permissions: PermissionEvaluator;
  cwd: string;
  depth: number;
  budget?: SessionBudget;
  label: string;
  abortSignal?: AbortSignal;
  prompt: string;
  expect?: { type: "json_schema"; schema: JsonSchema };
  /**
   * Fired once the child's session exists, before its first turn.
   *
   * This is the hook that makes delegation deeper than one level possible: a
   * child can only delegate if something registers a broker under ITS session
   * id, and only the caller — which holds the registry — can do that. The id
   * is not known until `startSession` returns, hence a callback rather than a
   * value.
   */
  onChildSession?: (ref: SessionRef) => void;
}

/**
 * Start the child, drive one turn, and — when `expect` is set and the first
 * answer does not validate — give it exactly one corrective retry on the same
 * session (cheaper than a fresh session, and the child can see what it got
 * wrong). Two failures is a real failure; a third attempt rarely converges.
 */
async function runChild(opts: RunChildOpts): Promise<ChildRun> {
  const session = await opts.engine.startSession({
    model: opts.model,
    system: opts.system,
    tools: opts.tools,
    permissions: opts.permissions,
    cwd: opts.cwd,
    depth: opts.depth,
    budget: opts.budget,
    label: opts.label,
    abortSignal: opts.abortSignal,
  });

  opts.onChildSession?.(session.ref);

  try {
    const first = await drive(session.send({ type: "text", text: opts.prompt }));
    const run: ChildRun = { ...first, ref: session.ref };

    if (!opts.expect) return run;
    if (classify(run) !== "ok") return run;

    const firstCheck = validateAgainstSchema(first.text, opts.expect.schema);
    if (firstCheck.ok) return { ...run, validation: firstCheck };

    const retryPrompt = schemaRetryPrompt(firstCheck.errors, opts.expect.schema);
    const second = await drive(session.send({ type: "text", text: retryPrompt }));
    const merged: ChildRun = {
      text: second.text,
      usage: mergeUsage(first.usage, second.usage),
      stopReason: second.stopReason,
      error: second.error,
      ref: session.ref,
    };
    if (classify(merged) !== "ok") return merged;

    const secondCheck = validateAgainstSchema(second.text, opts.expect.schema);
    return { ...merged, validation: secondCheck };
  } finally {
    try {
      await session.dispose();
    } catch {
      // Disposal is best-effort; a leaked child must not fail the delegation.
    }
  }
}

interface TurnOutcome {
  text: string;
  usage: TurnUsage;
  stopReason: StopReason;
  error?: HarnessError;
}

/** Collapse one `send()` stream into a turn outcome. Never throws for stream content. */
async function drive(stream: AsyncIterable<AgentEvent>): Promise<TurnOutcome> {
  const usage: TurnUsage = { tokensIn: 0, tokensOut: 0, tokensCached: 0 };
  let cost: number | undefined;
  let deltas = "";
  let final = "";
  let stopReason: StopReason = "end_turn";
  let sawDone = false;
  let error: HarnessError | undefined;

  for await (const ev of stream) {
    switch (ev.type) {
      case "text_delta":
        deltas += ev.text;
        break;
      case "usage":
        usage.tokensIn += ev.usage.tokensIn;
        usage.tokensOut += ev.usage.tokensOut;
        usage.tokensCached += ev.usage.tokensCached;
        if (ev.usage.costUsd !== undefined) cost = (cost ?? 0) + ev.usage.costUsd;
        break;
      case "error":
        // Keep the first error: it is the cause, later ones are consequences.
        if (!error) error = ev.error;
        break;
      case "done":
        sawDone = true;
        final = ev.text;
        stopReason = ev.stopReason;
        break;
      default:
        break;
    }
  }

  if (cost !== undefined) usage.costUsd = cost;
  const text = sawDone && final.length > 0 ? final : deltas;
  return { text, usage, stopReason, error };
}

type Outcome = "ok" | "refusal" | "budget" | "error";

function classify(run: { stopReason: StopReason; error?: HarnessError }): Outcome {
  if (run.error?.code === "refusal" || run.stopReason === "refusal") return "refusal";
  if (run.error?.code === "budget_exhausted" || run.stopReason === "budget_exhausted") return "budget";
  if (run.error) return "error";
  if (run.stopReason === "error" || run.stopReason === "interrupted") return "error";
  return "ok";
}

function mergeUsage(a: TurnUsage, b: TurnUsage): TurnUsage {
  const merged: TurnUsage = {
    tokensIn: a.tokensIn + b.tokensIn,
    tokensOut: a.tokensOut + b.tokensOut,
    tokensCached: a.tokensCached + b.tokensCached,
  };
  if (a.costUsd !== undefined || b.costUsd !== undefined) {
    merged.costUsd = (a.costUsd ?? 0) + (b.costUsd ?? 0);
  }
  return merged;
}

function zeroUsage(): TurnUsage {
  return { tokensIn: 0, tokensOut: 0, tokensCached: 0 };
}

// ─────────────────────────────────────────────────────────────────────────────
// Minimal JSON Schema validation
// ─────────────────────────────────────────────────────────────────────────────
//
// Deliberately small: `type`, `properties`, `required`, `items`, `enum`, and
// `additionalProperties: false`. That is enough to make `expect` meaningful
// without taking on a schema-validator dependency for a feature whose failure
// mode is "ask the child again".

export type ValidationOutcome =
  | { ok: true; value: unknown; errors: [] }
  | { ok: false; value?: undefined; errors: string[] };

/** Pull a JSON value out of a model's final message: bare, or fenced, or embedded. */
export function extractJson(text: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, error: "the child returned no text" };

  const candidates: string[] = [trimmed];

  const fence = /```(?:json|JSON)?\s*\r?\n([\s\S]*?)```/.exec(trimmed);
  if (fence?.[1] !== undefined) candidates.push(fence[1].trim());

  for (const [open, close] of [
    ["{", "}"],
    ["[", "]"],
  ] as const) {
    const start = trimmed.indexOf(open);
    const end = trimmed.lastIndexOf(close);
    if (start !== -1 && end > start) candidates.push(trimmed.slice(start, end + 1));
  }

  let lastError = "not valid JSON";
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) as unknown };
    } catch (err) {
      lastError = describe(err);
    }
  }
  return { ok: false, error: lastError };
}

export function validateAgainstSchema(text: string, schema: JsonSchema): ValidationOutcome {
  const parsed = extractJson(text);
  if (!parsed.ok) return { ok: false, errors: [`response was not JSON: ${parsed.error}`] };

  const errors = checkValue(parsed.value, schema, "$");
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: parsed.value, errors: [] };
}

function checkValue(value: unknown, schema: JsonSchema, path: string): string[] {
  const errors: string[] = [];
  if (typeof schema !== "object" || schema === null) return errors;

  const type = schema["type"];
  const types = typeof type === "string" ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
  if (types.length > 0 && !types.some((t) => matchesType(value, t))) {
    errors.push(`${path}: expected ${types.join(" or ")}, got ${jsonTypeOf(value)}`);
    return errors; // Further checks would be noise once the type is wrong.
  }

  const enumValues = schema["enum"];
  if (Array.isArray(enumValues) && !enumValues.some((e) => deepEqual(e, value))) {
    errors.push(`${path}: value is not one of the allowed values (${enumValues.map((e) => JSON.stringify(e)).join(", ")})`);
  }

  const properties = schema["properties"];
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);

  if (isObject) {
    const obj = value as Record<string, unknown>;
    const required = schema["required"];
    if (Array.isArray(required)) {
      for (const key of required) {
        if (typeof key !== "string") continue;
        if (!Object.prototype.hasOwnProperty.call(obj, key)) {
          errors.push(`${path}: missing required property "${key}"`);
        }
      }
    }
    if (typeof properties === "object" && properties !== null) {
      const props = properties as Record<string, unknown>;
      for (const [key, sub] of Object.entries(props)) {
        if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
        if (typeof sub !== "object" || sub === null) continue;
        errors.push(...checkValue(obj[key], sub as JsonSchema, `${path}.${key}`));
      }
      if (schema["additionalProperties"] === false) {
        for (const key of Object.keys(obj)) {
          if (!Object.prototype.hasOwnProperty.call(props, key)) {
            errors.push(`${path}: unexpected property "${key}"`);
          }
        }
      }
    }
  }

  const items = schema["items"];
  if (Array.isArray(value) && typeof items === "object" && items !== null) {
    value.forEach((item, i) => {
      errors.push(...checkValue(item, items as JsonSchema, `${path}[${i}]`));
    });
  }

  return errors;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true; // Unknown keyword: don't invent a failure.
  }
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => deepEqual(x, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const ak = Object.keys(ao);
    const bk = Object.keys(bo);
    return ak.length === bk.length && ak.every((k) => deepEqual(ao[k], bo[k]));
  }
  return false;
}

function schemaRetryPrompt(errors: string[], schema: JsonSchema): string {
  return [
    "Your previous message did not satisfy the JSON schema this task requires.",
    "",
    "Validation errors:",
    ...errors.map((e) => `- ${e}`),
    "",
    "Reply with ONE JSON value matching this schema and nothing else — no prose,",
    "no explanation, no markdown fences:",
    "",
    JSON.stringify(schema, null, 2),
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Concurrency
// ─────────────────────────────────────────────────────────────────────────────

/**
 * FIFO counting semaphore for `delegation.maxConcurrent`. Excess delegations
 * queue rather than fail — a coordinator fanning out five children with a cap
 * of four should get all five, just not all at once.
 */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
      // The slot was handed over directly by `release`; `active` is unchanged.
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release();
    };
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.active = Math.max(0, this.active - 1);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────

function toolFailure(message: string): HarnessError {
  return { code: "tool_failure", message, retryable: false };
}

/**
 * The harness itself declined to spawn: depth cap, pool violation, or spend
 * that would need interactive confirmation.
 *
 * Deliberately NOT `tool_failure`, which says "a tool ran and broke" and invites
 * a retry. Nothing ran here and nothing was spent, so the identical call will be
 * declined identically — the only useful response is to re-plan.
 */
function declined(message: string): HarnessError {
  return { code: "limit", message, retryable: false };
}

/**
 * Attach a per-model breakdown when — and only when — more than one model ran.
 * A single-model delegation already has full attribution in `model` + `usage`;
 * repeating it as a one-element array would be noise on every ordinary result.
 */
function withPerModel(result: DelegateResult, entries: ModelUsageEntry[]): DelegateResult {
  if (entries.length > 1) result.perModelUsage = entries;
  return result;
}

function combineNotes(...notes: (string | undefined)[]): string | undefined {
  const parts = notes.filter((n): n is string => typeof n === "string" && n.trim().length > 0);
  if (parts.length === 0) return undefined;
  return parts.join(" | ");
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}
