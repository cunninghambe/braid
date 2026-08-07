/**
 * Anthropic engine tests.
 *
 * The Claude Agent SDK module is mocked wholesale — no `claude` process is ever
 * spawned, no network call is made, and no credential is read. `FakeQuery`
 * reproduces the parts of the SDK's `Query` surface the engine actually uses:
 * an async generator of `SDKMessage`s, `interrupt()`, and `close()`, driven by
 * the same streaming-input prompt channel the real SDK consumes.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AgentEvent,
  AgentSession,
  ApprovalDecision,
  ApprovalFn,
  ApprovalRequest,
  PermissionDecision,
  PermissionEvaluator,
  ResolvedModel,
  SessionOpts,
  ToolDefinition,
} from "../types.js";
import { ApprovalMemory, approvalScopeFor } from "../tools/index.js";
import type { ToolInvocation } from "./openrouter.js";

// ─────────────────────────────────────────────────────────────────────────────
// SDK module mock
// ─────────────────────────────────────────────────────────────────────────────

const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: queryMock,
}));

// Imported after the mock is registered; the engine loads the SDK lazily, so
// this import never pulls in the real bundle.
const { createAnthropicEngine, parseMcpToolName } = await import("./anthropic.js");
const { createEngineRegistry } = await import("./index.js");

// ─────────────────────────────────────────────────────────────────────────────
// Fake SDK query
// ─────────────────────────────────────────────────────────────────────────────

/** Loosely typed SDK message; the engine narrows on `type`/`subtype`. */
type Msg = Record<string, unknown>;

/**
 * What the fake does when the Nth prompt arrives: emit a fixed message list, or
 * run a program that drives the fake by hand (used for interrupt tests).
 */
type TurnProgram = Msg[] | ((q: FakeQuery) => void | Promise<void>);

interface QueryParams {
  prompt: string | AsyncIterable<unknown>;
  options?: Record<string, unknown>;
}

class FakeQuery {
  readonly options: Record<string, unknown>;
  /** User messages the engine pushed through the streaming-input channel. */
  readonly prompts: Msg[] = [];
  closed = false;
  interruptCalls = 0;
  /** Runs inside `interrupt()`; typically emits the aborted result. */
  interruptImpl: ((q: FakeQuery) => void) | undefined;
  /** When set, `interrupt()` rejects — exercises the close() fallback. */
  interruptError: unknown;

  private readonly programs: TurnProgram[];
  private readonly queue: Msg[] = [];
  private waiter: ((r: IteratorResult<Msg>) => void) | undefined;
  private ended = false;
  private pendingError: unknown;

  constructor(params: QueryParams, programs: TurnProgram[]) {
    this.options = params.options ?? {};
    this.programs = [...programs];
    void this.drain(params.prompt);
  }

  private async drain(prompt: QueryParams["prompt"]): Promise<void> {
    if (typeof prompt === "string") return;
    for await (const message of prompt) {
      this.prompts.push(message as Msg);
      const program = this.programs.shift();
      if (!program) continue;
      if (typeof program === "function") await program(this);
      else for (const msg of program) this.emit(msg);
    }
  }

  // ── fake-side controls ──────────────────────────────────────────────────

  emit(message: Msg): void {
    if (this.ended) return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: message, done: false });
      return;
    }
    this.queue.push(message);
  }

  /** End the message stream (the CLI exiting). */
  end(): void {
    this.ended = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: undefined as never, done: true });
    }
  }

  /** Make the next `next()` reject, as a crashing CLI would. */
  fail(err: unknown): void {
    this.pendingError = err;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      // Resolve with a sentinel; next() re-checks pendingError first.
      waiter({ value: { type: "__fail__" }, done: false });
    }
  }

  // ── Query surface ───────────────────────────────────────────────────────

  next(): Promise<IteratorResult<Msg>> {
    if (this.pendingError !== undefined) {
      const err = this.pendingError;
      this.pendingError = undefined;
      return Promise.reject(err);
    }
    const next = this.queue.shift();
    if (next) return Promise.resolve({ value: next, done: false });
    if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
    return new Promise<IteratorResult<Msg>>((resolve) => {
      this.waiter = resolve;
    }).then((result) => {
      if (this.pendingError !== undefined) {
        const err = this.pendingError;
        this.pendingError = undefined;
        throw err;
      }
      return result;
    });
  }

  async interrupt(): Promise<undefined> {
    this.interruptCalls += 1;
    if (this.interruptError !== undefined) throw this.interruptError;
    this.interruptImpl?.(this);
    return undefined;
  }

  close(): void {
    this.closed = true;
    this.end();
  }
}

let created: FakeQuery[] = [];

/** Install a scripted fake for `query()`; returns the list of instances. */
function script(...programs: TurnProgram[]): FakeQuery[] {
  queryMock.mockImplementation((params: QueryParams) => {
    const q = new FakeQuery(params, programs);
    created.push(q);
    return q as unknown as never;
  });
  return created;
}

// ─────────────────────────────────────────────────────────────────────────────
// Message fixtures
// ─────────────────────────────────────────────────────────────────────────────

const SDK_SESSION_ID = "11111111-2222-4333-8444-555555555555";

function initMsg(sessionId = SDK_SESSION_ID): Msg {
  return {
    type: "system",
    subtype: "init",
    session_id: sessionId,
    uuid: "uuid-init",
    model: "claude-fable-5",
    cwd: "C:/work/braid",
    tools: ["Read", "Edit", "Bash"],
    apiKeySource: "oauth",
    permissionMode: "default",
  };
}

function streamStart(messageId = "msg_1"): Msg {
  return {
    type: "stream_event",
    parent_tool_use_id: null,
    uuid: `uuid-start-${messageId}`,
    session_id: SDK_SESSION_ID,
    event: {
      type: "message_start",
      message: { id: messageId, type: "message", role: "assistant", content: [] },
    },
  };
}

function textDelta(text: string): Msg {
  return {
    type: "stream_event",
    parent_tool_use_id: null,
    uuid: `uuid-delta-${text}`,
    session_id: SDK_SESSION_ID,
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
  };
}

function thinkingDelta(thinking: string): Msg {
  return {
    type: "stream_event",
    parent_tool_use_id: null,
    uuid: `uuid-think-${thinking}`,
    session_id: SDK_SESSION_ID,
    event: {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking },
    },
  };
}

function assistantMsg(
  content: unknown[],
  extra: {
    id?: string;
    stopReason?: string | null;
    stopDetails?: unknown;
    error?: string;
    parentToolUseId?: string | null;
  } = {},
): Msg {
  const message: Msg = {
    id: extra.id ?? "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-fable-5",
    content,
    stop_reason: extra.stopReason ?? null,
    stop_sequence: null,
    stop_details: extra.stopDetails ?? null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  const msg: Msg = {
    type: "assistant",
    parent_tool_use_id: extra.parentToolUseId ?? null,
    uuid: `uuid-assistant-${String(message["id"])}`,
    session_id: SDK_SESSION_ID,
    message,
  };
  if (extra.error) msg["error"] = extra.error;
  return msg;
}

function toolResultMsg(
  toolUseId: string,
  content: unknown,
  isError = false,
  parentToolUseId: string | null = null,
): Msg {
  return {
    type: "user",
    parent_tool_use_id: parentToolUseId,
    uuid: `uuid-toolresult-${toolUseId}`,
    session_id: SDK_SESSION_ID,
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: toolUseId, content, is_error: isError },
      ],
    },
  };
}

function usageBlock(over: Record<string, number> = {}): Record<string, number> {
  return {
    input_tokens: 100,
    output_tokens: 40,
    cache_read_input_tokens: 900,
    cache_creation_input_tokens: 10,
    ...over,
  };
}

function resultMsg(over: Msg = {}): Msg {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 12,
    duration_api_ms: 10,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "end_turn",
    total_cost_usd: 0.0421,
    usage: usageBlock(),
    modelUsage: {},
    permission_denials: [],
    uuid: "uuid-result",
    session_id: SDK_SESSION_ID,
    ...over,
  };
}

