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

export interface OpenRouterEngineDeps {
  /** Tool executor. Required — a session without it cannot run tools. */
  runTool: RunToolFn;
  /** Env var holding the API key, from `config.openrouter.apiKeyEnv`. */
  apiKeyEnv: string;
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
    return new OpenRouterSession(this.deps, opts);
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

  /** Append-only. Index 0 is the byte-stable system message. */
  private readonly messages: WireMessage[] = [];
  /** Serialized once, reused by reference on every request. */
  private readonly toolsPayload: WireFunctionTool[] | undefined;
  private readonly toolsByName: Map<string, ToolDefinition>;
  private readonly url: string;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  private readonly maxIterations: number;

  private controller: AbortController | undefined;
  private disposed = false;

  constructor(
    private readonly deps: OpenRouterEngineDeps,
    private readonly opts: SessionOpts,
  ) {
    this.model = opts.model;
    this.ref = opts.resumeFrom ?? {
      sessionId: (deps.newSessionId ?? randomUUID)(),
      projectHash: hashProject(opts.cwd),
    };

    this.messages.push({ role: "system", content: opts.system });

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

    try {
      for (let iteration = 0; iteration < this.maxIterations; iteration++) {
        if (signal.aborted) {
          yield { type: "done", stopReason: "interrupted", text };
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
            content: result.output,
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
