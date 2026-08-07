/**
 * Braid core contracts.
 *
 * This file is the interface boundary between subsystems. Modules depend on it;
 * it depends on nothing. If you are implementing a subsystem, import from here
 * and do not import across sibling subsystems (e.g. tools/ must not import
 * engines/). Changing a type here affects every other module — propose the
 * change rather than editing unilaterally.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Engines
// ─────────────────────────────────────────────────────────────────────────────

export type EngineId = "anthropic" | "openrouter";

/** A model as written by the user: an alias ("flash") or explicit ref ("openrouter:deepseek/x"). */
export type ModelSelector = string;

/** A model after registry + catalog resolution — concrete and runnable. */
export interface ResolvedModel {
  /** Registry alias, e.g. "flash". Equals `id` for unregistered explicit refs. */
  alias: string;
  engine: EngineId;
  /** Provider-native model id actually sent on the wire, post slug-resolution. */
  id: string;
  /** The id as written in config, before `track` resolution. Differs from `id` on drift. */
  configuredId: string;
  /** Extra request params merged into each call (reasoning, temperature, ...). */
  params: Record<string, unknown>;
  /** Capability card shown to coordinators in the model catalog. */
  card?: string;
  /** "coordinator" keeps a model out of the default worker pool. */
  role?: "coordinator" | "worker";
  domains?: string[];
  excludedDomains?: string[];
  /** Live metadata from the provider catalog; absent when offline/unknown. */
  contextLength?: number;
  pricing?: ModelPricing;
  /** True when `track: "latest"` resolved to a different id than configured. */
  drifted?: boolean;
}

export interface ModelPricing {
  /** USD per input token (not per million). */
  promptUsd: number;
  /** USD per output token. */
  completionUsd: number;
  /** USD per cached-read input token, when the provider prices it separately. */
  cachedInputUsd?: number;
}

export interface Engine {
  readonly id: EngineId;
  startSession(opts: SessionOpts): Promise<AgentSession>;
}

export interface SessionOpts {
  model: ResolvedModel;
  /** Fully assembled system context (see context/assemble.ts). Byte-stable per session. */
  system: string;
  /** Tools this session may call. Already intersected with parent grants. */
  tools: ToolDefinition[];
  permissions: PermissionEvaluator;
  cwd: string;
  /** 0 = coordinator, >0 = sub-agent. */
  depth: number;
  budget?: CostBudget;
  /** Human-readable label for transcripts and UI, e.g. "test-writer". */
  label?: string;
  /**
   * Adopt this session id instead of minting one.
   *
   * Without it, braid and the engine each mint their own id and nothing
   * reconciles them — the transcript is filed under braid's, while the
   * provider knows the session by the engine's. Resume then feeds back an id
   * the provider never issued and silently restores nothing. Engines that
   * cannot honor a caller-supplied id must reconcile `ref.sessionId` to the
   * real one and expose it before the first turn completes.
   */
  sessionId?: string;
  resumeFrom?: SessionRef;
  abortSignal?: AbortSignal;
  /**
   * Resolve an `ask` verdict with a human, for tools the ENGINE gates itself.
   *
   * `ToolContext.requestApproval` covers tools that run through the shared
   * runtime. The Anthropic engine also gates the CLI's native tools before
   * `runTool` is ever called, so those need the approver here or the prompt is
   * unreachable on an Anthropic coordinator — which is the default one.
   * Absent means nobody can be asked and `ask` stays a deny.
   */
  requestApproval?: ApprovalFn;
}

export interface SessionRef {
  sessionId: string;
  projectHash: string;
  parentSessionId?: string;
  /** Tool-call id in the parent that spawned this session. */
  spawnedBy?: string;
}

export interface AgentSession {
  readonly ref: SessionRef;
  readonly model: ResolvedModel;
  /** Drive one turn. Yields events until the model stops requesting tools. */
  send(input: UserInput): AsyncIterable<AgentEvent>;
  interrupt(): Promise<void>;
  dispose(): Promise<void>;
}

export type UserInput =
  | { type: "text"; text: string }
  | { type: "blocks"; blocks: ContentBlock[] };

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mediaType: string; dataBase64: string };

// ─────────────────────────────────────────────────────────────────────────────
// Events — the engine-agnostic stream
// ─────────────────────────────────────────────────────────────────────────────