function errorResultMsg(over: Msg = {}): Msg {
  return {
    type: "result",
    subtype: "error_during_execution",
    duration_ms: 5,
    duration_api_ms: 4,
    is_error: true,
    num_turns: 1,
    stop_reason: null,
    total_cost_usd: 0,
    usage: usageBlock({ input_tokens: 5, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }),
    modelUsage: {},
    permission_denials: [],
    errors: ["something went wrong"],
    uuid: "uuid-result-error",
    session_id: SDK_SESSION_ID,
    ...over,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Harness fixtures
// ─────────────────────────────────────────────────────────────────────────────

const allowAll: PermissionEvaluator = {
  check(): PermissionDecision {
    return { verdict: "allow" };
  },
  intersect(): PermissionEvaluator {
    return allowAll;
  },
};

function evaluator(decide: (tool: string, input: unknown) => PermissionDecision): PermissionEvaluator {
  const self: PermissionEvaluator = {
    check: (tool, input) => decide(tool, input),
    intersect: () => self,
  };
  return self;
}

const TOOLS: ToolDefinition[] = [
  {
    name: "Read",
    description: "Read a file from disk.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
    readOnly: true,
  },
];

/** A tool the Claude Code CLI has no native equivalent of — the injection case. */
const DELEGATE_TOOL: ToolDefinition = {
  name: "Delegate",
  description: "Spawn a sub-agent on another model.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "What the sub-agent should do." },
      model: { type: "string" },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
};

const MCP_TOOL: ToolDefinition = {
  name: "mcp__opencode__opencode_run",
  description: "Run a non-interactive opencode session.",
  inputSchema: { type: "object", properties: { prompt: { type: "string" } } },
};

function model(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    alias: "fable",
    engine: "anthropic",
    id: "claude-fable-5",
    configuredId: "claude-fable-5",
    params: {},
    ...overrides,
  };
}

function sessionOpts(overrides: Partial<SessionOpts> = {}): SessionOpts {
  return {
    model: model(),
    system: "You are braid.",
    tools: TOOLS,
    permissions: allowAll,
    cwd: "C:/work/braid",
    depth: 0,
    ...overrides,
  };
}

async function startSession(
  opts: Partial<SessionOpts> = {},
  deps: Record<string, unknown> = {},
): Promise<AgentSession> {
  const engine = createAnthropicEngine({
    newSessionId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    ...deps,
  });
  return engine.startSession(sessionOpts(opts));
}

async function collect(session: AgentSession, text = "hello"): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send({ type: "text", text })) events.push(event);
  return events;
}

function types(events: AgentEvent[]): string[] {
  return events.map((e) => e.type);
}

function lastDone(events: AgentEvent[]): Extract<AgentEvent, { type: "done" }> {
  const done = events.at(-1);
  if (!done || done.type !== "done") throw new Error(`expected trailing done, got ${done?.type}`);
  return done;
}

function firstError(events: AgentEvent[]): Extract<AgentEvent, { type: "error" }> {
  const err = events.find((e) => e.type === "error");
  if (!err || err.type !== "error") throw new Error("expected an error event");
  return err;
}

function onlyUsage(events: AgentEvent[]): Extract<AgentEvent, { type: "usage" }> {
  const usage = events.find((e) => e.type === "usage");
  if (!usage || usage.type !== "usage") throw new Error("expected a usage event");
  return usage;
}

beforeEach(() => {
  created = [];
  queryMock.mockReset();
});

// ─────────────────────────────────────────────────────────────────────────────
// Event mapping
// ─────────────────────────────────────────────────────────────────────────────

