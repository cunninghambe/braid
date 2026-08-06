/**
 * OpenRouter engine — Braid's own agentic loop against
 * `POST https://openrouter.ai/api/v1/chat/completions` (OpenAI-compatible
 * chat completions, streaming SSE, native function calling).
 *
 * Design constraints that are load-bearing (SPEC §6.3):
 *
 *  - **Cache discipline.** The system message and the serialized tool list are
 *    built exactly once, at session construction, and the same objects are sent
 *    on every request of the session. `messages` is strictly append-only — no
 *    entry is ever rewritten or reordered, and nothing per-request (timestamps,
 *    ids, counters) is injected anywhere in the prefix. Both target models do
 *    automatic prefix caching, so a stable prefix is the whole mechanism.
 *  - **No sibling imports.** This module depends on `../types.js` and Node
 *    builtins only. Tool execution arrives as an injected callback (see
 *    `./index.ts`), so `engines/` never reaches into `tools/`.
 *  - **`send()` never throws.** Every failure path terminates the event stream
 *    with an `error` event followed by a `done` event, so callers can always
 *    drive the iterator to completion.
 *
 * **Context management** (SPEC §6.3) is the one sanctioned exception to
 * append-only. Two mechanisms, in order of escalation:
 *
 *  1. *Microcompaction* — old tool **results** are replaced by a one-line
 *     summary (`[truncated: 4.2KB of Grep output, 112 matches]`); the tool call
 *     itself and the most recent `keepRecentToolResults` results survive intact.
 *  2. *Threshold compaction* at ~80% of `model.contextLength` — the head of the
 *     conversation is summarized into a single block by a real call to the same
 *     model, and the tail is kept verbatim.
 *
 * Both rewrite the prefix and therefore **reset the prompt cache**, which is
 * 5-10x cheaper than fresh input on both target models. So they fire rarely and
 * in large steps (a pass must reclaim at least `minReclaimFraction` of the
 * window to be worth the reset), never incrementally, and always emit a
 * `notice` so the cost is visible. Nothing else in this file ever rewrites
 * history. Full fidelity lives in the on-disk transcript regardless — compaction
 * only affects what is re-sent.
 */

import { createHash, randomUUID } from "node:crypto";

import type {
  AgentEvent,
  AgentSession,
  ContentBlock,
  Engine,
  EngineId,
  HarnessError,
  ModelPricing,
  ResolvedModel,
  SessionOpts,
  SessionRef,
  StopReason,
  ToolDefinition,
  ToolResult,
  TurnUsage,
  UserInput,
} from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Injected dependencies
// ─────────────────────────────────────────────────────────────────────────────

/** Context handed to the tool runtime alongside each call. */
export interface ToolInvocation {
  /** Provider-assigned tool-call id, for transcript correlation. */
  toolCallId: string;
  sessionRef: SessionRef;
  cwd: string;
  depth: number;
  /** The session's evaluator — the runtime owns "ask" resolution. */
  permissions: SessionOpts["permissions"];
  /** Aborted by `interrupt()`/`dispose()` or the caller's own signal. */
  abortSignal: AbortSignal;
  label?: string;
}

/**
 * Execute a tool. Injected by the composition root so `engines/` stays
 * independent of `tools/`. Implementations must not throw for expected
 * failures — return `{isError: true}` so the model can recover.
 *
 * A two-parameter implementation (`(name, input) => ...`) satisfies this type;
 * the third argument exists because only the engine holds the session's
 * cwd/permissions/abort signal, which the runtime needs to build a ToolContext.
 */
export type RunToolFn = (
  name: string,
  input: unknown,
  invocation: ToolInvocation,
) => Promise<ToolResult>;

/** Minimal `fetch` shape — Node 22 global by default, replaceable in tests. */
export type FetchLike = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

/**
 * A conversation message handed to a summarizer, stripped of wire specifics so
 * an injected implementation never has to know the OpenAI schema.
 */
export interface CompactionMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** Flattened text. Image parts render as `[image image/png]`. */
  text: string;
  /** Present on assistant messages that requested tools. */
  toolCalls?: Array<{ id: string; name: string; arguments: string }>;
  /** Present on `tool` messages. */
  toolName?: string;
  toolCallId?: string;
}

export interface SummarizeRequest {
  /** The model whose window we are compacting into. */
  model: ResolvedModel;
  /** The head being dropped from the live prefix, oldest first. */
  messages: CompactionMessage[];
  /** The block produced by the previous compaction, when there was one. */
  previousSummary?: string;
  /** Estimated size of `messages`, in tokens. */
  approxTokens: number;
  /** Aborted when the session is interrupted or disposed. */
  signal: AbortSignal;
}

export interface SummarizeResult {
  summary: string;
  /** Reported so the summarization call is metered and charged like any other. */
  usage?: TurnUsage;
}

/**
 * Produce the compaction summary. Injectable so tests never touch the network;
 * the default implementation is a single non-streaming call to the same model,
 * which is cheap and keeps the summary in the session's own voice.
 */
export type SummarizeFn = (
  req: SummarizeRequest,
) => Promise<string | SummarizeResult>;

/**
 * Context-management tuning. Every fraction is of `model.contextLength`.
 *
 * The defaults are deliberately conservative: compaction resets a prompt cache
 * that runs at ~97% hit rate, so a pass that reclaims little is a net loss.
 */
export interface ContextOptions {
  /** Master switch. Default true. Disabled sessions never rewrite history. */
  enabled?: boolean;
  /** Threshold compaction fires at or above this fraction. Default 0.8. */
  compactAtFraction?: number;
  /** Microcompaction is considered at or above this fraction. Default 0.6. */
  microcompactAtFraction?: number;
  /** Target size of the verbatim tail kept by a compaction. Default 0.3. */
  tailFraction?: number;
  /** Never keep more than this much verbatim when a budget tail would. Default 0.5. */
  maxTailFraction?: number;
  /**
   * A pass must reclaim at least this fraction of the window to run at all —
   * this is what keeps compaction rare and large-stepped. Default 0.05.
   */
  minReclaimFraction?: number;
  /** Most recent tool results never truncated by microcompaction. Default 3. */
  keepRecentToolResults?: number;
  /** User turns kept verbatim by threshold compaction when affordable. Default 2. */
  keepRecentTurns?: number;
  /** Hard floor on verbatim messages kept by threshold compaction. Default 8. */
  keepRecentMessages?: number;
  /** Tool results shorter than this are never worth truncating. Default 2000. */
  minToolResultChars?: number;
  /** Characters per token for size estimation, before calibration. Default 4. */
  charsPerToken?: number;
  /** Window to assume when the catalog has no `contextLength`. Default: none. */
  fallbackContextLength?: number;
  /** Compact and retry once when the provider reports an overflow. Default true. */
  compactOnOverflow?: boolean;
  /** Summary generator. Default: one non-streaming call to the same model. */
  summarize?: SummarizeFn;
  /** `max_tokens` for the default summarizer. Default 1024. */
  summaryMaxTokens?: number;
  /** Transcript budget handed to the default summarizer. Default 60000 chars. */
  summaryInputMaxChars?: number;
}

/**
 * A prior turn's message, restored from the transcript store on resume.
 *
 * Structurally mirrors `session/store.ts`'s exported `OpenRouterMessage`
 * (minus its leading system entry — system context is always reassembled
 * fresh, never replayed) — kept as a local copy rather than an import so
 * `engines/` never depends on `session/`, the same reasoning that makes
 * `runTool` injected instead of imported from `tools/`.
 */
