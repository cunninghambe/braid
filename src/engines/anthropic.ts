/**
 * Anthropic engine — braid's session driver for `@anthropic-ai/claude-agent-sdk`
 * (SPEC §6.1, §6.2). The SDK spawns and speaks to the locally installed `claude`
 * CLI; this module only feeds it prompts and translates its message stream into
 * braid's engine-agnostic `AgentEvent` union.
 *
 * Load-bearing design constraints:
 *
 *  - **Credentials are not ours.** Auth is whatever the local `claude` install
 *    already has (Max subscription, `claude login`, whatever). This module reads
 *    no environment variable, holds no token, and never sets the SDK's `env`
 *    option — omitting it makes the CLI subprocess inherit the ambient
 *    environment exactly as if the user had run `claude` by hand. This file
 *    never touches the process environment at all, so there is no
 *    code path that could read, log, or forward an Anthropic API key or OAuth
 *    token. A failure to authenticate surfaces as a normal
 *    `{type:"error", error:{code:"auth"}}` event, never a credential prompt.
 *    `anthropic.test.ts` asserts this by scanning this file.
 *  - **Native tools, not braid's.** Unlike the OpenRouter engine, this engine
 *    does not re-implement Read/Edit/Bash/Glob/Grep — Claude keeps the SDK's own
 *    preset (`tools: {type:"preset", preset:"claude_code"}`). Those semantics are
 *    the parity *reference* the OpenRouter tool runtime was written against, so
 *    substituting braid's copies here would be a regression. `SessionOpts.tools`
 *    is therefore not a tool *definition* list on this side; the session's grant
 *    is still enforced, because `opts.permissions` is the already-intersected
 *    evaluator and every call passes through it via `canUseTool`.
 *  - **One permission config.** `canUseTool` delegates to
 *    `opts.permissions.check()`, the same evaluator the OpenRouter engine uses,
 *    so a single `settings.json` governs both engines identically. `ask` is a
 *    deny in this non-interactive build (with a message that says so).
 *  - **Flat-rate metering.** `usage` events carry token counts only; `costUsd` is
 *    deliberately left `undefined`. Subscription usage has no per-call price, and
 *    inventing one would corrupt the ledger's metered/subscription distinction.
 *  - **`send()` never throws.** Every path terminates the event stream with a
 *    `done` event, mirroring the OpenRouter engine's failure discipline.
 *  - **No sibling imports.** `../types.js`, node builtins, and the SDK only.
 */

import { createHash, randomUUID } from "node:crypto";

import type {
  AgentDefinition as SdkAgentDefinition,
  CanUseTool,
  McpServerConfig as SdkMcpServerConfig,
  Options as SdkOptions,
  PermissionMode as SdkPermissionMode,
  PermissionResult as SdkPermissionResult,
  Query as SdkQuery,
  SDKAssistantMessage,
  SDKMessage,
  SDKUserMessage,
  SettingSource as SdkSettingSource,
} from "@anthropic-ai/claude-agent-sdk";

import type {
  AgentEvent,
  AgentSession,
  ContentBlock,
  Engine,
  EngineId,
  HarnessError,
  PermissionDecision,
  ResolvedModel,
  SessionOpts,
  SessionRef,
  StopReason,
  TurnUsage,
  UserInput,
} from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Injected dependencies
// ─────────────────────────────────────────────────────────────────────────────

/** `@anthropic-ai/claude-agent-sdk`'s `query()`, narrowed to what we call. */
export type SdkQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: SdkOptions;
}) => SdkQuery;