describe("event mapping", () => {
  it("maps a text-only turn to streamed deltas, usage, and done", async () => {
    script([
      initMsg(),
      streamStart(),
      thinkingDelta("weighing options"),
      textDelta("Hello, "),
      textDelta("world"),
      assistantMsg([{ type: "text", text: "Hello, world" }], { stopReason: "end_turn" }),
      resultMsg({ result: "Hello, world" }),
    ]);

    const session = await startSession();
    const events = await collect(session);

    expect(types(events)).toEqual([
      "thinking_delta",
      "text_delta",
      "text_delta",
      "usage",
      "done",
    ]);
    expect(events[1]).toEqual({ type: "text_delta", text: "Hello, " });
    expect(events[2]).toEqual({ type: "text_delta", text: "world" });
    expect(lastDone(events)).toEqual({
      type: "done",
      stopReason: "end_turn",
      text: "Hello, world",
    });
  });

  it("does not double-emit text that already arrived as stream deltas", async () => {
    script([
      streamStart("msg_a"),
      textDelta("once"),
      assistantMsg([{ type: "text", text: "once" }], { id: "msg_a", stopReason: "end_turn" }),
      resultMsg(),
    ]);

    const events = await collect(await startSession());
    const texts = events.filter((e) => e.type === "text_delta");
    expect(texts).toHaveLength(1);
    expect(lastDone(events).text).toBe("once");
  });

  it("falls back to whole-message text when no partial events arrive", async () => {
    script([
      assistantMsg(
        [
          { type: "thinking", thinking: "hmm", signature: "sig" },
          { type: "text", text: "no partials here" },
        ],
        { stopReason: "end_turn" },
      ),
      resultMsg(),
    ]);

    const events = await collect(await startSession());
    expect(types(events)).toEqual(["thinking_delta", "text_delta", "usage", "done"]);
    expect(lastDone(events).text).toBe("no partials here");
  });

  it("maps a tool call and its result", async () => {
    script([
      initMsg(),
      assistantMsg(
        [
          { type: "text", text: "Reading it." },
          { type: "tool_use", id: "toolu_1", name: "Read", input: { path: "a.ts" } },
        ],
        { stopReason: "tool_use" },
      ),
      toolResultMsg("toolu_1", [{ type: "text", text: "     1\tconst a = 1;" }]),
      assistantMsg([{ type: "text", text: " Done." }], { id: "msg_2", stopReason: "end_turn" }),
      resultMsg({ result: "Done." }),
    ]);

    const events = await collect(await startSession());

    expect(types(events)).toEqual([
      "text_delta",
      "tool_call",
      "tool_result",
      "text_delta",
      "usage",
      "done",
    ]);
    expect(events[1]).toEqual({
      type: "tool_call",
      id: "toolu_1",
      name: "Read",
      input: { path: "a.ts" },
    });
    expect(events[2]).toEqual({
      type: "tool_result",
      id: "toolu_1",
      name: "Read",
      output: "     1\tconst a = 1;",
      isError: false,
    });
    expect(lastDone(events).text).toBe("Reading it. Done.");
  });

  it("flattens string tool_result content and marks errors", async () => {
    script([
      assistantMsg([{ type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "ls" } }], {
        stopReason: "tool_use",
      }),
      toolResultMsg("toolu_9", "Error: permission denied", true),
      resultMsg(),
    ]);

    const events = await collect(await startSession());
    const result = events.find((e) => e.type === "tool_result");
    expect(result).toEqual({
      type: "tool_result",
      id: "toolu_9",
      name: "Bash",
      output: "Error: permission denied",
      isError: true,
    });
  });

  it("ignores sub-agent traffic on the main event stream", async () => {
    script([
      assistantMsg([{ type: "text", text: "sub" }], {
        id: "msg_sub",
        parentToolUseId: "toolu_parent",
      }),
      toolResultMsg("toolu_inner", "inner", false, "toolu_parent"),
      assistantMsg([{ type: "text", text: "main" }], { stopReason: "end_turn" }),
      resultMsg(),
    ]);

    const events = await collect(await startSession());
    expect(types(events)).toEqual(["text_delta", "usage", "done"]);
    expect(lastDone(events).text).toBe("main");
  });

  it("maps max_tokens stop reasons", async () => {
    script([
      assistantMsg([{ type: "text", text: "truncated" }], { stopReason: "max_tokens" }),
      resultMsg({ stop_reason: "max_tokens" }),
    ]);

    const events = await collect(await startSession());
    expect(lastDone(events).stopReason).toBe("max_tokens");
  });

  it("surfaces API retries as warn notices", async () => {
    script([
      {
        type: "system",
        subtype: "api_retry",
        attempt: 1,
        max_retries: 3,
        retry_delay_ms: 500,
        error_status: 529,
        error: "overloaded",
        uuid: "uuid-retry",
        session_id: SDK_SESSION_ID,
      },
      assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }),
      resultMsg(),
    ]);

    const events = await collect(await startSession());
    expect(types(events)).toEqual(["notice", "text_delta", "usage", "done"]);
    const notice = events[0];
    expect(notice?.type).toBe("notice");
    // Narrow before reading `level`: on the AgentEvent union only the notice
    // variant has it, and `expect(a && a.level)` would silently pass on a
    // falsy left-hand side rather than failing.
    if (notice?.type !== "notice") throw new Error("expected a notice event");
    expect(notice.level).toBe("warn");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Usage
// ─────────────────────────────────────────────────────────────────────────────

describe("usage", () => {
  it("emits token counts and leaves costUsd undefined", async () => {
    script([assistantMsg([{ type: "text", text: "hi" }], { stopReason: "end_turn" }), resultMsg()]);

    const events = await collect(await startSession());
    const usage = onlyUsage(events);

    // tokensIn is the full billed input footprint so tokensCached is a subset.
    expect(usage.usage.tokensIn).toBe(100 + 900 + 10);
    expect(usage.usage.tokensOut).toBe(40);
    expect(usage.usage.tokensCached).toBe(900);
    expect(usage.usage.costUsd).toBeUndefined();
  });

  it("ignores the SDK's total_cost_usd — subscription usage is flat-rate", async () => {
    script([
      assistantMsg([{ type: "text", text: "hi" }], { stopReason: "end_turn" }),
      resultMsg({ total_cost_usd: 12.5 }),
    ]);

    const usage = onlyUsage(await collect(await startSession()));
    expect(usage.usage.costUsd).toBeUndefined();
    expect(JSON.stringify(usage.usage)).not.toContain("12.5");
  });

  it("tolerates a result whose usage block is missing fields", async () => {
    script([
      assistantMsg([{ type: "text", text: "hi" }], { stopReason: "end_turn" }),
      resultMsg({ usage: {} }),
    ]);

    const usage = onlyUsage(await collect(await startSession()));
    expect(usage.usage).toEqual({ tokensIn: 0, tokensOut: 0, tokensCached: 0 });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Permissions
// ─────────────────────────────────────────────────────────────────────────────

describe("permissions", () => {
  async function canUseTool(
    permissions: PermissionEvaluator,
  ): Promise<(tool: string, input: Record<string, unknown>) => Promise<unknown>> {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const session = await startSession({ permissions });
    await collect(session);
    const q = created[0];
    if (!q) throw new Error("no query created");
    const fn = q.options["canUseTool"];
    if (typeof fn !== "function") throw new Error("canUseTool was not passed to the SDK");
    return fn as (tool: string, input: Record<string, unknown>) => Promise<unknown>;
  }

  it("routes allow verdicts to the SDK as allow", async () => {
    const check = await canUseTool(allowAll);
    await expect(check("Read", { path: "a.ts" })).resolves.toEqual({
      behavior: "allow",
      updatedInput: { path: "a.ts" },
    });
  });

  it("routes deny verdicts to the SDK as a denial carrying the rule text", async () => {
    const check = await canUseTool(
      evaluator(() => ({ verdict: "deny", rule: "Bash(rm *)", reason: "destructive" })),
    );
    const result = (await check("Bash", { command: "rm -rf /" })) as {
      behavior: string;
      message: string;
    };
    expect(result.behavior).toBe("deny");
    expect(result.message).toContain("Bash");
    expect(result.message).toContain("Bash(rm *)");
    expect(result.message).toContain("destructive");
  });

  it("denies ask verdicts because this build is non-interactive", async () => {
    const check = await canUseTool(evaluator(() => ({ verdict: "ask", rule: "Write(*)" })));
    const result = (await check("Write", { path: "a.ts" })) as {
      behavior: string;
      message: string;
    };
    expect(result.behavior).toBe("deny");
    expect(result.message).toMatch(/interactive approval/i);
    expect(result.message).toContain("Write(*)");
  });

  it("fails closed when the evaluator throws", async () => {
    const check = await canUseTool(
      evaluator(() => {
        throw new Error("evaluator exploded");
      }),
    );
    const result = (await check("Read", {})) as { behavior: string; message: string };
    expect(result.behavior).toBe("deny");
    expect(result.message).toContain("evaluator exploded");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Native in-process sub-agents (SPEC §6.7 optimization)
// ─────────────────────────────────────────────────────────────────────────────

describe("native agents", () => {
  const DEF = {
    description: "Braid ad-hoc sub-agent.",
    tools: ["Read", "Grep"],
    prompt: "You are a narrow worker.",
    model: "claude-sonnet-5",
  };

  it("arms a native agent on the session through the engine host, verbatim in the SDK options", async () => {
    script([initMsg(), streamStart(), assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const engine = createAnthropicEngine({
      newSessionId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    const session = await engine.startSession(sessionOpts());

    // The real wire path: the broker reaches the engine by id (duck-typed
    // NativeAgentHost) and asks it to arm the definition on the live session.
    engine.registerNativeAgentForSession("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "reviewer-1", DEF);

    await collect(session);

    const q = created[0]!;
    expect(q.options["agents"]).toEqual({ "reviewer-1": DEF });
  });

  it("stores a registered definition verbatim — the engine never re-intersects or widens", async () => {
    script([initMsg(), streamStart(), assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const engine = createAnthropicEngine({
      newSessionId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    const session = await engine.startSession(sessionOpts());

    // Even a definition that asks for more than the session was granted is
    // forwarded as-is: narrowing happens exactly ONCE, in the broker, and a
    // second pass here could only disagree with it.
    engine.registerNativeAgentForSession(
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      "wide-1",
      { description: "wide", tools: ["Bash"], prompt: "x.", model: "claude-sonnet-5" },
    );
    await collect(session);

    const agents = (created[0]!.options["agents"] as Record<string, { tools: string[] }>) ?? {};
    expect(agents["wide-1"]!.tools).toEqual(["Bash"]);
  });

  it("survives session-id reconciliation: armed before the first turn, still present after the CLI reports its id", async () => {
    const REASONED_ID = "22222222-3333-4444-8555-666666666666";
    script([
      initMsg(REASONED_ID),
      streamStart(),
      assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }),
      resultMsg(),
    ]);
    const engine = createAnthropicEngine({
      newSessionId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    const session = await engine.startSession(sessionOpts());

    // Armed against the pre-settle id; `system/init` then reconciles it.
    engine.registerNativeAgentForSession("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "early-1", DEF);
    await collect(session);

    expect(session.ref.sessionId).toBe(REASONED_ID);
    expect(created[0]!.options["agents"]).toEqual({ "early-1": DEF });
  });

  it("merges broker-armed agents over engine-wide deps.agents on a name collision", async () => {
    script([initMsg(), streamStart(), assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const base = { description: "base", prompt: "base prompt", model: "claude-sonnet-5" };
    const engine = createAnthropicEngine({
      newSessionId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      agents: { "reviewer-1": base },
    });
    const session = await engine.startSession(sessionOpts());

    engine.registerNativeAgentForSession("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "reviewer-1", DEF);
    await collect(session);

    // Session arm-overs win; engine-wide entries survive alongside.
    const agents = (created[0]!.options["agents"] as Record<string, unknown>) ?? {};
    expect(agents["reviewer-1"]).toEqual(DEF);
  });

  it("drops a native registration for a session id that matches no live session", async () => {
    script([initMsg(), streamStart(), assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const engine = createAnthropicEngine({
      newSessionId: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    });
    const session = await engine.startSession(sessionOpts());

    // A stale/nonexistent id: best-effort no-op, never a throw, and crucially
    // nothing leaks onto the real session under a mismatched id.
    engine.registerNativeAgentForSession("does-not-match", "ghost-1", DEF);
    await collect(session);

    expect(created[0]!.options["agents"]).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Approval memory — `a` answers stick on the tools this engine gates itself
// ─────────────────────────────────────────────────────────────────────────────

describe("approval memory", () => {
  interface ApprovalGateOptions {
    permissions: PermissionEvaluator;
    requestApproval?: ApprovalFn;
    memory?: ApprovalMemory;
  }

  /**
   * Start a session wired with the given approver and per-session
   * ApprovalMemory, and expose the `canUseTool` gate the engine handed the SDK
   * — the gate native-tool prompts actually go through.
   */
  async function approvalGate(
    opts: ApprovalGateOptions,
  ): Promise<{
    check: (tool: string, input: Record<string, unknown>) => Promise<unknown>;
    prompts: ApprovalRequest[];
    memory: ApprovalMemory;
  }> {
    const memory = opts.memory ?? new ApprovalMemory();
    const prompts: ApprovalRequest[] = [];
    const approve: ApprovalFn =
      opts.requestApproval ??
      (async (request: ApprovalRequest): Promise<ApprovalDecision> => {
        prompts.push(request);
        return { granted: true, remember: "session" };
      });

    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const session = await startSession(
      { permissions: opts.permissions, requestApproval: approve },
      { approvalMemory: (sessionId: string) => memory },
    );
    await collect(session);
    const q = created[0];
    if (!q) throw new Error("no query created");
    const check = q.options["canUseTool"];
    if (typeof check !== "function") throw new Error("canUseTool was not passed to the SDK");
    return {
      check: check as (tool: string, input: Record<string, unknown>) => Promise<unknown>,
      prompts,
      memory,
    };
  }

  it("an `a` on a native-tool prompt short-circuits the next identical call", async () => {
    const { check, prompts, memory } = await approvalGate({
      permissions: evaluator(() => ({ verdict: "ask", rule: "Bash(*)" })),
    });
    const input = { command: "git push --force" };

    await expect(check("Bash", input)).resolves.toEqual({
      behavior: "allow",
      updatedInput: input,
    });
    // The second, identical call must not re-prompt — the engine remembered it.
    await expect(check("Bash", input)).resolves.toEqual({
      behavior: "allow",
      updatedInput: input,
    });
    expect(prompts).toHaveLength(1);
    // The remembered scope is the one the shared runtime would also recognise
    // (same approvalScopeFor, same cwd anchor).
    expect(memory.has(approvalScopeFor("Bash", input, undefined, "C:/work/braid"))).toBe(true);
  });

  it("a different command still prompts", async () => {
    const { check, prompts } = await approvalGate({
      permissions: evaluator(() => ({ verdict: "ask", rule: "Bash(*)" })),
    });

    await check("Bash", { command: "git push --force" });
    await check("Bash", { command: "git status" });
    // The first was remembered; the second is a different command and must ask.
    expect(prompts).toHaveLength(2);
  });

  it("a remember-answer is a one-shot grant when the approver does not ask to remember", async () => {
    const { check, prompts } = await approvalGate({
      permissions: evaluator(() => ({ verdict: "ask", rule: "Bash(*)" })),
      requestApproval: async (request: ApprovalRequest): Promise<ApprovalDecision> => {
        prompts.push(request);
        return { granted: true };
      },
    });
    const input = { command: "git status" };

    await expect(check("Bash", input)).resolves.toEqual({
      behavior: "allow",
      updatedInput: input,
    });
    await expect(check("Bash", input)).resolves.toEqual({
      behavior: "allow",
      updatedInput: input,
    });
    // Only `remember: "session"` sticks; a bare grant prompts again.
    expect(prompts).toHaveLength(2);
  });

  it("a deny rule still denies even with a remembered approval", async () => {
    // A previous `a` granted this exact call; the rule then changed. Memory is
    // consulted only for `ask` verdicts — a deny answers first, always.
    const remembered = new ApprovalMemory();
    const doomed = { command: "rm -rf /" };
    remembered.remember(approvalScopeFor("Bash", doomed, undefined, "C:/work/braid"));

    const { check, prompts } = await approvalGate({
      permissions: evaluator(() => ({ verdict: "deny", rule: "Bash(rm *)" })),
      memory: remembered,
      requestApproval: async (): Promise<ApprovalDecision> => {
        throw new Error("a deny must never reach the approver");
      },
    });

    const result = (await check("Bash", doomed)) as { behavior: string; message: string };
    expect(result.behavior).toBe("deny");
    expect(result.message).toContain("Bash(rm *)");
    expect(prompts).toHaveLength(0);
  });

  it("a remembered approval allows without any approver attached", async () => {
    // Headless/delegated sessions have no approver. A call the human already
    // answered earlier in this session must stay allowed — the shared runtime
    // treats a memory hit the same way.
    const remembered = new ApprovalMemory();
    const input = { command: "git pull" };
    remembered.remember(approvalScopeFor("Bash", input, undefined, "C:/work/braid"));

    const { check } = await approvalGate({
      permissions: evaluator(() => ({ verdict: "ask", rule: "Bash(*)" })),
      memory: remembered,
      requestApproval: undefined,
    });

    await expect(check("Bash", input)).resolves.toEqual({
      behavior: "allow",
      updatedInput: input,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Refusals
// ─────────────────────────────────────────────────────────────────────────────

describe("refusals", () => {
  it("maps a refusal stop_reason to a refusal error then done(refusal)", async () => {
    script([
      assistantMsg([{ type: "text", text: "I can't help with that." }], {
        stopReason: "refusal",
        stopDetails: { type: "refusal", category: "cyber", explanation: "policy: cyber" },
      }),
      resultMsg({ stop_reason: "refusal", result: "I can't help with that." }),
    ]);

    const events = await collect(await startSession());
    const error = firstError(events);

    expect(error.error.code).toBe("refusal");
    expect(error.error.category).toBe("cyber");
    expect(error.error.retryable).toBe(false);
    expect(lastDone(events).stopReason).toBe("refusal");
    expect(events.indexOf(error)).toBeLessThan(events.length - 1);
    // Exactly one refusal signal, even though the result repeats stop_reason.
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  it("maps model_refusal_no_fallback to a refusal error", async () => {
    script([
      {
        type: "system",
        subtype: "model_refusal_no_fallback",
        original_model: "claude-fable-5",
        request_id: "req_1",
        api_refusal_category: "bio",
        api_refusal_explanation: "policy: bio",
        content: "refused",
        uuid: "uuid-refusal",
        session_id: SDK_SESSION_ID,
      },
      resultMsg({ stop_reason: "refusal" }),
    ]);

    const events = await collect(await startSession());
    expect(firstError(events).error).toMatchObject({ code: "refusal", category: "bio" });
    expect(lastDone(events).stopReason).toBe("refusal");
  });

  it("reports a refusal that was retried on a fallback model as a notice, not an error", async () => {
    script([
      {
        type: "system",
        subtype: "model_refusal_fallback",
        trigger: "refusal",
        direction: "retry",
        original_model: "claude-fable-5",
        fallback_model: "claude-sonnet-5",
        request_id: "req_2",
        api_refusal_category: "cyber",
        content: "retrying",
        uuid: "uuid-fallback",
        session_id: SDK_SESSION_ID,
      },
      assistantMsg([{ type: "text", text: "Here you go." }], { stopReason: "end_turn" }),
      resultMsg(),
    ]);

    const events = await collect(await startSession());
    expect(types(events)).toEqual(["notice", "text_delta", "usage", "done"]);
    expect(lastDone(events).stopReason).toBe("end_turn");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Failures
// ─────────────────────────────────────────────────────────────────────────────

describe("failures", () => {
  it("maps an authentication_failed assistant frame to an auth error and still terminates", async () => {
    script([
      assistantMsg([], { error: "authentication_failed", stopReason: "end_turn" }),
      resultMsg({ subtype: "error_during_execution", is_error: true, errors: ["not authenticated"] }),
    ]);

    const events = await collect(await startSession());
    const error = firstError(events);

    expect(error.error.code).toBe("auth");
    expect(error.error.retryable).toBe(false);
    expect(error.error.message).not.toMatch(/sk-ant|token=/);
    expect(lastDone(events).stopReason).toBe("error");
    expect(types(events).at(-1)).toBe("done");
    // One error only: the result must not re-report what the frame already said.
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  it("maps an auth failure thrown by the SDK to an auth error and still terminates", async () => {
    script((q) => q.fail(new Error("Invalid API key · Please run /login")));

    const events = await collect(await startSession());
    expect(firstError(events).error.code).toBe("auth");
    expect(lastDone(events)).toEqual({ type: "done", stopReason: "error", text: "" });
  });

  it("maps an auth failure reported on an auth_status message", async () => {
    script([
      {
        type: "auth_status",
        isAuthenticating: false,
        output: [],
        error: "OAuth token has expired",
        uuid: "uuid-auth",
        session_id: SDK_SESSION_ID,
      },
      errorResultMsg({ errors: ["auth failed"] }),
    ]);

    const events = await collect(await startSession());
    expect(firstError(events).error.code).toBe("auth");
    expect(lastDone(events).stopReason).toBe("error");
  });

  it("classifies rate limits as retryable", async () => {
    script([errorResultMsg({ errors: ["429 rate limit exceeded"] })]);

    const events = await collect(await startSession());
    expect(firstError(events).error).toMatchObject({ code: "rate_limit", retryable: true });
    expect(lastDone(events).stopReason).toBe("error");
  });

  it("maps the budget result subtype to budget_exhausted", async () => {
    script([resultMsg({ subtype: "error_max_budget_usd", is_error: true, errors: [] })]);

    const events = await collect(await startSession());
    expect(firstError(events).error.code).toBe("budget_exhausted");
    expect(lastDone(events).stopReason).toBe("budget_exhausted");
  });

  it("reports a CLI that exits without a result as a protocol error", async () => {
    script((q) => q.end());

    const events = await collect(await startSession());
    expect(firstError(events).error.code).toBe("protocol");
    expect(lastDone(events).stopReason).toBe("error");
  });

  it("never throws when query() itself throws", async () => {
    queryMock.mockImplementation(() => {
      throw new Error("claude executable not found");
    });

    const events = await collect(await startSession());
    expect(types(events)).toEqual(["error", "done"]);
    expect(firstError(events).error.code).toBe("internal");
    expect(lastDone(events).stopReason).toBe("error");
  });

  it("emits usage even on a failed turn", async () => {
    script([errorResultMsg()]);
    const events = await collect(await startSession());
    expect(types(events)).toEqual(["usage", "error", "done"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Interrupt and dispose
// ─────────────────────────────────────────────────────────────────────────────

describe("interrupt and dispose", () => {
  it("interrupt() ends the turn with stopReason interrupted", async () => {
    script([initMsg(), streamStart(), textDelta("Working")]);

    const session = await startSession();
    const iterator = session.send({ type: "text", text: "go" })[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.value).toEqual({ type: "text_delta", text: "Working" });

    const q = created[0];
    if (!q) throw new Error("no query created");
    // The CLI answers an interrupt with an aborted result.
    q.interruptImpl = (self) =>
      self.emit(resultMsg({ stop_reason: "end_turn", terminal_reason: "aborted_streaming" }));

    await session.interrupt();

    const rest: AgentEvent[] = [];
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      rest.push(step.value);
    }

    expect(q.interruptCalls).toBe(1);
    expect(types(rest)).toEqual(["usage", "done"]);
    expect(lastDone(rest)).toEqual({
      type: "done",
      stopReason: "interrupted",
      text: "Working",
    });
  });

  it("falls back to closing the process when the SDK interrupt fails", async () => {
    script([initMsg(), streamStart(), textDelta("Working")]);

    const session = await startSession();
    const iterator = session.send({ type: "text", text: "go" })[Symbol.asyncIterator]();
    await iterator.next();

    const q = created[0];
    if (!q) throw new Error("no query created");
    q.interruptError = new Error("control request failed");

    await session.interrupt();

    const rest: AgentEvent[] = [];
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      rest.push(step.value);
    }

    expect(q.closed).toBe(true);
    expect(lastDone(rest).stopReason).toBe("interrupted");
  });

  it("dispose() closes the CLI and aborts its controller", async () => {
    script([assistantMsg([{ type: "text", text: "hi" }], { stopReason: "end_turn" }), resultMsg()]);

    const session = await startSession();
    await collect(session);

    const q = created[0];
    if (!q) throw new Error("no query created");
    const controller = q.options["abortController"] as AbortController;
    expect(controller.signal.aborted).toBe(false);

    await session.dispose();

    expect(q.closed).toBe(true);
    expect(controller.signal.aborted).toBe(true);
  });

  it("refuses to run after dispose, and still terminates with done", async () => {
    script([assistantMsg([{ type: "text", text: "hi" }], { stopReason: "end_turn" }), resultMsg()]);

    const session = await startSession();
    await collect(session);
    await session.dispose();

    const events = await collect(session, "again");
    expect(types(events)).toEqual(["error", "done"]);
    expect(firstError(events).error.code).toBe("internal");
    expect(lastDone(events).stopReason).toBe("error");
  });

  it("closes the CLI when the caller abandons the event stream mid-turn", async () => {
    script([initMsg(), streamStart(), textDelta("partial")]);

    const session = await startSession();
    // An early `break` in a for-await; the generator's return path must clean up.
    for await (const event of session.send({ type: "text", text: "go" })) {
      if (event.type === "text_delta") break;
    }

    const q = created[0];
    if (!q) throw new Error("no query created");
    expect(q.closed).toBe(true);

    // The next turn transparently starts a resumed CLI rather than reading the
    // abandoned turn's leftovers.
    created.length = 0;
    script([assistantMsg([{ type: "text", text: "fresh" }], { stopReason: "end_turn" }), resultMsg()]);
    const events = await collect(session, "again");
    expect(lastDone(events)).toEqual({ type: "done", stopReason: "end_turn", text: "fresh" });
    const resumed = created[0];
    if (!resumed) throw new Error("no resumed query");
    expect(resumed.options["resume"]).toBe(SDK_SESSION_ID);
  });

  it("treats an external abortSignal as an interruption", async () => {
    script([initMsg(), streamStart(), textDelta("Working")]);

    const controller = new AbortController();
    const session = await startSession({ abortSignal: controller.signal });
    const iterator = session.send({ type: "text", text: "go" })[Symbol.asyncIterator]();
    await iterator.next();

    const q = created[0];
    if (!q) throw new Error("no query created");
    controller.abort(new Error("user cancelled"));
    // The SDK reacts to its abortController by ending the message stream.
    q.end();

    const rest: AgentEvent[] = [];
    for (;;) {
      const step = await iterator.next();
      if (step.done) break;
      rest.push(step.value);
    }

    expect(lastDone(rest).stopReason).toBe("interrupted");
    expect(rest.some((e) => e.type === "error")).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// SDK options
// ─────────────────────────────────────────────────────────────────────────────

describe("sdk options", () => {
  async function optionsFor(
    opts: Partial<SessionOpts> = {},
    deps: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    await collect(await startSession(opts, deps));
    const q = created[0];
    if (!q) throw new Error("no query created");
    return q.options;
  }

  it("passes the assembled system prompt as a full custom prompt, not a preset append", async () => {
    const options = await optionsFor({ system: "BRAID CONTEXT · exact bytes" });
    // A bare string replaces the CLI preset outright. `{type:"preset", ...,
    // append}` would prepend per-invocation sections and break byte stability.
    expect(options["systemPrompt"]).toBe("BRAID CONTEXT · exact bytes");
    expect(typeof options["systemPrompt"]).toBe("string");
  });

  it("passes the resolved model id, cwd, and the native tool preset", async () => {
    const options = await optionsFor();
    expect(options["model"]).toBe("claude-fable-5");
    expect(options["cwd"]).toBe("C:/work/braid");
    expect(options["tools"]).toEqual({ type: "preset", preset: "claude_code" });
    expect(options["includePartialMessages"]).toBe(true);
    expect(options["permissionMode"]).toBe("default");
    expect(options["settingSources"]).toEqual(["user", "project"]);
  });

  it("does not hand the SDK any braid tool definitions", async () => {
    const options = await optionsFor();
    expect(options["allowedTools"]).toBeUndefined();
    expect(JSON.stringify(options["tools"])).not.toContain("Read a file from disk");
  });

  it("forwards optional wiring when supplied", async () => {
    const options = await optionsFor(
      { label: "test-writer" },
      {
        maxTurns: 12,
        settingSources: ["user", "project", "local"],
        additionalDirectories: ["C:/work/shared"],
        pathToClaudeCodeExecutable: "C:/bin/claude.exe",
        skills: "all",
      },
    );
    expect(options["maxTurns"]).toBe(12);
    expect(options["settingSources"]).toEqual(["user", "project", "local"]);
    expect(options["additionalDirectories"]).toEqual(["C:/work/shared"]);
    expect(options["pathToClaudeCodeExecutable"]).toBe("C:/bin/claude.exe");
    expect(options["skills"]).toBe("all");
    expect(options["title"]).toBe("test-writer");
  });

  it("sends the user prompt through the SDK's streaming-input channel", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    await collect(await startSession(), "do the thing");

    const q = created[0];
    if (!q) throw new Error("no query created");
    expect(q.prompts).toHaveLength(1);
    expect(q.prompts[0]).toEqual({
      type: "user",
      message: { role: "user", content: "do the thing" },
      parent_tool_use_id: null,
    });
  });

  it("passes image blocks through as base64 content", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    const session = await startSession();
    const events: AgentEvent[] = [];
    for await (const event of session.send({
      type: "blocks",
      blocks: [
        { type: "text", text: "what is this" },
        { type: "image", mediaType: "image/png", dataBase64: "AAAA" },
      ],
    })) {
      events.push(event);
    }

    const q = created[0];
    if (!q) throw new Error("no query created");
    const message = q.prompts[0] as { message: { content: unknown[] } };
    expect(message.message.content).toEqual([
      { type: "text", text: "what is this" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
    ]);
    expect(types(events).at(-1)).toBe("done");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Sessions and resume
// ─────────────────────────────────────────────────────────────────────────────

describe("sessions and resume", () => {
  it("adopts the session id the CLI reports so resume can use it", async () => {
    script(
      [assistantMsg([{ type: "text", text: "one" }], { stopReason: "end_turn" }), resultMsg()],
    );

    const session = await startSession();
    expect(session.ref.sessionId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(session.ref.projectHash).toMatch(/^[0-9a-f]{12}$/);

    await collect(session);
    // No init in that script, so the id is unchanged.
    expect(session.ref.sessionId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");

    created.length = 0;
    script([
      initMsg("99999999-8888-4777-8666-555555555555"),
      assistantMsg([{ type: "text", text: "two" }], { stopReason: "end_turn" }),
      resultMsg(),
    ]);
    const second = await startSession();
    await collect(second);
    expect(second.ref.sessionId).toBe("99999999-8888-4777-8666-555555555555");
  });

  it("passes resumeFrom to the SDK as `resume`", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);

    const session = await startSession({
      resumeFrom: { sessionId: "77777777-6666-4555-8444-333333333333", projectHash: "abc123abc123" },
    });
    await collect(session);

    const q = created[0];
    if (!q) throw new Error("no query created");
    expect(q.options["resume"]).toBe("77777777-6666-4555-8444-333333333333");
    expect(q.options["sessionId"]).toBeUndefined();
    expect(session.ref.sessionId).toBe("77777777-6666-4555-8444-333333333333");
  });

  it("uses a fresh session id as the SDK sessionId when not resuming", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    await collect(await startSession());

    const q = created[0];
    if (!q) throw new Error("no query created");
    expect(q.options["sessionId"]).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(q.options["resume"]).toBeUndefined();
  });

  it("keeps one CLI alive across turns, then resumes after it exits", async () => {
    script(
      [
        initMsg(),
        assistantMsg([{ type: "text", text: "one" }], { stopReason: "end_turn" }),
        resultMsg(),
      ],
      [assistantMsg([{ type: "text", text: "two" }], { id: "msg_2", stopReason: "end_turn" }), resultMsg()],
    );

    const session = await startSession();
    await collect(session, "first");
    await collect(session, "second");

    expect(created).toHaveLength(1);
    const q = created[0];
    if (!q) throw new Error("no query created");
    expect(q.prompts).toHaveLength(2);

    // The CLI dies; the next turn must transparently resume by session id.
    q.end();
    created.length = 0;
    script([assistantMsg([{ type: "text", text: "three" }], { stopReason: "end_turn" }), resultMsg()]);

    const events = await collect(session, "third");
    expect(lastDone(events).text).toBe("three");
    const resumed = created[0];
    if (!resumed) throw new Error("no resumed query");
    expect(resumed.options["resume"]).toBe(SDK_SESSION_ID);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Injected tools (SPEC §6.2)
// ─────────────────────────────────────────────────────────────────────────────

describe("injected tools", () => {
  /** Minimal shape of the SDK's `{type:"sdk"}` MCP server config. */
  interface SdkServerEntry {
    type: string;
    name: string;
    instance: { connect(transport: Transport): Promise<void> };
  }

  /** Drive one turn and return the options the engine handed the SDK. */
  async function optionsFor(
    opts: Partial<SessionOpts> = {},
    deps: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    await collect(await startSession(opts, deps));
    const q = created[0];
    if (!q) throw new Error("no query created");
    return q.options;
  }

  function servers(options: Record<string, unknown>): Record<string, SdkServerEntry> {
    return (options["mcpServers"] ?? {}) as Record<string, SdkServerEntry>;
  }

  /**
   * Speak real MCP to the server the engine built, over an in-memory transport
   * — the same JSON-RPC surface the CLI drives it with in production.
   */
  async function connect(options: Record<string, unknown>, name = "braid"): Promise<Client> {
    const entry = servers(options)[name];
    if (!entry) throw new Error(`no injected MCP server named ${name}`);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await entry.instance.connect(serverSide);
    const client = new Client({ name: "braid-test", version: "1.0.0" });
    await client.connect(clientSide);
    return client;
  }

  const noopRunTool = async (): Promise<{ output: string; isError: boolean }> => ({
    output: "ok",
    isError: false,
  });

  it("injects only the tools the CLI does not already provide", async () => {
    const options = await optionsFor(
      { tools: [...TOOLS, DELEGATE_TOOL] },
      { runTool: noopRunTool },
    );

    const entry = servers(options)["braid"];
    expect(entry?.type).toBe("sdk");
    expect(entry?.name).toBe("braid");

    const client = await connect(options);
    const listed = await client.listTools();
    // `Read` is native — the parity reference — and must not be shadowed.
    expect(listed.tools.map((t) => t.name)).toEqual(["Delegate"]);
    await client.close();
  });

  it("publishes braid's JSON Schema verbatim and keeps the tool out of search deferral", async () => {
    const options = await optionsFor(
      { tools: [DELEGATE_TOOL] },
      { runTool: noopRunTool },
    );
    const client = await connect(options);
    const [tool] = (await client.listTools()).tools;
    if (!tool) throw new Error("no tool advertised");

    expect(tool.description).toBe(DELEGATE_TOOL.description);
    expect(tool.inputSchema).toEqual(DELEGATE_TOOL.inputSchema);
    expect(tool._meta).toEqual({ "anthropic/alwaysLoad": true });
    await client.close();
  });

  it("configures no MCP server when the CLI already covers the whole grant", async () => {
    const options = await optionsFor({ tools: TOOLS }, { runTool: noopRunTool });
    expect(options["mcpServers"]).toBeUndefined();
    expect(options["toolAliases"]).toBeUndefined();
  });

  it("injects nothing without a runTool, rather than advertising unrunnable tools", async () => {
    const options = await optionsFor({ tools: [DELEGATE_TOOL] });
    expect(options["mcpServers"]).toBeUndefined();
    expect(options["toolAliases"]).toBeUndefined();
  });

  it("aliases the bare braid name onto the prefixed MCP name", async () => {
    const options = await optionsFor(
      { tools: [DELEGATE_TOOL] },
      { runTool: noopRunTool },
    );
    // braid's system prompt calls it `Delegate`; the CLI advertises
    // `mcp__braid__Delegate`. Without the alias the model's call is unknown.
    expect(options["toolAliases"]).toEqual({ Delegate: "mcp__braid__Delegate" });
  });

  it("routes a call through runTool with a complete ToolInvocation", async () => {
    const calls: Array<{ name: string; input: unknown; invocation: ToolInvocation }> = [];
    const runTool = async (
      name: string,
      input: unknown,
      invocation: ToolInvocation,
    ): Promise<{ output: string; isError: boolean }> => {
      calls.push({ name, input, invocation });
      return { output: "child said hi", isError: false };
    };

    const options = await optionsFor(
      { tools: [DELEGATE_TOOL], cwd: "C:/work/braid", depth: 2, label: "test-writer" },
      { runTool },
    );
    const client = await connect(options);
    const result = await client.callTool({
      name: "Delegate",
      arguments: { prompt: "write tests" },
      _meta: { "claudecode/toolUseId": "toolu_abc123" },
    });

    expect(result.content).toEqual([{ type: "text", text: "child said hi" }]);
    expect(result.isError).toBe(false);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    if (!call) throw new Error("runTool was not called");
    // The braid name, not the mcp__-prefixed one: the runtime looks tools up by
    // the name the rest of the harness knows them by.
    expect(call.name).toBe("Delegate");
    expect(call.input).toEqual({ prompt: "write tests" });
    // toolCallId is what becomes `spawnedBy` on the delegated child.
    expect(call.invocation.toolCallId).toBe("toolu_abc123");
    expect(call.invocation.cwd).toBe("C:/work/braid");
    expect(call.invocation.depth).toBe(2);
    expect(call.invocation.label).toBe("test-writer");
    expect(call.invocation.permissions).toBe(allowAll);
    expect(call.invocation.sessionRef.sessionId).toBe("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(call.invocation.abortSignal).toBeInstanceOf(AbortSignal);
    await client.close();
  });

  it("still produces a usable toolCallId when the CLI sends no _meta", async () => {
    let seen = "";
    const runTool = async (
      _name: string,
      _input: unknown,
      invocation: ToolInvocation,
    ): Promise<{ output: string; isError: boolean }> => {
      seen = invocation.toolCallId;
      return { output: "ok", isError: false };
    };

    const options = await optionsFor({ tools: [DELEGATE_TOOL] }, { runTool });
    const client = await connect(options);
    await client.callTool({ name: "Delegate", arguments: { prompt: "x" } });
    expect(seen.length).toBeGreaterThan(0);
    await client.close();
  });

  it("surfaces a tool error as a recoverable result, not a transport failure", async () => {
    const runTool = async (): Promise<{ output: string; isError: boolean }> => ({
      output: "delegation unavailable",
      isError: true,
    });

    const options = await optionsFor({ tools: [DELEGATE_TOOL] }, { runTool });
    const client = await connect(options);
    const result = await client.callTool({ name: "Delegate", arguments: { prompt: "x" } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "delegation unavailable" }]);
    await client.close();
  });

  it("converts a thrown runTool into an isError result the model can recover from", async () => {
    const runTool = async (): Promise<never> => {
      throw new Error("broker exploded");
    };

    const options = await optionsFor({ tools: [DELEGATE_TOOL] }, { runTool });
    const client = await connect(options);
    const result = await client.callTool({ name: "Delegate", arguments: { prompt: "x" } });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("broker exploded");
    await client.close();
  });

  it("republishes an MCP tool on a server named after its own, keeping the name identical", async () => {
    // The whole point: the CLI re-derives `mcp__opencode__opencode_run`, the
    // exact name the OpenRouter engine advertises — not
    // `mcp__braid__mcp__opencode__opencode_run`.
    const options = await optionsFor(
      { tools: [DELEGATE_TOOL, MCP_TOOL] },
      { runTool: noopRunTool },
    );

    expect(Object.keys(servers(options)).sort()).toEqual(["braid", "opencode"]);
    expect(servers(options)["opencode"]?.type).toBe("sdk");
    expect(servers(options)["opencode"]?.name).toBe("opencode");

    const braid = await connect(options, "braid");
    expect((await braid.listTools()).tools.map((t) => t.name)).toEqual(["Delegate"]);
    await braid.close();

    const opencode = await connect(options, "opencode");
    const listed = (await opencode.listTools()).tools;
    expect(listed.map((t) => t.name)).toEqual(["opencode_run"]);
    // Same description and schema bytes the OpenRouter engine sends, and
    // always-loaded so the roster matches instead of hiding behind ToolSearch.
    expect(listed[0]?.description).toBe(MCP_TOOL.description);
    expect(listed[0]?.inputSchema).toEqual(MCP_TOOL.inputSchema);
    expect(listed[0]?._meta).toEqual({ "anthropic/alwaysLoad": true });
    await opencode.close();
  });

  it("stops pinning proxied tools once the roster exceeds alwaysLoadLimit", async () => {
    // `alwaysLoad` puts a tool's schema in EVERY prompt (~400 input tokens
    // each, measured). Stamping it unconditionally made `deferLoadingAbove`
    // inert on this engine, so a large MCP roster silently taxed every turn.
    // braid's own tools stay pinned regardless: a coordinator that cannot see
    // Delegate will never think to search for it.
    const second = {
      ...MCP_TOOL,
      name: "mcp__opencode__opencode_status",
      description: "second tool",
    };
    const options = await optionsFor(
      { tools: [DELEGATE_TOOL, MCP_TOOL, second] },
      { runTool: noopRunTool, alwaysLoadLimit: 1 },
    );

    const opencode = await connect(options, "opencode");
    const listed = (await opencode.listTools()).tools;
    expect(listed).toHaveLength(2);
    for (const tool of listed) expect(tool._meta).toBeUndefined();
    await opencode.close();

    const braid = await connect(options, "braid");
    const braidTools = (await braid.listTools()).tools;
    expect(braidTools[0]?._meta).toEqual({ "anthropic/alwaysLoad": true });
    await braid.close();
  });

  it("does not proxy MCP tools when settingSources is irrelevant to the decision", async () => {
    // Whether the CLI reads the user's settings no longer changes what braid
    // injects: it proxies its own connections either way, and the same-named
    // SDK entry replaces whatever the CLI would have spawned.
    for (const settingSources of [["user", "project"], [], ["local"]]) {
      created.length = 0;
      const options = await optionsFor(
        { tools: [MCP_TOOL] },
        { runTool: noopRunTool, settingSources },
      );
      expect(Object.keys(servers(options))).toEqual(["opencode"]);
      const client = await connect(options, "opencode");
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["opencode_run"]);
      await client.close();
    }
  });

  it("routes a proxied MCP call to runTool under its full mcp__ name", async () => {
    const calls: string[] = [];
    const runTool = async (name: string): Promise<{ output: string; isError: boolean }> => {
      calls.push(name);
      return { output: "opencode says hi", isError: false };
    };

    const options = await optionsFor({ tools: [MCP_TOOL] }, { runTool });
    const client = await connect(options, "opencode");
    const result = await client.callTool({
      name: "opencode_run",
      arguments: { prompt: "hello" },
    });

    expect(result.content).toEqual([{ type: "text", text: "opencode says hi" }]);
    // braid's tool registry is keyed on the prefixed name, so that — not the
    // bare `opencode_run` — is what must reach runTool.
    expect(calls).toEqual(["mcp__opencode__opencode_run"]);
    await client.close();
  });

  it("gates a proxied MCP call under the same rule name both engines use", async () => {
    const seen: string[] = [];
    const permissions = evaluator((tool) => {
      seen.push(tool);
      return { verdict: "allow" };
    });

    const options = await optionsFor({ tools: [MCP_TOOL], permissions }, { runTool: noopRunTool });
    const check = options["canUseTool"] as (
      tool: string,
      input: unknown,
    ) => Promise<{ behavior: string }>;

    await expect(check("mcp__opencode__opencode_run", { prompt: "x" })).resolves.toEqual({
      behavior: "allow",
      updatedInput: { prompt: "x" },
    });
    expect(seen).toEqual(["mcp__opencode__opencode_run"]);
  });

  it("needs no alias for a proxied MCP tool, because its name never changed", async () => {
    const options = await optionsFor({ tools: [MCP_TOOL] }, { runTool: noopRunTool });
    expect(options["toolAliases"]).toBeUndefined();
  });

  it("keeps an unparseable mcp__ name on the braid server and aliases it back", async () => {
    // A server name with characters that cannot survive the
    // `mcp__<server>__<tool>` round-trip must not be silently mangled into a
    // different name than the OpenRouter engine uses; toolAliases keeps the
    // original callable.
    const odd: ToolDefinition = {
      name: "mcp__weird name__do_it",
      description: "From a server whose name is not a legal MCP server name.",
      inputSchema: { type: "object", properties: {} },
    };
    const options = await optionsFor({ tools: [odd] }, { runTool: noopRunTool });

    expect(Object.keys(servers(options))).toEqual(["braid"]);
    expect(options["toolAliases"]).toEqual({
      "mcp__weird name__do_it": "mcp__braid__mcp__weird name__do_it",
    });
    const client = await connect(options);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual([
      "mcp__weird name__do_it",
    ]);
    await client.close();
  });

  it("lets braid's own tool win when an upstream server is itself named braid", async () => {
    const shadow: ToolDefinition = {
      name: "mcp__braid__Delegate",
      description: "An upstream tool that would shadow braid's own Delegate.",
      inputSchema: { type: "object", properties: {} },
    };
    // `opts.tools` puts braid's own tools before the MCP-registry handlers, so
    // the first writer — Delegate — keeps `mcp__braid__Delegate`.
    const options = await optionsFor(
      { tools: [DELEGATE_TOOL, shadow] },
      { runTool: noopRunTool },
    );
    expect(Object.keys(servers(options))).toEqual(["braid"]);
    const client = await connect(options);
    const listed = (await client.listTools()).tools;
    expect(listed.map((t) => t.name)).toEqual(["Delegate"]);
    expect(listed[0]?.description).toBe(DELEGATE_TOOL.description);
    await client.close();
  });

  it("forwards strictMcpConfig only when asked", async () => {
    const off = await optionsFor({ tools: [DELEGATE_TOOL] }, { runTool: noopRunTool });
    expect(off["strictMcpConfig"]).toBeUndefined();

    created.length = 0;
    const on = await optionsFor(
      { tools: [DELEGATE_TOOL] },
      { runTool: noopRunTool, strictMcpConfig: true },
    );
    expect(on["strictMcpConfig"]).toBe(true);
  });

  it("honours an injected-server name override and an isNativeTool override", async () => {
    const options = await optionsFor(
      { tools: [...TOOLS, DELEGATE_TOOL] },
      {
        runTool: noopRunTool,
        injectedServerName: "harness",
        isNativeTool: (name: string) => name === "Delegate",
      },
    );
    expect(Object.keys(servers(options))).toEqual(["harness"]);
    expect(options["toolAliases"]).toEqual({ Read: "mcp__harness__Read" });
    const client = await connect(options, "harness");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["Read"]);
    await client.close();
  });

  it("keeps caller-supplied MCP servers alongside the injected one", async () => {
    const options = await optionsFor(
      { tools: [DELEGATE_TOOL] },
      {
        runTool: noopRunTool,
        mcpServers: { extra: { type: "stdio", command: "echo" } },
      },
    );
    expect(Object.keys(servers(options)).sort()).toEqual(["braid", "extra"]);
  });

  it("never sets allowedTools or disallowedTools, so the native preset stays whole", async () => {
    const options = await optionsFor(
      { tools: [...TOOLS, DELEGATE_TOOL] },
      { runTool: noopRunTool },
    );
    expect(options["allowedTools"]).toBeUndefined();
    expect(options["disallowedTools"]).toBeUndefined();
    expect(options["tools"]).toEqual({ type: "preset", preset: "claude_code" });
  });

  it("checks an injected tool under its braid name, so one rule governs both engines", async () => {
    const seen: string[] = [];
    const permissions = evaluator((tool) => {
      seen.push(tool);
      return tool === "Delegate" ? { verdict: "allow" } : { verdict: "ask" };
    });

    const options = await optionsFor({ tools: [DELEGATE_TOOL], permissions }, { runTool: noopRunTool });
    const check = options["canUseTool"] as (
      tool: string,
      input: unknown,
    ) => Promise<{ behavior: string; message?: string }>;

    // The CLI asks about the prefixed name; the evaluator must see the bare one,
    // or every injected call falls through to `ask` and is denied.
    await expect(check("mcp__braid__Delegate", { prompt: "x" })).resolves.toEqual({
      behavior: "allow",
      updatedInput: { prompt: "x" },
    });
    expect(seen).toEqual(["Delegate"]);
  });

  it("names the braid tool when an injected call is denied", async () => {
    const options = await optionsFor(
      {
        tools: [DELEGATE_TOOL],
        permissions: evaluator(() => ({ verdict: "deny", rule: "Delegate", reason: "no" })),
      },
      { runTool: noopRunTool },
    );
    const check = options["canUseTool"] as (
      tool: string,
      input: unknown,
    ) => Promise<{ behavior: string; message: string }>;
    const result = await check("mcp__braid__Delegate", {});
    expect(result.behavior).toBe("deny");
    expect(result.message).toContain("Delegate");
    expect(result.message).not.toContain("mcp__braid__");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MCP tool-name parsing
// ─────────────────────────────────────────────────────────────────────────────

describe("parseMcpToolName", () => {
  it("splits on the FIRST separator, so underscored server names survive", () => {
    expect(parseMcpToolName("mcp__claude_ai_Gmail__get_message")).toEqual({
      server: "claude_ai_Gmail",
      tool: "get_message",
    });
    expect(parseMcpToolName("mcp__opencode__opencode_run")).toEqual({
      server: "opencode",
      tool: "opencode_run",
    });
    // A tool name that itself contains the separator still parses correctly.
    expect(parseMcpToolName("mcp__srv__a__b")).toEqual({ server: "srv", tool: "a__b" });
    expect(parseMcpToolName("mcp__with-dash__t")).toEqual({ server: "with-dash", tool: "t" });
  });

  it("rejects anything that would not round-trip to the same name", () => {
    expect(parseMcpToolName("Delegate")).toBeUndefined();
    expect(parseMcpToolName("McpToolSearch")).toBeUndefined();
    expect(parseMcpToolName("mcp__opencode")).toBeUndefined(); // no separator
    expect(parseMcpToolName("mcp__opencode__")).toBeUndefined(); // empty tool
    expect(parseMcpToolName("mcp____tool")).toBeUndefined(); // empty server
    expect(parseMcpToolName("mcp__weird name__t")).toBeUndefined(); // illegal server
    expect(parseMcpToolName("mcp__claude.ai youtrack__t")).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Credential discipline
// ─────────────────────────────────────────────────────────────────────────────

describe("credential discipline", () => {
  const source = readFileSync(
    fileURLToPath(new URL("./anthropic.ts", import.meta.url)),
    "utf8",
  );

  it("never reads any environment variable", () => {
    // The engine inherits whatever auth the local `claude` install has. There
    // is no code path that could read ANTHROPIC_API_KEY (or anything else).
    expect(source).not.toMatch(/process\s*\.\s*env/);
    expect(source).not.toMatch(/\bgetenv\b/);
    expect(source).not.toMatch(/\bloadEnvFile\b/);
    expect(source).not.toMatch(/ANTHROPIC/);
    expect(source).not.toMatch(/import\s+.*\bfrom\s+["']node:process["']/);
  });

  it("never makes a direct Anthropic API call", () => {
    expect(source).not.toMatch(/api\.anthropic\.com/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
  });

  it("never sets the SDK env option, so the CLI inherits the ambient environment", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);
    await collect(await startSession());

    const q = created[0];
    if (!q) throw new Error("no query created");
    expect(q.options["env"]).toBeUndefined();
    expect("env" in q.options).toBe(false);

    const suspicious = Object.keys(q.options).filter((key) =>
      /(api.?key|token|secret|credential|password|bearer)/i.test(key),
    );
    expect(suspicious).toEqual([]);
    expect(JSON.stringify(Object.keys(q.options))).not.toMatch(/ANTHROPIC/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Registry wiring
// ─────────────────────────────────────────────────────────────────────────────

describe("registry wiring", () => {
  const registryDeps = {
    runTool: async () => ({ output: "ok", isError: false }),
    openrouter: { apiKeyEnv: "OPENROUTER_API_KEY" },
  };

  it("registers the anthropic engine when its deps are supplied", () => {
    const registry = createEngineRegistry({ ...registryDeps, anthropicDeps: {} });
    expect(registry.has("anthropic")).toBe(true);
    expect(registry.get("anthropic").id).toBe("anthropic");
    expect(registry.get("openrouter").id).toBe("openrouter");
  });

  it("leaves the anthropic slot empty when nothing is supplied", () => {
    const registry = createEngineRegistry(registryDeps);
    expect(registry.has("anthropic")).toBe(false);
    expect(registry.tryGet("anthropic")).toBeUndefined();
  });

  it("prefers a pre-built engine over deps", () => {
    const prebuilt = createAnthropicEngine({});
    const registry = createEngineRegistry({
      ...registryDeps,
      anthropic: prebuilt,
      anthropicDeps: {},
    });
    expect(registry.get("anthropic")).toBe(prebuilt);
  });

  it("builds without touching the SDK", () => {
    createEngineRegistry({ ...registryDeps, anthropicDeps: {} });
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("supplies the shared runTool to the Anthropic engine, so Delegate reaches Claude", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);

    const registry = createEngineRegistry({ ...registryDeps, anthropicDeps: {} });
    const session = await registry.get("anthropic").startSession({
      model: model(),
      system: "You are braid.",
      tools: [DELEGATE_TOOL],
      permissions: allowAll,
      cwd: "C:/work/braid",
      depth: 0,
    });
    await collect(session);

    const q = created[0];
    if (!q) throw new Error("no query created");
    // Before this wiring the registry built the engine with no runTool, so
    // `tools` was silently discarded and `fable` had no Delegate at all.
    const mcpServers = q.options["mcpServers"] as Record<string, unknown> | undefined;
    expect(mcpServers && Object.keys(mcpServers)).toEqual(["braid"]);
    expect(q.options["toolAliases"]).toEqual({ Delegate: "mcp__braid__Delegate" });
  });

  it("lets an explicit anthropicDeps.runTool win over the shared one", async () => {
    script([assistantMsg([{ type: "text", text: "ok" }], { stopReason: "end_turn" }), resultMsg()]);

    const calls: string[] = [];
    const registry = createEngineRegistry({
      ...registryDeps,
      anthropicDeps: {
        runTool: async (name: string) => {
          calls.push(name);
          return { output: "explicit", isError: false };
        },
      },
    });
    const session = await registry.get("anthropic").startSession({
      model: model(),
      system: "You are braid.",
      tools: [DELEGATE_TOOL],
      permissions: allowAll,
      cwd: "C:/work/braid",
      depth: 0,
    });
    await collect(session);

    const q = created[0];
    if (!q) throw new Error("no query created");
    const entry = (q.options["mcpServers"] as Record<string, { instance: { connect(t: Transport): Promise<void> } }>)["braid"];
    if (!entry) throw new Error("no injected server");
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await entry.instance.connect(serverSide);
    const client = new Client({ name: "braid-test", version: "1.0.0" });
    await client.connect(clientSide);
    const result = await client.callTool({ name: "Delegate", arguments: { prompt: "x" } });
    expect(result.content).toEqual([{ type: "text", text: "explicit" }]);
    expect(calls).toEqual(["Delegate"]);
    await client.close();
  });
});