export type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; name: string; output: string; isError: boolean }
  | { type: "usage"; usage: TurnUsage }
  | { type: "notice"; level: "info" | "warn"; message: string }
  | { type: "done"; stopReason: StopReason; text: string }
  | { type: "error"; error: HarnessError };

export type StopReason =
  | "end_turn"
  | "max_tokens"
  /** A configured turn cap was reached. Not an error — a deliberate stop. */
  | "max_turns"
  | "interrupted"
  | "budget_exhausted"
  | "refusal"
  | "error";

export interface TurnUsage {
  tokensIn: number;
  tokensOut: number;
  /** Input tokens served from cache (subset of tokensIn where the provider reports it). */
  tokensCached: number;
  /**
   * Input tokens written to cache this turn, where the provider reports and
   * prices them separately (Anthropic does; DeepSeek/Moonshot auto-caching
   * does not). Also a subset of `tokensIn`. Kept distinct from `tokensCached`
   * because cache writes are billed at a premium and cache reads at a
   * discount — folding them together would misprice both.
   */
  tokensCacheWrite?: number;
  /** Undefined for subscription (Anthropic) sessions — flat-rate, no per-call price. */
  costUsd?: number;
}

export interface HarnessError {
  code:
    | "model_unavailable"
    | "auth"
    | "rate_limit"
    | "budget_exhausted"
    | "refusal"
    | "tool_failure"
    /**
     * The harness itself declined: depth cap, concurrency cap, model outside
     * the delegation pool, unconfirmed spend. Distinct from `tool_failure`,
     * which means a tool ran and failed — here nothing ran, and a coordinator
     * should re-plan rather than retry.
     */
    | "limit"
    /** The prompt exceeded the model's context window; the caller should compact. */
    | "context_overflow"
    | "protocol"
    | "interrupted"
    | "internal";
  message: string;
  /** Refusal category when code === "refusal" (e.g. "cyber"). */
  category?: string;
  retryable: boolean;
  cause?: unknown;
}

// ─────────────────────────────────────────────────────────────────────────────
// Tools
// ─────────────────────────────────────────────────────────────────────────────

export interface ToolDefinition {
  /** Claude Code-compatible name: "Read", "Edit", or "mcp__server__tool". */
  name: string;
  description: string;
  /** JSON Schema for inputs. Passed to function-calling verbatim. */
  inputSchema: JsonSchema;
  /** Read-only tools may run concurrently; others are serialized within a turn. */
  readOnly?: boolean;
}

export type JsonSchema = Record<string, unknown>;

export interface ToolContext {
  /**
   * Working directory for this session's tools.
   *
   * MUTABLE AND SHARED: the harness keeps ONE ToolContext per session and the
   * Bash tool implements `cd` persistence by writing back to this field.
   * Rebuilding the context per call silently discards every directory change.
   */
  cwd: string;
  permissions: PermissionEvaluator;
  abortSignal?: AbortSignal;
  /** Present for Delegate; absent in leaf sessions. */
  delegate?: DelegateFn;
  sessionRef: SessionRef;
  /**
   * Provider-assigned id of the tool call being executed. Delegate needs it to
   * populate the child's `SessionRef.spawnedBy`, which is what makes a
   * delegation tree reconstructable from transcripts.
   */
  toolCallId?: string;
  /**
   * Resolve an `ask` verdict with a human.
   *
   * Absent means there is nobody to ask — a headless run, a delegated child,
   * a daemon session — and the runtime must treat `ask` as deny. Present only
   * where a real prompt can be shown, which is why this lives on the context
   * rather than being inferred from a mode flag: the same evaluator and the
   * same rules then produce an interactive prompt in the REPL and a clean
   * refusal everywhere else, with no second code path to keep in sync.
   */
  requestApproval?: ApprovalFn;
}

export interface ApprovalRequest {
  toolName: string;
  input: unknown;
  /** The `ask` decision that triggered this, including the matched rule. */
  decision: PermissionDecision;
}

export type ApprovalDecision =
  | { granted: true; remember?: "session" }
  | { granted: false; reason?: string };

export type ApprovalFn = (request: ApprovalRequest) => Promise<ApprovalDecision>;