export interface AnthropicEngineDeps {
  /**
   * SDK entry point. Defaults to a lazy `import("@anthropic-ai/claude-agent-sdk")`
   * so constructing the engine (and importing this module) never loads the
   * ~1 MB SDK bundle or touches the filesystem. Tests inject a fake.
   */
  query?: SdkQueryFn;
  /** Overridable for deterministic session ids in tests. */
  newSessionId?: () => string;
  /**
   * Which on-disk settings the CLI loads (SPEC §6.2). Defaults to
   * `["user", "project"]` so shared skills/knowledge and the shared permission
   * rules load natively. Outcomes do not depend on this: `canUseTool` is the
   * backstop and reads braid's own evaluator, which parses the same files.
   */
  settingSources?: SdkSettingSource[];
  /** Explicit `claude` binary; the SDK's bundled one is used when unset. */
  pathToClaudeCodeExecutable?: string;
  /** Extra roots the CLI may read (the `--add-dir` equivalent). */
  additionalDirectories?: string[];
  /** Braid-injected MCP servers, e.g. the in-process `delegate` tool (§6.7). */
  mcpServers?: Record<string, SdkMcpServerConfig>;
  /** Native sub-agent definitions for Claude-model delegation (§6.2). */
  agents?: Record<string, SdkAgentDefinition>;
  /** Skill filter; unset leaves the CLI's own defaults in place. */
  skills?: string[] | "all";
  /** Safety cap on agentic turns inside one `send()`. Unset = SDK default. */
  maxTurns?: number;
  /** Permission mode. Defaults to `"default"`, which routes through canUseTool. */
  permissionMode?: SdkPermissionMode;
  /** CLI stderr sink, for `braid doctor` style diagnostics. */
  stderr?: (data: string) => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// Engine
// ─────────────────────────────────────────────────────────────────────────────

class AnthropicEngine implements Engine {
  readonly id: EngineId = "anthropic";

  constructor(private readonly deps: AnthropicEngineDeps) {}