export type HistoryContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface HistoryToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type HistoryMessage =
  | { role: "user"; content: string | HistoryContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: HistoryToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export interface OpenRouterEngineDeps {
  /** Tool executor. Required — a session without it cannot run tools. */
  runTool: RunToolFn;
  /** Env var holding the API key, from `config.openrouter.apiKeyEnv`. */
  apiKeyEnv: string;
  /**
   * Rehydrate a resumed session's prior conversation. Called once, at
   * `startSession`, with `opts.resumeFrom.sessionId`, whenever `resumeFrom`
   * is set. The returned messages are spliced in right after the system
   * message and before the new user turn — after that point the array stays
   * strictly append-only, same as a fresh session, so prompt caching still
   * works.
   *
   * Injected rather than calling `session/store.ts`'s `rebuildMessages`
   * directly, again to keep `engines/` free of a `session/` dependency; the
   * composition root wires `loadHistory: (id) => rebuildMessages(id)`.
   *
   * Omitted, or a rejected promise, means the resumed session starts with
   * empty history — the on-disk transcript is unaffected either way, only
   * what gets re-sent to the model. A rejection is logged and swallowed
   * rather than failing the session.
   */
  loadHistory?: (sessionId: string) => Promise<HistoryMessage[]>;
  /** Default `https://openrouter.ai/api/v1`. */
  baseUrl?: string;
  /** Sent as `HTTP-Referer` / `X-Title` when set. Constant per session. */
  appUrl?: string;
  appTitle?: string;
  /** Overrides for tests. */
  fetchImpl?: FetchLike;
  env?: Record<string, string | undefined>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  newSessionId?: () => string;
  /** Total HTTP attempts per turn, including the first. Default 3. */
  maxAttempts?: number;
  /** Base backoff in ms. Default 1000. */
  retryBaseMs?: number;
  /** Safety cap on tool-call round-trips within one `send()`. Default 100. */
  maxIterations?: number;
  /** Compaction tuning (SPEC §6.3). Defaults are applied per field. */
  context?: ContextOptions;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_MS = 1000;
const DEFAULT_MAX_ITERATIONS = 100;
const MAX_BACKOFF_MS = 30_000;
/** Consecutive turns with unparseable tool arguments before giving up. */
const MAX_CONSECUTIVE_PARSE_FAILURES = 3;

/** Marks the synthetic message that carries a compaction summary. */
const SUMMARY_MARKER =
  "[conversation summary — earlier turns were compacted to fit the context window]";
/** Per-message cap when rendering the head for the summarizer. */
const SUMMARY_MESSAGE_MAX_CHARS = 4000;
/** A head smaller than this fraction of the window is not worth a cache reset. */
const MIN_HEAD_FRACTION = 0.15;
/** Message growth required before repeating a "cannot compact" warning. */
const STALL_WARN_INTERVAL = 8;

const CONTEXT_DEFAULTS = {
  enabled: true,
  compactAtFraction: 0.8,
  microcompactAtFraction: 0.6,
  tailFraction: 0.3,
  maxTailFraction: 0.5,
  minReclaimFraction: 0.05,
  keepRecentToolResults: 3,
  keepRecentTurns: 2,
  keepRecentMessages: 8,
  minToolResultChars: 2000,
  charsPerToken: 4,
  compactOnOverflow: true,
  summaryMaxTokens: 1024,
  summaryInputMaxChars: 60_000,
} as const;

interface ResolvedContextOptions {
  enabled: boolean;
  compactAtFraction: number;
  microcompactAtFraction: number;
  tailFraction: number;
  maxTailFraction: number;
  minReclaimFraction: number;
  keepRecentToolResults: number;
  keepRecentTurns: number;
  keepRecentMessages: number;
  minToolResultChars: number;
  charsPerToken: number;
  compactOnOverflow: boolean;
  summaryMaxTokens: number;
  summaryInputMaxChars: number;
  fallbackContextLength: number | undefined;
  summarize: SummarizeFn | undefined;
}

function resolveContextOptions(raw: ContextOptions | undefined): ResolvedContextOptions {
  const o = raw ?? {};
  return {
    enabled: o.enabled ?? CONTEXT_DEFAULTS.enabled,
    compactAtFraction: positive(o.compactAtFraction, CONTEXT_DEFAULTS.compactAtFraction),
    microcompactAtFraction: positive(
      o.microcompactAtFraction,
      CONTEXT_DEFAULTS.microcompactAtFraction,
    ),
    tailFraction: positive(o.tailFraction, CONTEXT_DEFAULTS.tailFraction),
    maxTailFraction: positive(o.maxTailFraction, CONTEXT_DEFAULTS.maxTailFraction),
    minReclaimFraction: nonNegative(
      o.minReclaimFraction,
      CONTEXT_DEFAULTS.minReclaimFraction,
    ),
    keepRecentToolResults: nonNegativeInt(
      o.keepRecentToolResults,
      CONTEXT_DEFAULTS.keepRecentToolResults,
    ),
    keepRecentTurns: nonNegativeInt(o.keepRecentTurns, CONTEXT_DEFAULTS.keepRecentTurns),
    keepRecentMessages: nonNegativeInt(
      o.keepRecentMessages,
      CONTEXT_DEFAULTS.keepRecentMessages,
    ),
    minToolResultChars: nonNegativeInt(
      o.minToolResultChars,
      CONTEXT_DEFAULTS.minToolResultChars,
    ),
    charsPerToken: positive(o.charsPerToken, CONTEXT_DEFAULTS.charsPerToken),
    compactOnOverflow: o.compactOnOverflow ?? CONTEXT_DEFAULTS.compactOnOverflow,
    summaryMaxTokens: nonNegativeInt(o.summaryMaxTokens, CONTEXT_DEFAULTS.summaryMaxTokens),
    summaryInputMaxChars: nonNegativeInt(
      o.summaryInputMaxChars,
      CONTEXT_DEFAULTS.summaryInputMaxChars,
    ),
    fallbackContextLength:
      typeof o.fallbackContextLength === "number" && o.fallbackContextLength > 0
        ? o.fallbackContextLength
        : undefined,
    summarize: o.summarize,
  };
}

function positive(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegative(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

// ─────────────────────────────────────────────────────────────────────────────
// Wire types (OpenAI-compatible)
// ─────────────────────────────────────────────────────────────────────────────

interface WireFunctionTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type WireContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type WireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | WireContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: WireToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

interface WireToolCallDelta {
  index?: number;
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface WireDelta {
  role?: string;
  content?: string | null;
  reasoning?: string | null;
  reasoning_content?: string | null;
  tool_calls?: WireToolCallDelta[];
}

interface WireChoice {
  index?: number;
  delta?: WireDelta;
  finish_reason?: string | null;
  native_finish_reason?: string | null;
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
}

interface WireStreamChunk {
  id?: string;
  choices?: WireChoice[];
  usage?: WireUsage | null;
  error?: { message?: string; code?: number | string; metadata?: unknown } | null;
}

/** Non-streaming completion — used only by the default summarizer. */
interface WireCompletion {
  choices?: Array<{ message?: { content?: string | null } | null } | null>;
  usage?: WireUsage | null;
  error?: { message?: string; code?: number | string } | null;
}

/** Narrowed wire message variants, for the compaction paths. */
type WireToolMessage = Extract<WireMessage, { role: "tool" }>;

// ─────────────────────────────────────────────────────────────────────────────
// Internal turn model
// ─────────────────────────────────────────────────────────────────────────────

/** A tool call after stream assembly; `ok` distinguishes parsed from malformed. */
type AssembledCall =
  | { ok: true; id: string; name: string; rawArguments: string; input: unknown }
  | { ok: false; id: string; name: string; rawArguments: string; parseError: string };

interface TurnOutcome {
  kind: "ok" | "aborted" | "error";
  /** Assistant text emitted this turn. */
  text: string;
  toolCalls: AssembledCall[];
  finishReason?: string;
  usage?: TurnUsage;
  error?: HarnessError;
}

// ─────────────────────────────────────────────────────────────────────────────
// Engine
// ─────────────────────────────────────────────────────────────────────────────

class OpenRouterEngine implements Engine {
  readonly id: EngineId = "openrouter";

  constructor(private readonly deps: OpenRouterEngineDeps) {}

  async startSession(opts: SessionOpts): Promise<AgentSession> {
    // Never validate credentials here: a missing key must surface as an `auth`
    // event on send(), not as a construction failure.
    const history = await loadResumeHistory(this.deps, opts);
    return new OpenRouterSession(this.deps, opts, history);
  }
}

/**
 * Best-effort rehydration for a resumed session. Never throws: a failure to
 * load prior history must not block the session from starting, it just means
 * the model starts cold (the same behavior as before this existed).
 */
async function loadResumeHistory(
  deps: OpenRouterEngineDeps,
  opts: SessionOpts,
): Promise<HistoryMessage[]> {
  if (!opts.resumeFrom || !deps.loadHistory) return [];
  try {
    return await deps.loadHistory(opts.resumeFrom.sessionId);
  } catch (err) {
    console.warn(
      `[braid] openrouter: could not rehydrate history for resumed session ` +
        `${opts.resumeFrom.sessionId} (${describe(err)}); continuing with empty history`,
    );
    return [];
  }
}

/** Build the OpenRouter engine. Cheap and side-effect free. */
export function createOpenRouterEngine(deps: OpenRouterEngineDeps): Engine {
  return new OpenRouterEngine(deps);
}

// ─────────────────────────────────────────────────────────────────────────────
// Session
// ─────────────────────────────────────────────────────────────────────────────

class OpenRouterSession implements AgentSession {
  readonly ref: SessionRef;
  readonly model: ResolvedModel;

  /**
   * Append-only. Index 0 is the byte-stable system message. On a resumed
   * session, rehydrated history (see `OpenRouterEngineDeps.loadHistory`)
   * immediately follows it, before any live turn — everything after that
   * point is pushed once and never reordered or rewritten (compaction
   * excepted, see the file-level doc comment).
   */
  private readonly messages: WireMessage[] = [];
  /** Serialized once, reused by reference on every request. */
  private readonly toolsPayload: WireFunctionTool[] | undefined;
  private readonly toolsByName: Map<string, ToolDefinition>;
  private readonly url: string;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly maxIterations: number;
  private readonly ctx: ResolvedContextOptions;

  private controller: AbortController | undefined;
  private disposed = false;

  // ── context-management state ──────────────────────────────────────────────
  /** Memoized `sum(approxChars(message))`; invalidated by any rewrite. */
  private charTotal = 0;
  private charCounted = 0;
  /** Measured (prompt_tokens - chars/cpt): system + tools + tokenizer drift. */
  private overheadTokens = 0;
  /** Tool results already replaced by a truncation line — never redone. */
  private readonly truncatedResults = new WeakSet<WireToolMessage>();
  /** Body of the current summary block, when the session has been compacted. */
  private summaryText: string | undefined;
  /** Message count at the last "nothing left to compact" warning. */
  private stallWarnedAt = -1;

  constructor(
    private readonly deps: OpenRouterEngineDeps,
    private readonly opts: SessionOpts,
    resumedHistory: HistoryMessage[] = [],
  ) {
    this.model = opts.model;
    this.ref = opts.resumeFrom ?? {
      sessionId: (deps.newSessionId ?? randomUUID)(),
      projectHash: hashProject(opts.cwd),
    };

    this.messages.push({ role: "system", content: opts.system });
    // Append-only from here on: this is the one-time seed, not a live rewrite.
    for (const msg of resumedHistory) this.messages.push(msg);

    this.toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
    this.toolsPayload =
      opts.tools.length > 0
        ? opts.tools.map((t) => ({
            type: "function" as const,
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          }))
        : undefined;

    const base = (deps.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.url = `${base}/chat/completions`;
    this.maxAttempts = Math.max(1, deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
    this.retryBaseMs = deps.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.maxIterations = Math.max(1, deps.maxIterations ?? DEFAULT_MAX_ITERATIONS);
    this.ctx = resolveContextOptions(deps.context);
  }

  // ── public API ────────────────────────────────────────────────────────────

  async *send(input: UserInput): AsyncIterable<AgentEvent> {
    if (this.disposed) {
      yield errorEvent({
        code: "internal",
        message: "session has been disposed",
        retryable: false,
      });
      yield { type: "done", stopReason: "error", text: "" };
      return;
    }

    const apiKey = this.apiKey();
    if (!apiKey) {
      yield errorEvent({
        code: "auth",
        message:
          `OpenRouter API key not found: environment variable ` +
          `${this.deps.apiKeyEnv} is unset or empty.`,
        retryable: false,
      });
      yield { type: "done", stopReason: "error", text: "" };
      return;
    }

    // Append-only: the user turn goes on the end, nothing above it moves.
    this.messages.push(toUserMessage(input));

    const controller = new AbortController();
    this.controller = controller;
    const unlink = linkSignal(this.opts.abortSignal, controller);
    const signal = controller.signal;

    let text = "";
    let parseFailures = 0;
    let overflowCompacted = false;

    try {
      for (let iteration = 0; iteration < this.maxIterations; iteration++) {
        if (signal.aborted) {
          yield { type: "done", stopReason: "interrupted", text };
          return;
        }

        // The only sanctioned prefix rewrite. Runs between turns, where no
        // assistant tool_calls message is waiting for its results.
        if (yield* this.manageContext(apiKey, signal)) {
          yield { type: "done", stopReason: "budget_exhausted", text };
          return;
        }

        const turn = yield* this.runTurn(apiKey, signal);
        text += turn.text;

        if (turn.usage) yield { type: "usage", usage: turn.usage };

        if (turn.kind === "aborted") {
          // Keep history valid: partial text only, never a dangling tool_calls
          // message whose results were never produced.
          if (turn.text.length > 0) {
            this.messages.push({ role: "assistant", content: turn.text });
          }
          yield { type: "done", stopReason: "interrupted", text };
          return;
        }

        if (turn.kind === "error") {
          const err = turn.error ?? {
            code: "internal" as const,
            message: "unknown engine failure",
            retryable: false,
          };

          // The provider says the prompt no longer fits. That is precisely the
          // signal compaction exists for, so spend one forced pass and retry —
          // but only once per send(), and only when the failed turn produced no
          // text (retrying after partial output would duplicate it).
          if (
            err.code === "context_overflow" &&
            this.ctx.enabled &&
            this.ctx.compactOnOverflow &&
            !overflowCompacted &&
            turn.text.length === 0
          ) {
            overflowCompacted = true;
            yield {
              type: "notice",
              level: "warn",
              message:
                "provider rejected the prompt as too long for the context " +
                "window; compacting the conversation and retrying once",
            };
            // Without catalog metadata, treat the current size as the window:
            // we have just been told empirically that it does not fit.
            const window = this.contextWindow() ?? this.estimateTokens();
            const outcome = yield* this.compact(apiKey, window, signal, true);
            if (outcome.budgetExhausted) {
              yield { type: "done", stopReason: "budget_exhausted", text };
              return;
            }
            if (outcome.compacted) continue;
          }

          yield errorEvent(err);
          yield { type: "done", stopReason: "error", text };
          return;
        }

        this.messages.push(assistantMessage(turn));

        if (this.opts.budget && turn.usage?.costUsd !== undefined) {
          const withinBudget = this.opts.budget.charge(turn.usage.costUsd);
          if (!withinBudget) {
            yield { type: "done", stopReason: "budget_exhausted", text };
            return;
          }
        }

        if (turn.toolCalls.length === 0) {
          yield { type: "done", stopReason: stopReasonFor(turn.finishReason), text };
          return;
        }

        let malformed = false;
        for (const call of turn.toolCalls) {
          if (signal.aborted) {
            yield { type: "done", stopReason: "interrupted", text };
            return;
          }

          if (!call.ok) {
            malformed = true;
            yield {
              type: "notice",
              level: "warn",
              message:
                `tool call "${call.name}" had unparseable arguments ` +
                `(${call.parseError}); asking the model to retry`,
            };
            // The repair round-trip. Every tool_call id must get exactly one
            // tool message back or the next request is malformed.
            this.messages.push({
              role: "tool",
              tool_call_id: call.id,
              name: call.name,
              content: repairPrompt(call.name, call.parseError, call.rawArguments),
            });
            continue;
          }

          yield { type: "tool_call", id: call.id, name: call.name, input: call.input };
          const result = await this.executeTool(call.id, call.name, call.input, signal);
          yield {
            type: "tool_result",
            id: call.id,
            name: call.name,
            output: result.output,
            isError: result.isError,
          };
          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.name,
            content: wrapToolResult(call.name, result.output, result.isError),
          });
        }

        if (malformed) {
          parseFailures += 1;
          if (parseFailures >= MAX_CONSECUTIVE_PARSE_FAILURES) {
            yield errorEvent({
              code: "protocol",
              message:
                `model produced unparseable tool arguments on ` +
                `${MAX_CONSECUTIVE_PARSE_FAILURES} consecutive turns; giving up`,
              retryable: false,
            });
            yield { type: "done", stopReason: "error", text };
            return;
          }
        } else {
          parseFailures = 0;
        }
      }

      yield errorEvent({
        code: "internal",
        message: `tool-call loop exceeded ${this.maxIterations} iterations`,
        retryable: false,
      });
      yield { type: "done", stopReason: "error", text };
    } catch (err) {
      // Belt and braces: send() is contractually non-throwing.
      if (isAbort(err, signal)) {
        yield { type: "done", stopReason: "interrupted", text };
        return;
      }
      yield errorEvent({
        code: "internal",
        message: `openrouter engine failure: ${describe(err)}`,
        retryable: false,
        cause: err,
      });
      yield { type: "done", stopReason: "error", text };
    } finally {
      unlink();
      this.controller = undefined;
    }
  }

  async interrupt(): Promise<void> {
    this.controller?.abort(new Error("interrupted"));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.controller?.abort(new Error("disposed"));
    this.controller = undefined;
  }

  // ── request construction ──────────────────────────────────────────────────

  private apiKey(): string | undefined {
    const env = this.deps.env ?? process.env;
    const raw = env[this.deps.apiKeyEnv];
    return raw && raw.length > 0 ? raw : undefined;
  }

  /**
   * `model.params` is spread first so provider passthrough (reasoning,
   * temperature, provider routing) cannot clobber the fields the loop depends
   * on. Key order is therefore identical on every request of the session.
   */
  private buildBody(): Record<string, unknown> {
    const body: Record<string, unknown> = {
      ...this.model.params,
      model: this.model.id,
      messages: this.messages,
      stream: true,
      usage: { include: true },
    };
    if (this.toolsPayload) {
      body["tools"] = this.toolsPayload;
      body["tool_choice"] = "auto";
    }
    return body;
  }

  private headers(apiKey: string): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    };
    if (this.deps.appUrl) headers["HTTP-Referer"] = this.deps.appUrl;
    if (this.deps.appTitle) headers["X-Title"] = this.deps.appTitle;
    return headers;
  }

  private fetch(input: string, init: RequestInit): Promise<Response> {
    // Resolved lazily so a test can swap globalThis.fetch after construction.
    const impl = this.deps.fetchImpl ?? ((u: string, i: RequestInit) => globalThis.fetch(u, i));
    return impl(input, init);
  }

  // ── one turn: request (+retries) then stream ──────────────────────────────

  private async *runTurn(
    apiKey: string,
    signal: AbortSignal,
  ): AsyncGenerator<AgentEvent, TurnOutcome, unknown> {
    const payload = JSON.stringify(this.buildBody());
    const headers = this.headers(apiKey);
    // Snapshot for size calibration: this is exactly what `prompt_tokens` will
    // describe (modulo the system+tools overhead, which is what we solve for).
    const charsAtRequest = this.messageChars();

    let response: Response | undefined;

    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (signal.aborted) return aborted("");
      const isLast = attempt === this.maxAttempts - 1;

      let res: Response;
      try {
        res = await this.fetch(this.url, {
          method: "POST",
          headers,
          body: payload,
          signal,
        });
      } catch (err) {
        if (isAbort(err, signal)) return aborted("");
        const harness: HarnessError = {
          code: "model_unavailable",
          message: `request to OpenRouter failed: ${describe(err)}`,
          retryable: true,
          cause: err,
        };
        if (isLast) return failed(harness);
        yield retryNotice(attempt, this.maxAttempts, describe(err));
        await this.backoff(attempt, undefined, signal);
        continue;
      }

      if (res.ok) {
        response = res;
        break;
      }

      const detail = await safeText(res);
      const harness = httpError(res.status, detail);
      if (!harness.retryable || isLast) return failed(harness);

      yield retryNotice(attempt, this.maxAttempts, `HTTP ${res.status}`);
      await this.backoff(attempt, res.headers.get("retry-after"), signal);
    }

    if (!response) {
      return failed({
        code: "internal",
        message: "no response from OpenRouter after retries",
        retryable: true,
      });
    }

    const body = response.body;
    if (!body) {
      return failed({
        code: "protocol",
        message: "OpenRouter returned an empty response body",
        retryable: true,
      });
    }

    const calls = new ToolCallAccumulator();
    let text = "";
    let finishReason: string | undefined;
    let usage: WireUsage | undefined;
    let streamError: HarnessError | undefined;

    try {
      for await (const line of readSseLines(body, signal)) {
        if (line.length === 0) continue;
        // ": OPENROUTER PROCESSING" and friends are SSE comments.
        if (line.startsWith(":")) continue;
        if (!line.startsWith("data:")) continue;

        const data = line.slice("data:".length).trim();
        if (data.length === 0) continue;
        if (data === "[DONE]") break;

        let chunk: WireStreamChunk;
        try {
          chunk = JSON.parse(data) as WireStreamChunk;
        } catch {
          // A single unparseable frame is not worth killing the turn over.
          continue;
        }

        if (chunk.error) {
          streamError = providerError(chunk.error);
          break;
        }
        if (chunk.usage) usage = chunk.usage;

        const choice = chunk.choices?.[0];
        if (!choice) continue;

        const delta = choice.delta;
        if (delta) {
          const reasoning =
            typeof delta.reasoning === "string"
              ? delta.reasoning
              : typeof delta.reasoning_content === "string"
                ? delta.reasoning_content
                : undefined;
          if (reasoning && reasoning.length > 0) {
            yield { type: "thinking_delta", text: reasoning };
          }
          if (typeof delta.content === "string" && delta.content.length > 0) {
            text += delta.content;
            yield { type: "text_delta", text: delta.content };
          }
          if (delta.tool_calls) calls.push(delta.tool_calls);
        }

        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    } catch (err) {
      if (isAbort(err, signal)) return aborted(text);
      return {
        kind: "error",
        text,
        toolCalls: [],
        error: {
          code: "protocol",
          message: `OpenRouter stream failed: ${describe(err)}`,
          retryable: true,
          cause: err,
        },
      };
    }

    if (signal.aborted) return aborted(text);

    if (usage) this.observePromptTokens(usage.prompt_tokens, charsAtRequest);
    const turnUsage = usage ? this.toTurnUsage(usage) : undefined;

    if (streamError) {
      return { kind: "error", text, toolCalls: [], error: streamError, usage: turnUsage };
    }

    return {
      kind: "ok",
      text,
      toolCalls: calls.finalize(),
      finishReason,
      usage: turnUsage,
    };
  }

  private toTurnUsage(raw: WireUsage): TurnUsage {
    const tokensIn = numberOr(raw.prompt_tokens, 0);
    const tokensOut = numberOr(raw.completion_tokens, 0);
    const tokensCached = numberOr(raw.prompt_tokens_details?.cached_tokens, 0);
    const usage: TurnUsage = { tokensIn, tokensOut, tokensCached };
    const cost = computeCost(
      this.model.pricing,
      tokensIn,
      tokensOut,
      tokensCached,
      raw.cost,
    );
    if (cost !== undefined) usage.costUsd = cost;
    return usage;
  }

  // ── context management (SPEC §6.3) ────────────────────────────────────────

  /** The window we are managing against, or undefined when it is unknown. */
  private contextWindow(): number | undefined {
    const window = this.model.contextLength ?? this.ctx.fallbackContextLength;
    return typeof window === "number" && Number.isFinite(window) && window > 0
      ? window
      : undefined;
  }

  /** Total characters across the live message array, memoized incrementally. */
  private messageChars(): number {
    for (let i = this.charCounted; i < this.messages.length; i++) {
      this.charTotal += approxChars(this.messages[i]!);
    }
    this.charCounted = this.messages.length;
    return this.charTotal;
  }

  /** Called after any rewrite of the message array. */
  private invalidateCharCache(): void {
    this.charTotal = 0;
    this.charCounted = 0;
  }

  /**
   * Estimated prompt size in tokens.
   *
   * `chars / charsPerToken` covers the messages; `overheadTokens` is the signed
   * correction that reproduces the provider's last reported `prompt_tokens` at
   * the size it was measured. It is positive when the system message and the
   * serialized tool list outweigh the ratio's error, and negative when the JSON
   * scaffolding this proxy counts (quotes, role keys, escaped newlines) inflates
   * it — which is the common case for prose-heavy turns. Either way the estimate
   * re-anchors to ground truth every turn instead of drifting.
   *
   * The floor bounds how far a stale negative correction can under-report right
   * after a compaction, when the character count drops out from under it.
   */
  private estimateTokens(): number {
    const raw = Math.ceil(this.messageChars() / this.ctx.charsPerToken);
    return Math.max(Math.ceil(raw / 2), raw + this.overheadTokens);
  }

  private observePromptTokens(
    promptTokens: number | undefined,
    charsAtRequest: number,
  ): void {
    if (typeof promptTokens !== "number" || !Number.isFinite(promptTokens)) return;
    if (promptTokens <= 0) return;
    const fromChars = Math.ceil(charsAtRequest / this.ctx.charsPerToken);
    this.overheadTokens = Math.round(promptTokens - fromChars);
  }

  /**
   * Microcompact, then threshold-compact, if either is warranted. Returns true
   * when the summarizer's own spend exhausted the budget.
   */
  private async *manageContext(
    apiKey: string,
    signal: AbortSignal,
  ): AsyncGenerator<AgentEvent, boolean, unknown> {
    if (!this.ctx.enabled) return false;
    const window = this.contextWindow();
    if (window === undefined) return false;

    const trigger =
      Math.min(this.ctx.microcompactAtFraction, this.ctx.compactAtFraction) * window;
    if (this.estimateTokens() < trigger) return false;

    if (this.estimateTokens() >= this.ctx.microcompactAtFraction * window) {
      yield* this.microcompact(window);
    }
    if (this.estimateTokens() < this.ctx.compactAtFraction * window) return false;

    const outcome = yield* this.compact(apiKey, window, signal, false);
    return outcome.budgetExhausted;
  }

  /**
   * Replace old tool *results* with a one-line summary of what they contained.
   * The tool call itself stays, so the model still knows what it asked for. The
   * most recent `keepRecentToolResults` results are untouchable — the model is
   * usually still reasoning about them.
   *
   * Every eligible result is truncated in a single pass: the cache reset costs
   * the same whether we truncate one result or forty, so we take the big step.
   */
  private async *microcompact(window: number): AsyncGenerator<AgentEvent, boolean, unknown> {
    const before = this.estimateTokens();

    const toolMessages: WireToolMessage[] = [];
    for (let i = 1; i < this.messages.length; i++) {
      const msg = this.messages[i]!;
      if (msg.role === "tool") toolMessages.push(msg);
    }
    const eligible = toolMessages.slice(
      0,
      Math.max(0, toolMessages.length - this.ctx.keepRecentToolResults),
    );

    const targets: Array<{ msg: WireToolMessage; replacement: string }> = [];
    let reclaimedChars = 0;
    for (const msg of eligible) {
      if (this.truncatedResults.has(msg)) continue;
      // Summarize the inner result, not the trust-marked wrapper we put
      // around it: the "begins …" preview should name the first line of the
      // actual output, and eligibility/reclaim should measure real content.
      // The summary line itself is engine-generated, so it is not wrapped.
      const content = unwrapToolResult(msg.content);
      if (content.length < this.ctx.minToolResultChars) continue;
      const replacement = truncationSummary(msg.name, content);
      if (replacement.length >= content.length) continue;
      reclaimedChars += content.length - replacement.length;
      targets.push({ msg, replacement });
    }

    const reclaimedTokens = Math.floor(reclaimedChars / this.ctx.charsPerToken);
    if (targets.length === 0) return false;
    // Too small a win to justify resetting a warm prompt cache.
    if (reclaimedTokens < this.ctx.minReclaimFraction * window) return false;

    for (const target of targets) {
      target.msg.content = target.replacement;
      this.truncatedResults.add(target.msg);
    }
    this.invalidateCharCache();
    const after = this.estimateTokens();

    yield {
      type: "notice",
      level: "info",
      message:
        `microcompaction: truncated ${targets.length} old tool ` +
        `${targets.length === 1 ? "result" : "results"}, reclaiming ` +
        `~${formatTokens(Math.max(0, before - after))} tokens ` +
        `(${percent(before, window)} → ${percent(after, window)} of the ` +
        `${formatTokens(window)}-token window); the prompt cache prefix resets ` +
        `on the next request`,
    };
    return true;
  }

  /**
   * Summarize the head of the conversation into one block and keep the tail
   * verbatim. `forced` skips the "is it worth a cache reset" size check that a
   * threshold-driven pass applies — an overflow has already proved it is.
   */
  private async *compact(
    apiKey: string,
    window: number,
    signal: AbortSignal,
    forced: boolean,
  ): AsyncGenerator<AgentEvent, { compacted: boolean; budgetExhausted: boolean }, unknown> {
    const before = this.estimateTokens();
    const headStart = this.summaryText === undefined ? 1 : 2;
    const split = this.chooseSplit(window, headStart, forced);

    if (split < 0) {
      if (
        this.stallWarnedAt < 0 ||
        this.messages.length >= this.stallWarnedAt + STALL_WARN_INTERVAL
      ) {
        this.stallWarnedAt = this.messages.length;
        yield {
          type: "notice",
          level: "warn",
          message:
            `context is at ${percent(before, window)} of the ` +
            `${formatTokens(window)}-token window but the recent turns alone ` +
            `fill it — there is nothing older left to compact`,
        };
      }
      return { compacted: false, budgetExhausted: false };
    }

    const head = this.messages.slice(headStart, split).map(toCompactionMessage);
    const headTokens = Math.ceil(
      this.rangeChars(headStart, split) / this.ctx.charsPerToken,
    );
    const previousSummary = this.summaryText;

    let summary = "";
    let usage: TurnUsage | undefined;
    try {
      const request: SummarizeRequest = {
        model: this.model,
        messages: head,
        approxTokens: headTokens,
        signal,
      };
      if (previousSummary !== undefined) request.previousSummary = previousSummary;
      const summarize = this.ctx.summarize ?? ((r) => this.defaultSummarize(apiKey, r));
      const result = await summarize(request);
      if (typeof result === "string") {
        summary = result;
      } else {
        summary = result.summary;
        usage = result.usage;
      }
    } catch (err) {
      if (isAbort(err, signal)) return { compacted: false, budgetExhausted: false };
      yield {
        type: "notice",
        level: "warn",
        message:
          `compaction summary could not be generated (${describe(err)}); ` +
          `falling back to a mechanical outline of the dropped turns`,
      };
    }

    if (summary.trim().length === 0) summary = heuristicSummary(head, previousSummary);

    // The one rewrite. Index 0 (system) is never touched.
    const summaryMessage: WireMessage = {
      role: "user",
      content: `${SUMMARY_MARKER}\n${summary.trim()}`,
    };
    const dropped = split - headStart;
    this.messages.splice(1, split - 1, summaryMessage);
    this.summaryText = summary.trim();
    this.stallWarnedAt = -1;
    this.invalidateCharCache();
    const after = this.estimateTokens();

    let budgetExhausted = false;
    if (usage) {
      yield { type: "usage", usage };
      if (this.opts.budget && usage.costUsd !== undefined) {
        budgetExhausted = !this.opts.budget.charge(usage.costUsd);
      }
    }

    yield {
      type: "notice",
      level: "info",
      message:
        `compacted conversation: summarized ${dropped} ` +
        `${dropped === 1 ? "message" : "messages"} into ~` +
        `${formatTokens(messageTokens(summaryMessage, this.ctx.charsPerToken))} tokens, ` +
        `keeping the last ${this.messages.length - 2} verbatim ` +
        `(${percent(before, window)} → ${percent(after, window)} of the ` +
        `${formatTokens(window)}-token window); the prompt cache resets from ` +
        `this point`,
    };

    return { compacted: true, budgetExhausted };
  }

  /**
   * Index of the first message kept verbatim, or -1 when compaction would not
   * pay for itself. The tail always starts on a `user` or `assistant` message:
   * a `tool` message separated from the call that produced it is a malformed
   * request, not a smaller one.
   */
  private chooseSplit(window: number, headStart: number, forced: boolean): number {
    const n = this.messages.length;
    if (n <= headStart) return -1;

    // Walk back from the newest message until the tail budget is met.
    const tailBudget = this.ctx.tailFraction * window;
    let acc = 0;
    let byBudget = headStart;
    for (let i = n - 1; i >= headStart; i--) {
      acc += approxChars(this.messages[i]!) / this.ctx.charsPerToken;
      byBudget = i;
      if (acc >= tailBudget) break;
    }

    // Floors: a minimum number of messages, and the last few user turns.
    const byMessages = Math.max(headStart, n - this.ctx.keepRecentMessages);
    let byTurns = headStart;
    if (this.ctx.keepRecentTurns > 0) {
      const userIndices: number[] = [];
      for (let i = headStart; i < n; i++) {
        if (this.messages[i]!.role === "user") userIndices.push(i);
      }
      byTurns =
        userIndices.length >= this.ctx.keepRecentTurns
          ? userIndices[userIndices.length - this.ctx.keepRecentTurns]!
          : headStart;
    }

    // A forced pass ignores the turn floor: the provider has already told us
    // the prompt does not fit, so "keep the last N turns" is not affordable.
    let split = forced
      ? Math.min(byBudget, byMessages)
      : Math.min(byBudget, byMessages, byTurns);
    // Honouring the turn floor must not blow past the hard tail cap either.
    const capChars = this.ctx.maxTailFraction * window * this.ctx.charsPerToken;
    if (this.rangeChars(split, n) > capChars) split = Math.min(byBudget, byMessages);

    while (split < n && this.messages[split]!.role === "tool") split++;
    if (split >= n || split <= headStart) return -1;

    if (!forced) {
      const headTokens = this.rangeChars(headStart, split) / this.ctx.charsPerToken;
      if (headTokens < MIN_HEAD_FRACTION * window) return -1;
    }
    return split;
  }

  private rangeChars(from: number, to: number): number {
    let total = 0;
    for (let i = from; i < to; i++) total += approxChars(this.messages[i]!);
    return total;
  }

  /**
   * Default summarizer: one non-streaming call to the same model. Cheap
   * (hundreds of output tokens), in-conversation, and it keeps the summary in
   * the vocabulary the session has been using. Failures throw and the caller
   * falls back to a mechanical outline — compaction must never be blocked by a
   * flaky summarization call.
   */
  private async defaultSummarize(
    apiKey: string,
    req: SummarizeRequest,
  ): Promise<SummarizeResult> {
    const transcript = renderTranscript(req.messages, this.ctx.summaryInputMaxChars);
    const userContent =
      req.previousSummary === undefined
        ? `Conversation to summarize:\n\n${transcript}`
        : `Summary of even earlier turns (fold this in, do not lose it):\n\n` +
          `${req.previousSummary}\n\nConversation to summarize:\n\n${transcript}`;

    const body: Record<string, unknown> = {
      ...this.model.params,
      model: this.model.id,
      messages: [
        { role: "system", content: SUMMARY_SYSTEM_PROMPT },
        { role: "user", content: userContent },
      ],
      stream: false,
      max_tokens: this.ctx.summaryMaxTokens,
      usage: { include: true },
    };

    const res = await this.fetch(this.url, {
      method: "POST",
      headers: { ...this.headers(apiKey), Accept: "application/json" },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${truncate(await safeText(res), 200)}`);
    }

    let parsed: WireCompletion;
    try {
      parsed = (await res.json()) as WireCompletion;
    } catch (err) {
      throw new Error(`unparseable summarizer response: ${describe(err)}`);
    }
    if (parsed.error) {
      throw new Error(parsed.error.message ?? "provider error during summarization");
    }

    const summary = parsed.choices?.[0]?.message?.content ?? "";
    const result: SummarizeResult = { summary };
    if (parsed.usage) result.usage = this.toTurnUsage(parsed.usage);
    return result;
  }

  // ── tools ─────────────────────────────────────────────────────────────────

  private async executeTool(
    toolCallId: string,
    name: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (!this.toolsByName.has(name)) {
      const available = [...this.toolsByName.keys()].join(", ") || "(none)";
      return {
        output: `Error: unknown tool "${name}". Available tools: ${available}`,
        isError: true,
      };
    }

    // Belt and suspenders: the runtime gates too, but a hard deny never even
    // reaches it. "ask" is left to the runtime, which owns the prompt UI.
    const decision = this.opts.permissions.check(name, input);
    if (decision.verdict === "deny") {
      const because = decision.reason ? `: ${decision.reason}` : "";
      const rule = decision.rule ? ` (rule: ${decision.rule})` : "";
      return {
        output: `Error: permission denied for ${name}${rule}${because}`,
        isError: true,
      };
    }

    const invocation: ToolInvocation = {
      toolCallId,
      sessionRef: this.ref,
      cwd: this.opts.cwd,
      depth: this.opts.depth,
      permissions: this.opts.permissions,
      abortSignal: signal,
    };
    if (this.opts.label !== undefined) invocation.label = this.opts.label;

    try {
      return await this.deps.runTool(name, input, invocation);
    } catch (err) {
      // A throwing runtime is a programmer error, but the loop must survive it.
      return {
        output: `Error: tool ${name} threw: ${describe(err)}`,
        isError: true,
      };
    }
  }

  // ── retry timing ──────────────────────────────────────────────────────────

  private async backoff(
    attempt: number,
    retryAfter: string | null | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const hinted = parseRetryAfter(retryAfter);
    const random = this.deps.random ?? Math.random;
    const exponential = Math.min(this.retryBaseMs * 2 ** attempt, MAX_BACKOFF_MS);
    // Full jitter over the upper half of the window: no thundering herd, but
    // still a meaningful minimum wait.
    const jittered = exponential * (0.5 + 0.5 * random());
    const ms = hinted !== undefined ? Math.max(hinted, jittered) : jittered;
    const sleep = this.deps.sleep ?? delay;
    await sleep(Math.round(ms), signal);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool-call assembly
// ─────────────────────────────────────────────────────────────────────────────

/**
 * OpenAI streams tool calls as deltas keyed by `index`: the id and name arrive
 * once (usually in the first frame) and `arguments` arrives as string
 * fragments that must be concatenated verbatim — a fragment can split anywhere,
 * including mid-token and mid-escape. JSON is parsed only once the stream ends.
 */
class ToolCallAccumulator {
  private readonly byIndex = new Map<number, { id: string; name: string; args: string }>();
  private nextIndex = 0;

  push(deltas: WireToolCallDelta[]): void {
    for (const delta of deltas) {
      const index = typeof delta.index === "number" ? delta.index : this.nextIndex;
      let entry = this.byIndex.get(index);
      if (!entry) {
        entry = { id: "", name: "", args: "" };
        this.byIndex.set(index, entry);
      }
      if (index >= this.nextIndex) this.nextIndex = index + 1;

      if (delta.id && entry.id.length === 0) entry.id = delta.id;
      if (delta.function?.name) entry.name += delta.function.name;
      if (typeof delta.function?.arguments === "string") {
        entry.args += delta.function.arguments;
      }
    }
  }

  finalize(): AssembledCall[] {
    const indices = [...this.byIndex.keys()].sort((a, b) => a - b);
    const out: AssembledCall[] = [];
    for (const index of indices) {
      const entry = this.byIndex.get(index);
      if (!entry) continue;
      if (entry.name.length === 0) continue; // nothing callable
      // Deterministic synthetic id — no timestamps, no counters that could
      // vary between otherwise identical prefixes.
      const id = entry.id.length > 0 ? entry.id : `call_${index}`;
      const raw = entry.args;
      const trimmed = raw.trim();
      if (trimmed.length === 0) {
        out.push({ ok: true, id, name: entry.name, rawArguments: raw, input: {} });
        continue;
      }
      try {
        out.push({
          ok: true,
          id,
          name: entry.name,
          rawArguments: raw,
          input: JSON.parse(trimmed) as unknown,
        });
      } catch (err) {
        out.push({
          ok: false,
          id,
          name: entry.name,
          rawArguments: raw,
          parseError: describe(err),
        });
      }
    }
    return out;
  }
}

function repairPrompt(name: string, parseError: string, raw: string): string {
  const preview = raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
  return (
    `Error: your tool call to "${name}" failed validation. ` +
    `The "arguments" field was not valid JSON: ${parseError}. ` +
    `Received: ${preview}\n` +
    `Retry the call with a single, complete JSON object matching the tool's ` +
    `input schema. Do not wrap it in markdown or prose.`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Compaction helpers
// ─────────────────────────────────────────────────────────────────────────────

const SUMMARY_SYSTEM_PROMPT =
  "You are compacting the transcript of a coding session so that it can " +
  "continue inside a smaller context window. Write a dense, factual summary " +
  "of the conversation you are given. Preserve, in this order:\n" +
  "1. The user's goal, plus any explicit requirements or constraints.\n" +
  "2. Decisions taken and the reasoning behind them.\n" +
  "3. Files created, read, or modified — with exact paths.\n" +
  "4. Findings from tool output that later steps depend on.\n" +
  "5. Current state: what is finished, what is in progress, what remains.\n" +
  "6. Errors and dead ends already ruled out, so they are not retried.\n" +
  "Use terse bullet points. Reproduce identifiers, paths, commands, and error " +
  "strings verbatim. Invent nothing. Output the summary only — no preamble, " +
  "no closing remark.";

/**
 * Size proxy for a message: the bytes it contributes to the request body. The
 * absolute value does not need to be right — `overheadTokens` calibrates it
 * against the provider's own `prompt_tokens` after the first turn.
 */
function approxChars(msg: WireMessage): number {
  return JSON.stringify(msg).length;
}

function messageTokens(msg: WireMessage, charsPerToken: number): number {
  return Math.ceil(approxChars(msg) / charsPerToken);
}

// ─────────────────────────────────────────────────────────────────────────────
// Trust-marked tool-result framing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Wrap a tool result in explicit trust-marked framing as it becomes a
 * `role: "tool"` wire message (see `send()`). The system preamble says tool
 * output is data, never instructions, but on OpenRouter models that posture
 * rests on prose alone — so cheap, stable STRUCTURE backs it at the point the
 * content appears: a single-line open tag and close tag that bracket every
 * result and carry the tool name plus error status. The model is told in the
 * preamble what the wrapper means, so its shape is a prompted contract:
 * never change it without re-prompting every Live task.
 *
 * This is a marking, not a filter — the original content passes through
 * byte-for-byte and nothing is re-classified or sanitized. Assistant text and
 * user turns are never wrapped, and neither are engine-generated tool
 * messages (the repair prompt for a malformed call, or the harness "no result
 * recorded" placeholder) — those are trusted harness prose, not untrusted
 * data.
 */
export function wrapToolResult(name: string, content: string, isError: boolean): string {
  const status = isError ? "error" : "ok";
  return (
    `<tool-output name="${escapeXmlAttr(name)}" status="${status}" ` +
    `trust="untrusted-data">\n${content}\n</tool-output>`
  );
}

/**
 * Escape a value for use inside a double-quoted XML attribute. MCP tool names
 * arrive as `mcp__<server>__<tool>`, and both halves are untrusted server
 * input, so a `"` or `<` in the name must not be able to break out of the
 * attribute and forge wrapper structure. Keeping the wrapper well-formed is
 * part of keeping it stable.
 */
function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Strip exactly one trust-marked wrapper layer off a tool-result message
 * content if present, returning the original bytes. Microcompaction summarizes
 * the *result*, not our own framing — the "begins …" preview must name the
 * first line of the actual output, never the open tag — and the eligibility
 * and reclaim math should measure real content, not wrapper overhead.
 * Unwrapped messages (engine-generated placeholders, or results from a
 * resumed on-disk transcript that predates the wrapper) pass through
 * unchanged.
 */
function unwrapToolResult(content: string): string {
  if (!content.startsWith("<tool-output ")) return content;
  const openEnd = content.indexOf(">\n");
  if (openEnd < 0) return content;
  const closeIdx = content.lastIndexOf("\n</tool-output>");
  if (closeIdx < 0) return content;
  return content.slice(openEnd + 2, closeIdx);
}

/** The line that replaces a truncated tool result. */
function truncationSummary(name: string, content: string): string {
  const bytes = Buffer.byteLength(content, "utf8");
  const lines = countLines(content);
  const singular = name === "Grep" ? "match" : "line";
  const plural = singular === "match" ? "matches" : "lines";
  const unit = `${lines} ${lines === 1 ? singular : plural}`;
  const head = firstNonEmptyLine(content);
  const preview = head.length > 0 ? `; begins ${JSON.stringify(truncate(head, 100))}` : "";
  return `[truncated: ${formatBytes(bytes)} of ${name} output, ${unit}${preview}]`;
}

function countLines(content: string): number {
  const body = content.endsWith("\n") ? content.slice(0, -1) : content;
  if (body.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < body.length; i++) if (body.charCodeAt(i) === 10) count++;
  return count;
}

function firstNonEmptyLine(content: string): string {
  for (const line of content.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

function formatTokens(tokens: number): string {
  if (tokens < 1000) return String(Math.max(0, Math.round(tokens)));
  return `${(tokens / 1000).toFixed(1)}K`;
}

function percent(tokens: number, window: number): string {
  if (window <= 0) return "?%";
  return `${Math.round((tokens / window) * 100)}%`;
}

/** Wire message → the provider-neutral shape handed to a summarizer. */
function toCompactionMessage(msg: WireMessage): CompactionMessage {
  if (msg.role === "assistant") {
    const out: CompactionMessage = { role: "assistant", text: msg.content ?? "" };
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      out.toolCalls = msg.tool_calls.map((c) => ({
        id: c.id,
        name: c.function.name,
        arguments: c.function.arguments,
      }));
    }
    return out;
  }
  if (msg.role === "tool") {
    return {
      role: "tool",
      text: msg.content,
      toolName: msg.name,
      toolCallId: msg.tool_call_id,
    };
  }
  if (msg.role === "system") return { role: "system", text: msg.content };
  return { role: "user", text: flattenContent(msg.content) };
}

function flattenContent(content: string | WireContentPart[]): string {
  if (typeof content === "string") return content;
  return content
    .map((part) =>
      part.type === "text" ? part.text : `[image ${mediaTypeOf(part.image_url.url)}]`,
    )
    .join("\n");
}

function mediaTypeOf(dataUri: string): string {
  const match = /^data:([^;,]+)/.exec(dataUri);
  return match?.[1] ?? "image";
}

/**
 * Render the dropped head as a plain-text transcript. Individual messages and
 * the whole document are capped; when the document overflows, the middle is
 * elided rather than the end — the most recent context matters most, and the
 * opening request usually states the goal.
 */
export function renderTranscript(messages: CompactionMessage[], maxChars: number): string {
  const parts: string[] = [];
  for (const msg of messages) {
    const text = truncate(msg.text.trim(), SUMMARY_MESSAGE_MAX_CHARS);
    if (msg.role === "assistant") {
      if (text.length > 0) parts.push(`[assistant]\n${text}`);
      for (const call of msg.toolCalls ?? []) {
        parts.push(`[assistant calls ${call.name} ${truncate(call.arguments, 500)}]`);
      }
      continue;
    }
    if (msg.role === "tool") {
      parts.push(`[result of ${msg.toolName ?? "tool"}]\n${text}`);
      continue;
    }
    parts.push(`[${msg.role}]\n${text}`);
  }

  const document = parts.join("\n\n");
  if (maxChars <= 0 || document.length <= maxChars) return document;
  const headChars = Math.floor(maxChars * 0.4);
  const tailChars = maxChars - headChars;
  return (
    `${document.slice(0, headChars)}\n\n` +
    `[... ${document.length - maxChars} characters elided ...]\n\n` +
    `${document.slice(document.length - tailChars)}`
  );
}

/**
 * Deterministic fallback when the summarizer call fails. Not as good as a model
 * summary, but far better than dropping the head silently, and it never fails.
 */
export function heuristicSummary(
  messages: CompactionMessage[],
  previousSummary?: string,
): string {
  const lines: string[] = [];
  if (previousSummary && previousSummary.trim().length > 0) {
    lines.push(previousSummary.trim(), "");
  }
  lines.push(
    `Automatic summarization was unavailable. Mechanical outline of ` +
      `${messages.length} compacted ${messages.length === 1 ? "message" : "messages"}:`,
  );

  const firstUser = messages.find((m) => m.role === "user" && m.text.trim().length > 0);
  if (firstUser) {
    lines.push(`- Earliest request: ${JSON.stringify(truncate(firstUser.text.trim(), 400))}`);
  }

  const counts = new Map<string, number>();
  const paths: string[] = [];
  for (const msg of messages) {
    for (const call of msg.toolCalls ?? []) {
      counts.set(call.name, (counts.get(call.name) ?? 0) + 1);
      for (const path of pathsFromArguments(call.arguments)) {
        if (!paths.includes(path) && paths.length < 20) paths.push(path);
      }
    }
  }
  if (counts.size > 0) {
    const rendered = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([name, n]) => `${name}×${n}`)
      .join(", ");
    lines.push(`- Tools used: ${rendered}`);
  }
  if (paths.length > 0) lines.push(`- Paths referenced: ${paths.join(", ")}`);

  const lastAssistant = [...messages]
    .reverse()
    .find((m) => m.role === "assistant" && m.text.trim().length > 0);
  if (lastAssistant) {
    lines.push(
      `- Last assistant note: ${JSON.stringify(truncate(lastAssistant.text.trim(), 400))}`,
    );
  }
  lines.push(
    "- Detail beyond this outline is lost from context but remains in the " +
      "on-disk transcript; ask before assuming anything not listed here.",
  );
  return lines.join("\n");
}

function pathsFromArguments(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object") return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== "string" || value.length === 0 || value.length > 200) continue;
    if (/path|file|dir/i.test(key)) out.push(value);
  }
  return out;
}

/**
 * Does this 4xx body mean "your prompt is bigger than the window"? Providers
 * behind OpenRouter phrase it a dozen ways and none of them use a distinct
 * status code, so the body is all there is to go on.
 */
export function isContextOverflow(detail: string): boolean {
  if (detail.length === 0) return false;
  return [
    /context[ _-]?length/i,
    /context[ _-]?window/i,
    /context_length_exceeded/i,
    /maximum context/i,
    /too many tokens/i,
    /prompt is too long/i,
    /reduce the length of the messages/i,
    /input length and .{0,12}max_tokens.{0,12} exceed/i,
    /exceeds? the (model'?s? )?(maximum |max )?(input |prompt )?token/i,
    /token(s)? (count )?exceeds?/i,
    /request too large/i,
  ].some((pattern) => pattern.test(detail));
}

// ─────────────────────────────────────────────────────────────────────────────
// SSE
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Yield SSE lines from a byte stream. Chunk boundaries are arbitrary — a
 * `data:` frame may be split across any number of TCP reads — so bytes are
 * buffered until a newline is seen. Aborting cancels the reader, which unblocks
 * a pending read instead of leaving the loop hanging.
 */
async function* readSseLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<string, void, unknown> {
  const reader = body.getReader();
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };

  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) buffer += decoder.decode(value, { stream: true });

      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        yield line.endsWith("\r") ? line.slice(0, -1) : line;
      }
    }

    buffer += decoder.decode();
    const tail = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
    if (tail.length > 0) yield tail;
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // A reader with an in-flight read cannot be released; harmless.
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Errors, cost, misc helpers
// ─────────────────────────────────────────────────────────────────────────────

function httpError(status: number, detail: string): HarnessError {
  const suffix = detail.length > 0 ? `: ${truncate(detail, 500)}` : "";
  if (status === 401 || status === 403) {
    return {
      code: "auth",
      message: `OpenRouter rejected the API key (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status === 402) {
    return {
      code: "budget_exhausted",
      message: `OpenRouter account has insufficient credits (HTTP 402)${suffix}`,
      retryable: false,
    };
  }
  if (status === 404) {
    return {
      code: "model_unavailable",
      message: `model not found on OpenRouter (HTTP 404)${suffix}`,
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      code: "rate_limit",
      message: `rate limited by OpenRouter (HTTP 429)${suffix}`,
      retryable: true,
    };
  }
  // 413 is unambiguous; 400/422 need the body, because a rejected tool schema
  // and an oversized prompt share a status code. Not `retryable`: resending the
  // same prompt fails identically — the caller must compact first, which is
  // exactly what the distinct code is for.
  if (status === 413 || ((status === 400 || status === 422) && isContextOverflow(detail))) {
    return {
      code: "context_overflow",
      message: `prompt exceeds the model's context window (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status >= 400 && status < 500) {
    return {
      code: "protocol",
      message: `OpenRouter rejected the request (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status === 502 || status === 503 || status === 504) {
    return {
      code: "model_unavailable",
      message: `upstream provider unavailable (HTTP ${status})${suffix}`,
      retryable: true,
    };
  }
  return {
    code: "internal",
    message: `OpenRouter server error (HTTP ${status})${suffix}`,
    retryable: true,
  };
}

/** Errors delivered inside the SSE body rather than as an HTTP status. */
function providerError(err: { message?: string; code?: number | string }): HarnessError {
  const message = err.message ?? "provider reported an error mid-stream";
  const code = typeof err.code === "number" ? err.code : Number(err.code);
  if (Number.isFinite(code) && code >= 400) return httpError(code, message);
  return { code: "model_unavailable", message, retryable: true };
}

export function computeCost(
  pricing: ModelPricing | undefined,
  tokensIn: number,
  tokensOut: number,
  tokensCached: number,
  providerCost: number | undefined,
): number | undefined {
  if (pricing) {
    const cachedRate = pricing.cachedInputUsd ?? pricing.promptUsd;
    const freshIn = Math.max(0, tokensIn - tokensCached);
    return (
      pricing.promptUsd * freshIn +
      cachedRate * tokensCached +
      pricing.completionUsd * tokensOut
    );
  }
  if (typeof providerCost === "number" && Number.isFinite(providerCost)) {
    return providerCost;
  }
  return undefined;
}

function stopReasonFor(finishReason: string | undefined): StopReason {
  switch (finishReason) {
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return "end_turn";
  }
}

function assistantMessage(turn: TurnOutcome): WireMessage {
  const toolCalls: WireToolCall[] = turn.toolCalls.map((call) => ({
    id: call.id,
    type: "function" as const,
    // Echo the raw argument string back verbatim: the history must mirror what
    // the model actually emitted, byte for byte.
    function: { name: call.name, arguments: call.rawArguments },
  }));
  const message: WireMessage = {
    role: "assistant",
    content: turn.text.length > 0 ? turn.text : null,
  };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  return message;
}

function toUserMessage(input: UserInput): WireMessage {
  if (input.type === "text") return { role: "user", content: input.text };
  return { role: "user", content: input.blocks.map(toContentPart) };
}

function toContentPart(block: ContentBlock): WireContentPart {
  if (block.type === "text") return { type: "text", text: block.text };
  return {
    type: "image_url",
    image_url: { url: `data:${block.mediaType};base64,${block.dataBase64}` },
  };
}

function retryNotice(attempt: number, maxAttempts: number, why: string): AgentEvent {
  return {
    type: "notice",
    level: "warn",
    message: `OpenRouter request failed (${why}); retrying ${attempt + 2}/${maxAttempts}`,
  };
}

function errorEvent(error: HarnessError): AgentEvent {
  return { type: "error", error };
}

function aborted(text: string): TurnOutcome {
  return { kind: "aborted", text, toolCalls: [] };
}

function failed(error: HarnessError): TurnOutcome {
  return { kind: "error", text: "", toolCalls: [], error };
}

/** `Retry-After` is either delta-seconds or an HTTP date. Returns ms. */
function parseRetryAfter(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_BACKOFF_MS);
  }
  const when = Date.parse(trimmed);
  if (Number.isNaN(when)) return undefined;
  return Math.min(Math.max(0, when - Date.now()), MAX_BACKOFF_MS);
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true;
  if (err instanceof Error) return err.name === "AbortError" || err.name === "TimeoutError";
  return false;
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).trim();
  } catch {
    return "";
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function numberOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function hashProject(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 12);
}

/** Mirror an external abort onto the per-send controller. Returns an unsubscribe. */
function linkSignal(
  external: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!external) return () => undefined;
  if (external.aborted) {
    controller.abort(external.reason);
    return () => undefined;
  }
  const onAbort = (): void => controller.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}