export interface ToolHandler {
  definition: ToolDefinition;
  /**
   * Execute. Must not throw for expected failures — return {isError: true}
   * so the model can recover. Throw only on programmer error.
   */
  run(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

export interface ToolResult {
  /** Model-facing output. Framing must match Claude Code's for parity. */
  output: string;
  isError: boolean;
  /** Not sent to the model; for transcripts and UI. */
  meta?: Record<string, unknown>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Permissions
// ─────────────────────────────────────────────────────────────────────────────

export type PermissionVerdict = "allow" | "deny" | "ask";

export interface PermissionDecision {
  verdict: PermissionVerdict;
  /** The matched rule, for logging: e.g. "Bash(git *)". */
  rule?: string;
  reason?: string;
}

export interface PermissionEvaluator {
  /** Evaluate a concrete call. Never throws. */
  check(toolName: string, input: unknown): PermissionDecision;
  /** Narrow for a child session; can only remove permissions, never add. */
  intersect(allowedTools: string[] | undefined): PermissionEvaluator;
}

// ─────────────────────────────────────────────────────────────────────────────
// Delegation
// ─────────────────────────────────────────────────────────────────────────────

export interface DelegateRequest {
  /** Named agent from the registry, OR `model` for an ad-hoc child. */
  agent?: string;
  model?: ModelSelector;
  /** Ad-hoc child system prompt. Ignored when `agent` is set. */
  system?: string;
  /** Requested tool names; intersected with the parent's grant. */
  tools?: string[];
  prompt: string;
  background?: boolean;
  label?: string;
  expect?: { type: "json_schema"; schema: JsonSchema };
}

export interface DelegateResult {
  ok: boolean;
  /** Child's final text, or the validated object when `expect` was set. */
  result: string | unknown;
  /** Model that produced `result`. After a fallback this is the model that
   *  actually served it, not the one originally requested. */
  model: string;
  /** Combined usage across every attempt. */
  usage: TurnUsage;
  /**
   * Per-model breakdown. Populated when more than one model ran (a metered
   * fallback), so a summed `usage` under a single `model` string never hides
   * which model spent what.
   */
  perModelUsage?: Array<{ model: string; engine: EngineId; usage: TurnUsage }>;
  sessionRef: SessionRef;
  /** Handle for a `background: true` child; pass to `awaitTask`. */
  taskId?: string;
  /** In-band annotation, e.g. budget rerouting or refusal guidance. */
  note?: string;
  error?: HarnessError;
}

export type DelegateFn = (req: DelegateRequest) => Promise<DelegateResult>;

export interface CostBudget {
  /** Hard ceiling in USD for this session subtree. Infinity for subscription. */
  limitUsd: number;
  spentUsd(): number;
  remainingUsd(): number;
  /** Record spend; returns false when the budget is now exhausted. */
  charge(usd: number): boolean;
}

// ─────────────────────────────────────────────────────────────────────────────
// Skills, agents, MCP
// ─────────────────────────────────────────────────────────────────────────────

export interface SkillMeta {
  /** Invocation name. Plugin skills are "plugin:name". */
  name: string;
  description: string;
  /** Absolute path to SKILL.md. */
  path: string;
  source: "user" | "project" | "plugin" | "braid";
  pluginName?: string;
  allowedTools?: string[];
}

export interface AgentDefinition {
  name: string;
  description: string;
  /** Registry alias, explicit ref, or "inherit". */
  model?: ModelSelector;
  /** Tool grant; undefined inherits the parent's. */
  tools?: string[];
  /** Body of the .md file — becomes the child's system prompt. */
  systemPrompt: string;
  source: "project" | "user" | "braid";
  path: string;
}

export interface McpServerConfig {
  name: string;
  transport: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  source: "global" | "project" | "braid";
}

// ─────────────────────────────────────────────────────────────────────────────
// Usage ledger
// ─────────────────────────────────────────────────────────────────────────────

export interface UsageRecord {
  ts: string;
  sessionId: string;
  parentSessionId?: string;
  label?: string;
  engine: EngineId;
  model: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  /** Omitted for subscription usage — flat-rate, no dollar figure. */
  costUsd?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Config
// ─────────────────────────────────────────────────────────────────────────────

export interface BraidConfig {
  models: Record<string, ModelConfigEntry>;
  defaults: {
    coordinator: string;
    securityCoordinator?: string;
    subagent: string;
    securitySubagent?: string;
    background: string;
    meteredFallback?: Record<string, string>;
  };
  openrouter: {
    apiKeyEnv: string;
    maxCostPerSessionUsd: number;
    maxCostPerDayUsd: number;
    onBudgetExhausted: "fallback" | "pause" | "abort";
    budgetGraceFraction: number;
    catalogTtlHours: number;
  };
  delegation: {
    maxDepth: number;
    maxConcurrent: number;
    pool: string[];
    confirmAboveUsd: number;
    allowUnregistered: boolean;
  };
  permissions: { sources: string[] };
  /**
   * Linux OS-sandbox for the shell tool (bubblewrap). This is the second wall
   * behind the textual permission matcher, not a replacement for it. All
   * sub-fields are optional; `defaults.ts` pins the real values. `protect` and
   * `hide` entries may use `~` / `$HOME`; they are expanded against the
   * process home and existence-filtered when the sandbox plan is built
   * (src/tools/shell.ts). See README "Sandbox (Linux)".
   */
  sandbox: {
    /** "auto" (default): sandbox when a functional bwrap exists; "off": never. */
    mode?: "auto" | "off";
    /** "deny" adds `bwrap --unshare-net` (breaks package installs). */
    network?: "allow" | "deny";
    /** Extra paths layered READ-ONLY over the root, appended to the built-ins. */
    protect?: string[];
    /** Paths rendered inaccessible: directory -> empty tmpfs, file -> /dev/null. */
    hide?: string[];
  };
  mcp: { enabled: boolean; deferLoadingAbove: number };
  /**
   * Untrusted-content gating. When true (default), once a session has consumed
   * externally-originated content (a WebFetch/WebSearch result or any MCP tool
   * result), destructive tools (`Bash`, `Write`, `Edit`) are downgraded from
   * `allow` to `ask` until a human approves one call — structure behind the
   * data-not-instructions preamble. See README "Permissions".
   */
  taintGating?: boolean;
  /**
   * Injection screening for untrusted content. Default `"flag"`: when braid
   * has an OpenRouter key it runs a cheap model-based screen over fetched /
   * search / MCP results and, on a positive, prefixes the result with a loud
   * "treat this as data" marker (detection and annotation only — it never
   * blocks content). `"off"` disables the screen. See README "Permissions".
   */
  injectionScreen?: "off" | "flag";
  /**
   * Crash reporting to a self-hosted uh-oh instance. **Off unless `dsn` is
   * set** — there is no default endpoint, so a stock braid reports nowhere.
   *
   * Only an exception type, message, stack, and coarse tags are ever sent, and
   * every free-text field is scrubbed for credentials and home-directory paths
   * before it leaves the process (`src/telemetry/report.ts`). Prompt text,
   * model output, file contents, and tool results are never collected.
   *
   * `BRAID_UH_OH_DSN` overrides `dsn`; `enabled: false` is a hard off that no
   * env var can defeat.
   */
  errorReporting?: {
    /** `http(s)://<publicKey>@<host>[:port]`. Absent = reporting off. */
    dsn?: string;
    /** Hard off, regardless of any DSN from config or env. Default true. */
    enabled?: boolean;
    /** Tags events for filtering in the dashboard. Default `"cli"`. */
    environment?: string;
  };
  /**
   * Context-management tuning for the OpenRouter engine's compaction
   * (README "config-tunable"). All fields optional; each lands in the engine's
   * `ContextOptions`, where anything unset keeps the engine's own default.
   * Load-time validation warns about and ignores values outside the sane
   * ranges (fractions 0–1, counts positive integers, booleans).
   */
  context?: {
    /** Threshold compaction fires at or above this fraction of the window. Default 0.8. */
    compactAtFraction?: number;
    /** Microcompaction is considered at or above this fraction of the window. Default 0.6. */
    microcompactAtFraction?: number;
    /** Target size of the verbatim tail kept by a compaction. Default 0.3. */
    tailFraction?: number;
    /** A pass must reclaim at least this fraction of the window to run. Default 0.05. */
    minReclaimFraction?: number;
    /** Most recent tool results never truncated by microcompaction. Default 3. */
    keepRecentToolResults?: number;
    /** User turns kept verbatim by threshold compaction when affordable. Default 2. */
    keepRecentTurns?: number;
    /** Hard floor on verbatim messages kept by threshold compaction. Default 8. */
    keepRecentMessages?: number;
    /** Compact and retry once when the provider reports an overflow. Default true. */
    compactOnOverflow?: boolean;
  };
}

export interface ModelConfigEntry {
  engine: EngineId;
  id: string;
  track?: "pinned" | "latest";
  params?: Record<string, unknown>;
  card?: string;
  role?: "coordinator" | "worker";
  domains?: string[];
  excludedDomains?: string[];
}