  async startSession(opts: SessionOpts): Promise<AgentSession> {
    // No credential check, no process spawn: the CLI starts on the first
    // send(), so an unauthenticated install surfaces as an `auth` event rather
    // than a construction failure.
    return new AnthropicSession(this.deps, opts);
  }
}

/** Build the Anthropic engine. Cheap and side-effect free. */
export function createAnthropicEngine(deps: AnthropicEngineDeps = {}): Engine {
  return new AnthropicEngine(deps);
}

// ─────────────────────────────────────────────────────────────────────────────
// Turn bookkeeping
// ─────────────────────────────────────────────────────────────────────────────

interface TurnState {
  /** Assistant text emitted this turn, concatenated across messages. */
  text: string;
  /** Assistant message ids whose text already went out as stream deltas. */
  streamed: Set<string>;
  /** The message id currently being streamed (from `message_start`). */
  streamingId: string | undefined;
  /** tool_use id → tool name, so `tool_result` can be labelled. */
  toolNames: Map<string, string>;
  refusal: { category?: string; explanation?: string } | undefined;
  /** Terminal failure for this turn; emitted once. */
  failure: HarnessError | undefined;
  /** True once the failure has been yielded, so `done` does not repeat it. */
  errorEmitted: boolean;
  /** Stop reason from a *successful* result message. */
  resultStop: StopReason | undefined;
  /** `result.result` — used only when no assistant text was captured. */
  resultText: string;
  /** Set when the result message arrives; ends the read loop. */
  finished: boolean;
}

function newTurn(): TurnState {
  return {
    text: "",
    streamed: new Set<string>(),
    streamingId: undefined,
    toolNames: new Map<string, string>(),
    refusal: undefined,
    failure: undefined,
    errorEmitted: false,
    resultStop: undefined,
    resultText: "",
    finished: false,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Session
// ─────────────────────────────────────────────────────────────────────────────

class AnthropicSession implements AgentSession {
  readonly model: ResolvedModel;

  private readonly sessionRef: SessionRef;
  /** Push-based prompt channel: streaming-input mode keeps one CLI alive. */
  private prompts: PromptStream;
  private query: SdkQuery | undefined;
  private controller: AbortController;
  private unlink: () => void;
  private interrupted = false;
  private disposed = false;
  /** The CLI's own session id, adopted from `system/init`; drives resume. */
  private sdkSessionId: string | undefined;

  constructor(
    private readonly deps: AnthropicEngineDeps,
    private readonly opts: SessionOpts,
  ) {
    this.model = opts.model;
    this.sessionRef = opts.resumeFrom ?? {
      sessionId: (deps.newSessionId ?? randomUUID)(),
      projectHash: hashProject(opts.cwd),
    };
    if (opts.resumeFrom) this.sdkSessionId = opts.resumeFrom.sessionId;

    this.prompts = new PromptStream();
    this.controller = new AbortController();
    this.unlink = () => undefined;
  }

  /**
   * Live reference. `sessionId` is reconciled once with the id the CLI reports
   * on `system/init`, because that id — not ours — is what `resume` accepts.
   */
  get ref(): SessionRef {
    return this.sessionRef;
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

    this.interrupted = false;
    const turn = newTurn();
    const prompt = toSdkUserMessage(input);

    // Set once the SDK stream is at a clean turn boundary. Until then, a caller
    // that abandons this iterator (an early `break` in a for-await) must not
    // leave a half-read turn — or a live subprocess — behind.
    let atBoundary = false;

    try {
      try {
        // One retry, and only for a CLI that was already gone before it said
        // anything: `ensureQuery` then rebuilds the query with `resume`, so the
        // conversation survives a subprocess that exited between turns.
        let attempt = 0;
        attempts: for (;;) {
          attempt += 1;
          const query = await this.ensureQuery();
          this.prompts.push(prompt);
          let received = 0;

          for (;;) {
            let step: IteratorResult<SDKMessage, void>;
            try {
              step = await query.next();
            } catch (err) {
              this.retireQuery();
              if (this.isAbort(err)) this.interrupted = true;
              else turn.failure = classifyThrown(err);
              break attempts;
            }

            if (step.done) {
              this.retireQuery();
              if (turn.finished || turn.failure || this.interrupted) break attempts;
              if (received === 0 && attempt < 2) continue attempts;
              turn.failure = {
                code: "protocol",
                message:
                  "the Claude Code session ended before producing a result message",
                retryable: true,
              };
              break attempts;
            }

            received += 1;
            for (const event of this.handle(step.value, turn)) {
              if (event.type === "error") turn.errorEmitted = true;
              yield event;
            }
            if (turn.finished) break attempts;
          }
        }
      } catch (err) {
        // Belt and braces: send() is contractually non-throwing.
        this.retireQuery();
        if (this.isAbort(err)) this.interrupted = true;
        else if (!turn.failure) turn.failure = classifyThrown(err);
      }
      atBoundary = true;
    } finally {
      if (!atBoundary) this.abandon();
    }

    if (turn.failure && !turn.errorEmitted) {
      turn.errorEmitted = true;
      yield errorEvent(turn.failure);
    }

    const text = turn.text.length > 0 ? turn.text : turn.resultText;
    yield { type: "done", stopReason: this.stopReason(turn), text };
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    const query = this.query;
    if (!query) return;
    try {
      await query.interrupt();
    } catch {
      // An interrupt the CLI cannot service: fall back to tearing the process
      // down, which unblocks the pending read in send().
      this.retireQuery();
      try {
        query.close();
      } catch {
        // Already gone.
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.interrupted = true;
    const query = this.query;
    this.retireQuery();
    if (query) {
      try {
        query.close();
      } catch {
        // Already gone.
      }
    }
    // Last resort against an orphaned child: the SDK wires this controller to
    // the subprocess, so aborting kills anything close() did not.
    this.controller.abort(new Error("disposed"));
  }

  // ── query lifecycle ───────────────────────────────────────────────────────

  private async ensureQuery(): Promise<SdkQuery> {
    const existing = this.query;
    if (existing) return existing;

    this.prompts = new PromptStream();
    this.controller = new AbortController();
    this.unlink = linkSignal(this.opts.abortSignal, this.controller);
    this.controller.signal.addEventListener(
      "abort",
      () => {
        this.interrupted = true;
      },
      { once: true },
    );

    const queryFn = this.deps.query ?? (await loadSdkQuery());
    const query = queryFn({ prompt: this.prompts, options: this.buildOptions() });
    this.query = query;
    return query;
  }

  /**
   * The caller walked away mid-turn. Tear the CLI down rather than leave a
   * half-read stream (whose leftovers would corrupt the next turn) or an
   * orphaned subprocess; the next `send()` resumes by session id.
   */
  private abandon(): void {
    const query = this.query;
    this.retireQuery();
    if (!query) return;
    try {
      query.close();
    } catch {
      // Already gone.
    }
  }

  /** Drop our handle to the CLI; the next send() starts a resumed session. */
  private retireQuery(): void {
    this.query = undefined;
    this.prompts.close();
    this.unlink();
    this.unlink = () => undefined;
  }

  /**
   * Options are rebuilt per query rather than cached because `resume` changes
   * once the CLI reports its session id. Everything cache-relevant — the system
   * prompt, the model, the tool preset — is byte-identical across rebuilds.
   */
  private buildOptions(): SdkOptions {
    const options: SdkOptions = {
      // A bare string is a *full* custom system prompt. The alternative,
      // `{type:"preset", preset:"claude_code", append}`, prepends the CLI's own
      // preset — including sections that vary per invocation — which would both
      // break the byte-stable prefix and diverge from what the OpenRouter
      // engine sends for the same session.
      systemPrompt: this.opts.system,
      model: this.opts.model.id,
      cwd: this.opts.cwd,
      // Claude keeps its native tools; braid does not substitute its own.
      tools: { type: "preset", preset: "claude_code" },
      canUseTool: this.canUseTool,
      permissionMode: this.deps.permissionMode ?? "default",
      settingSources: this.deps.settingSources ?? ["user", "project"],
      includePartialMessages: true,
      abortController: this.controller,
    };

    if (this.sdkSessionId) options.resume = this.sdkSessionId;
    else if (isUuid(this.sessionRef.sessionId)) {
      // Keep braid's ref and the CLI's transcript on the same id from turn one.
      options.sessionId = this.sessionRef.sessionId;
    }

    if (this.deps.pathToClaudeCodeExecutable) {
      options.pathToClaudeCodeExecutable = this.deps.pathToClaudeCodeExecutable;
    }
    if (this.deps.additionalDirectories) {
      options.additionalDirectories = this.deps.additionalDirectories;
    }
    if (this.deps.mcpServers) options.mcpServers = this.deps.mcpServers;
    if (this.deps.agents) options.agents = this.deps.agents;
    if (this.deps.skills) options.skills = this.deps.skills;
    if (this.deps.maxTurns !== undefined) options.maxTurns = this.deps.maxTurns;
    if (this.deps.stderr) options.stderr = this.deps.stderr;
    if (this.opts.label) options.title = this.opts.label;

    // `env` is deliberately never set. Setting it would REPLACE the subprocess
    // environment, which would mean reading and re-forwarding whatever auth the
    // user's shell carries. Omitting it makes the CLI inherit it untouched.
    return options;
  }

  // ── permissions ───────────────────────────────────────────────────────────

  /**
   * The SDK's tool gate, wired to braid's shared evaluator so one settings.json
   * governs both engines. Arrow property: the SDK calls it unbound.
   */
  private readonly canUseTool: CanUseTool = async (
    toolName,
    input,
  ): Promise<SdkPermissionResult> => {
    let decision: PermissionDecision;
    try {
      decision = this.opts.permissions.check(toolName, input);
    } catch (err) {
      // The evaluator contract says it never throws; if it does, fail closed.
      return {
        behavior: "deny",
        message:
          `Permission check for ${toolName} failed: ${describe(err)}. ` +
          `Denied because braid cannot confirm this call is allowed.`,
      };
    }

    if (decision.verdict === "allow") {
      return { behavior: "allow", updatedInput: input };
    }

    const rule = decision.rule ? ` (rule: ${decision.rule})` : "";
    const reason = decision.reason ? `: ${decision.reason}` : "";

    if (decision.verdict === "deny") {
      return {
        behavior: "deny",
        message: `Permission denied for ${toolName}${rule}${reason}`,
      };
    }

    return {
      behavior: "deny",
      message:
        `Permission for ${toolName} requires interactive approval${rule}${reason}, ` +
        `which is unavailable in this non-interactive session. Denied. ` +
        `Add an allow rule in settings.json to permit it.`,
    };
  };

  // ── message → event mapping ───────────────────────────────────────────────

  private handle(message: SDKMessage, turn: TurnState): AgentEvent[] {
    switch (message.type) {
      case "stream_event":
        return this.handleStreamEvent(message, turn);
      case "assistant":
        return this.handleAssistant(message, turn);
      case "user":
        return this.handleUser(message, turn);
      case "result":
        return this.handleResult(message, turn);
      case "auth_status": {
        if (!message.error) return [];
        return this.fail(turn, {
          code: "auth",
          message:
            `Claude Code authentication failed: ${message.error}. Braid never ` +
            `handles Anthropic credentials — sign in with the \`claude\` CLI directly.`,
          retryable: false,
        });
      }
      case "system":
        return this.handleSystem(message, turn);
      default:
        return [];
    }
  }

  private handleSystem(
    message: Extract<SDKMessage, { type: "system" }>,
    turn: TurnState,
  ): AgentEvent[] {
    switch (message.subtype) {
      case "init": {
        // The CLI owns the transcript id; adopt it so resume works.
        if (message.session_id) {
          this.sdkSessionId = message.session_id;
          this.sessionRef.sessionId = message.session_id;
        }
        return [];
      }
      case "model_refusal_no_fallback": {
        // Terminal refusal: no fallback model ran.
        return this.beginRefusal(
          turn,
          message.api_refusal_category ?? undefined,
          message.api_refusal_explanation ?? message.content,
        );
      }
      case "model_refusal_fallback": {
        // A fallback model answered, so the turn is not over — but the broker
        // still wants to know this model refused.
        return [
          {
            type: "notice",
            level: "warn",
            message:
              `${message.original_model} refused` +
              (message.api_refusal_category
                ? ` (category: ${message.api_refusal_category})`
                : "") +
              `; retried on ${message.fallback_model}`,
          },
        ];
      }
      case "api_retry": {
        return [
          {
            type: "notice",
            level: "warn",
            message:
              `Anthropic API request failed (${message.error}); ` +
              `retrying ${message.attempt + 1}/${message.max_retries}`,
          },
        ];
      }
      case "informational": {
        if (message.level !== "warning") return [];
        return [{ type: "notice", level: "warn", message: message.content }];
      }
      default:
        return [];
    }
  }

  private handleStreamEvent(
    message: Extract<SDKMessage, { type: "stream_event" }>,
    turn: TurnState,
  ): AgentEvent[] {
    if (message.parent_tool_use_id) return []; // sub-agent chatter
    const event = message.event;

    if (event.type === "message_start") {
      turn.streamingId = event.message.id;
      return [];
    }
    if (event.type !== "content_block_delta") return [];

    const delta = event.delta;
    if (delta.type === "text_delta") {
      if (delta.text.length === 0) return [];
      if (turn.streamingId) turn.streamed.add(turn.streamingId);
      turn.text += delta.text;
      return [{ type: "text_delta", text: delta.text }];
    }
    if (delta.type === "thinking_delta") {
      if (delta.thinking.length === 0) return [];
      if (turn.streamingId) turn.streamed.add(turn.streamingId);
      return [{ type: "thinking_delta", text: delta.thinking }];
    }
    return [];
  }

  private handleAssistant(
    message: SDKAssistantMessage,
    turn: TurnState,
  ): AgentEvent[] {
    if (message.parent_tool_use_id) return [];
    const events: AgentEvent[] = [];

    // Text and thinking already went out as deltas for this message id; the
    // complete frame is still the only source of tool_use blocks.
    const alreadyStreamed = turn.streamed.has(message.message.id);

    for (const block of message.message.content) {
      switch (block.type) {
        case "text": {
          if (alreadyStreamed || block.text.length === 0) break;
          turn.text += block.text;
          events.push({ type: "text_delta", text: block.text });
          break;
        }
        case "thinking": {
          if (alreadyStreamed || block.thinking.length === 0) break;
          events.push({ type: "thinking_delta", text: block.thinking });
          break;
        }
        case "tool_use": {
          turn.toolNames.set(block.id, block.name);
          events.push({
            type: "tool_call",
            id: block.id,
            name: block.name,
            input: block.input,
          });
          break;
        }
        default:
          break;
      }
    }

    if (message.error && message.error !== "max_output_tokens") {
      events.push(...this.fail(turn, assistantError(message.error)));
    }

    if (message.message.stop_reason === "refusal") {
      const details = message.message.stop_details;
      events.push(
        ...this.beginRefusal(
          turn,
          details?.category ?? undefined,
          details?.explanation ?? undefined,
        ),
      );
    }

    return events;
  }

  private handleUser(
    message: Extract<SDKMessage, { type: "user" }>,
    turn: TurnState,
  ): AgentEvent[] {
    if (message.parent_tool_use_id) return [];
    const content = message.message.content;
    if (typeof content === "string") return [];

    const events: AgentEvent[] = [];
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      events.push({
        type: "tool_result",
        id: block.tool_use_id,
        name: turn.toolNames.get(block.tool_use_id) ?? "unknown",
        output: renderToolResult(block.content),
        isError: block.is_error === true,
      });
    }
    return events;
  }

  private handleResult(
    message: Extract<SDKMessage, { type: "result" }>,
    turn: TurnState,
  ): AgentEvent[] {
    turn.finished = true;
    const events: AgentEvent[] = [];

    // costUsd is intentionally absent: subscription usage is flat-rate, and a
    // synthetic dollar figure would corrupt the ledger's metered/subscription
    // split. `message.total_cost_usd` is deliberately ignored.
    events.push({ type: "usage", usage: toTurnUsage(message.usage) });

    if (message.subtype === "success") {
      turn.resultText = typeof message.result === "string" ? message.result : "";
      if (message.stop_reason === "refusal") {
        events.push(...this.beginRefusal(turn, undefined, undefined));
      } else if (message.is_error) {
        events.push(
          ...this.fail(
            turn,
            classifyResultFailure(
              message.result,
              message.api_error_status ?? undefined,
              message.terminal_reason,
            ),
          ),
        );
      } else {
        turn.resultStop = successStopReason(
          message.stop_reason,
          message.terminal_reason,
        );
        if (turn.resultStop === "interrupted") this.interrupted = true;
      }
      return events;
    }

    if (message.subtype === "error_max_budget_usd") {
      events.push(
        ...this.fail(turn, {
          code: "budget_exhausted",
          message: "Claude Code stopped: the configured USD budget was exhausted",
          retryable: false,
        }),
      );
      return events;
    }

    if (message.subtype === "error_max_turns") {
      // Contract gap: braid's StopReason union has no "max_turns".
      events.push(
        ...this.fail(turn, {
          code: "internal",
          message: `Claude Code stopped after reaching the turn limit (${message.num_turns} turns)`,
          retryable: false,
        }),
      );
      return events;
    }

    if (message.subtype === "error_max_structured_output_retries") {
      events.push(
        ...this.fail(turn, {
          code: "protocol",
          message:
            "Claude Code stopped: the model could not produce output matching the requested schema",
          retryable: false,
        }),
      );
      return events;
    }

    // error_during_execution
    const detail = message.errors.join("; ");
    events.push(
      ...this.fail(turn, classifyResultFailure(detail, undefined, message.terminal_reason)),
    );
    return events;
  }

  /**
   * Record a terminal failure once. A result message routinely restates a
   * failure the assistant frame already reported, and the broker should see one
   * error per turn, not an echo. An aborted turn is not an error at all.
   */
  private fail(turn: TurnState, failure: HarnessError): AgentEvent[] {
    if (failure.code === "interrupted") {
      this.interrupted = true;
      return [];
    }
    if (turn.failure) return [];
    turn.failure = failure;
    return [errorEvent(failure)];
  }

  /** Record a refusal once and emit its legible signal. */
  private beginRefusal(
    turn: TurnState,
    category: string | undefined,
    explanation: string | undefined,
  ): AgentEvent[] {
    if (turn.refusal) return [];
    turn.refusal = { category, explanation };
    const error: HarnessError = {
      code: "refusal",
      message: explanation
        ? `the model refused this request: ${explanation}`
        : "the model refused this request",
      retryable: false,
    };
    if (category) error.category = category;
    return [errorEvent(error)];
  }

  private stopReason(turn: TurnState): StopReason {
    if (this.interrupted) return "interrupted";
    if (turn.refusal) return "refusal";
    if (turn.failure) {
      if (turn.failure.code === "budget_exhausted") return "budget_exhausted";
      if (turn.failure.code === "interrupted") return "interrupted";
      if (turn.failure.code === "refusal") return "refusal";
      return "error";
    }
    return turn.resultStop ?? "end_turn";
  }

  private isAbort(err: unknown): boolean {
    if (this.controller.signal.aborted) return true;
    if (err instanceof Error) {
      return err.name === "AbortError" || err.name === "TimeoutError";
    }
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompt channel
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A push-based `AsyncIterable<SDKUserMessage>`.
 *
 * Streaming-input mode is what keeps one CLI process alive across turns — it is
 * also the only mode in which the SDK's control requests (`interrupt()`) work.
 * Exactly one consumer (the SDK) reads this, so a single waiter slot suffices.
 */
class PromptStream implements AsyncIterable<SDKUserMessage> {
  private readonly pending: SDKUserMessage[] = [];
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | undefined;
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: message, done: false });
      return;
    }
    this.pending.push(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        const next = this.pending.shift();
        if (next) return Promise.resolve({ value: next, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
          this.waiter = resolve;
        });
      },
      return: (): Promise<IteratorResult<SDKUserMessage>> => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

type SdkMessageParam = SDKUserMessage["message"];
type SdkPromptContent = SdkMessageParam["content"];

function toSdkUserMessage(input: UserInput): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: toPromptContent(input) },
    parent_tool_use_id: null,
  };
}

function toPromptContent(input: UserInput): SdkPromptContent {
  if (input.type === "text") return input.text;
  return input.blocks.map(toPromptBlock);
}

function toPromptBlock(block: ContentBlock): Exclude<SdkPromptContent, string>[number] {
  if (block.type === "text") return { type: "text", text: block.text };
  return {
    type: "image",
    source: {
      type: "base64",
      // braid's ContentBlock carries an open string; the SDK's param type
      // enumerates the four formats the API accepts. Validation belongs to the
      // API, not to a cast here.
      media_type: block.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
      data: block.dataBase64,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SDK loading
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deferred so importing this module costs nothing: the engine registry can be
 * built (and the OpenRouter path exercised) without pulling in the SDK bundle.
 */
async function loadSdkQuery(): Promise<SdkQueryFn> {
  const mod = await import("@anthropic-ai/claude-agent-sdk");
  return mod.query;
}

// ─────────────────────────────────────────────────────────────────────────────
// Usage, stop reasons, errors
// ─────────────────────────────────────────────────────────────────────────────

type SdkResultUsage = Extract<SDKMessage, { type: "result" }>["usage"];

/**
 * `tokensIn` is the full billed input footprint (fresh + cache writes + cache
 * reads) so that `tokensCached` is genuinely a subset of it, as `TurnUsage`
 * documents. The Anthropic wire format reports these three separately.
 */
export function toTurnUsage(usage: SdkResultUsage | undefined): TurnUsage {
  const raw = usage as Record<string, unknown> | undefined;
  const fresh = numberOr(raw?.["input_tokens"]);
  const cacheRead = numberOr(raw?.["cache_read_input_tokens"]);
  const cacheWrite = numberOr(raw?.["cache_creation_input_tokens"]);
  return {
    tokensIn: fresh + cacheRead + cacheWrite,
    tokensOut: numberOr(raw?.["output_tokens"]),
    tokensCached: cacheRead,
    // costUsd omitted on purpose — see the module header.
  };
}

type SdkTerminalReason =
  Extract<SDKMessage, { type: "result" }> extends { terminal_reason?: infer R }
    ? R
    : never;

function successStopReason(
  stopReason: string | null,
  terminal: SdkTerminalReason | undefined,
): StopReason {
  if (terminal === "aborted_streaming" || terminal === "aborted_tools") {
    return "interrupted";
  }
  if (terminal === "budget_exhausted") return "budget_exhausted";
  switch (stopReason) {
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

/** Map the SDK's assistant-frame error codes onto braid's HarnessError codes. */
export function assistantError(
  code: NonNullable<SDKAssistantMessage["error"]>,
): HarnessError {
  switch (code) {
    case "authentication_failed":
      return {
        code: "auth",
        message:
          "Claude Code could not authenticate. Braid never handles Anthropic " +
          "credentials — sign in with the `claude` CLI directly (`claude /login`).",
        retryable: false,
      };
    case "oauth_org_not_allowed":
      return {
        code: "auth",
        message:
          "the Claude account's organization is not permitted to use this model",
        retryable: false,
      };
    case "billing_error":
      return {
        code: "budget_exhausted",
        message: "the Claude account reported a billing problem",
        retryable: false,
      };
    case "rate_limit":
      return {
        code: "rate_limit",
        message: "rate limited by the Anthropic API",
        retryable: true,
      };
    case "overloaded":
      return {
        code: "model_unavailable",
        message: "the Anthropic API is overloaded",
        retryable: true,
      };
    case "model_not_found":
      return {
        code: "model_unavailable",
        message: "the requested Claude model is not available to this account",
        retryable: false,
      };
    case "invalid_request":
      return {
        code: "protocol",
        message: "the Anthropic API rejected the request as invalid",
        retryable: false,
      };
    case "server_error":
      return {
        code: "internal",
        message: "the Anthropic API returned a server error",
        retryable: true,
      };
    case "max_output_tokens":
      return {
        code: "internal",
        message: "the model hit its maximum output length",
        retryable: false,
      };
    default:
      return {
        code: "internal",
        message: `Claude Code reported an unknown error (${String(code)})`,
        retryable: false,
      };
  }
}

/** Classify a terminal result failure from its text, HTTP status, and reason. */
export function classifyResultFailure(
  detail: string,
  status: number | undefined,
  terminal: SdkTerminalReason | undefined,
): HarnessError {
  const suffix = detail.trim().length > 0 ? `: ${truncate(detail.trim(), 500)}` : "";

  if (terminal === "aborted_streaming" || terminal === "aborted_tools") {
    return { code: "interrupted", message: `the turn was interrupted${suffix}`, retryable: false };
  }
  if (terminal === "budget_exhausted") {
    return { code: "budget_exhausted", message: `budget exhausted${suffix}`, retryable: false };
  }
  if (terminal === "prompt_too_long") {
    return {
      code: "protocol",
      message: `the assembled prompt exceeds the model's context window${suffix}`,
      retryable: false,
    };
  }
  if (terminal === "max_turns") {
    return {
      code: "internal",
      message: `Claude Code stopped after reaching the turn limit${suffix}`,
      retryable: false,
    };
  }

  if (status !== undefined) {
    const fromStatus = classifyStatus(status, suffix);
    if (fromStatus) return fromStatus;
  }
  return classifyText(detail, suffix);
}

function classifyStatus(status: number, suffix: string): HarnessError | undefined {
  if (status === 401 || status === 403) {
    return {
      code: "auth",
      message: `Claude Code is not authenticated (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      code: "rate_limit",
      message: `rate limited by the Anthropic API (HTTP 429)${suffix}`,
      retryable: true,
    };
  }
  if (status === 404) {
    return {
      code: "model_unavailable",
      message: `model not found (HTTP 404)${suffix}`,
      retryable: false,
    };
  }
  if (status === 529 || status === 503 || status === 502 || status === 504) {
    return {
      code: "model_unavailable",
      message: `the Anthropic API is unavailable (HTTP ${status})${suffix}`,
      retryable: true,
    };
  }
  if (status >= 400 && status < 500) {
    return {
      code: "protocol",
      message: `the Anthropic API rejected the request (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status >= 500) {
    return {
      code: "internal",
      message: `Anthropic API server error (HTTP ${status})${suffix}`,
      retryable: true,
    };
  }
  return undefined;
}

const AUTH_MARKERS =
  /(authentication|unauthorized|invalid[ _-]?api[ _-]?key|oauth|not logged in|please (run )?\/?login|log ?in to claude|no credentials|credential)/i;
const RATE_MARKERS = /(rate[ _-]?limit|too many requests|usage limit reached|429)/i;
const OVERLOAD_MARKERS = /(overloaded|service unavailable|502|503|529)/i;
const BILLING_MARKERS = /(credit balance|insufficient credits|billing|payment required|402)/i;
const MODEL_MARKERS = /(model .*not (found|available)|unknown model|invalid model)/i;

/**
 * Classify a free-text failure. Reading an error *message* is not reading a
 * credential — nothing here inspects the environment or any token value.
 */
export function classifyText(detail: string, suffix = ""): HarnessError {
  const text = detail ?? "";
  const tail = suffix.length > 0 ? suffix : text.trim().length > 0 ? `: ${truncate(text.trim(), 500)}` : "";

  if (AUTH_MARKERS.test(text)) {
    return {
      code: "auth",
      message:
        `Claude Code could not authenticate${tail}. Braid never handles Anthropic ` +
        `credentials — sign in with the \`claude\` CLI directly.`,
      retryable: false,
    };
  }
  if (BILLING_MARKERS.test(text)) {
    return { code: "budget_exhausted", message: `the Claude account cannot be billed${tail}`, retryable: false };
  }
  if (RATE_MARKERS.test(text)) {
    return { code: "rate_limit", message: `rate limited by the Anthropic API${tail}`, retryable: true };
  }
  if (OVERLOAD_MARKERS.test(text)) {
    return { code: "model_unavailable", message: `the Anthropic API is unavailable${tail}`, retryable: true };
  }
  if (MODEL_MARKERS.test(text)) {
    return { code: "model_unavailable", message: `the requested Claude model is unavailable${tail}`, retryable: false };
  }
  return { code: "internal", message: `Claude Code failed${tail}`, retryable: false };
}

function classifyThrown(err: unknown): HarnessError {
  const detail = describe(err);
  const classified = classifyText(detail);
  if (classified.code !== "internal") return classified;
  return {
    code: "internal",
    message: `Claude Agent SDK failure: ${detail}`,
    retryable: false,
    cause: err,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────

type SdkToolResultContent = Extract<
  Exclude<SdkPromptContent, string>[number],
  { type: "tool_result" }
>["content"];

/** Flatten a tool_result payload into the string braid's event contract wants. */
function renderToolResult(content: SdkToolResultContent): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return safeJson(content);

  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block) {
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
        continue;
      }
      if (block.type === "image") {
        parts.push("[image]");
        continue;
      }
    }
    parts.push(safeJson(block));
  }
  return parts.join("\n");
}

function errorEvent(error: HarnessError): AgentEvent {
  return { type: "error", error };
}

function numberOr(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return safeJson(err);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function hashProject(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 12);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Mirror an external abort onto the per-query controller. Returns unsubscribe. */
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
