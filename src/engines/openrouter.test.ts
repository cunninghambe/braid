import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEngineRegistry } from "./index.js";
import type { RunToolFn, ToolInvocation } from "./index.js";
import { createOpenRouterEngine } from "./openrouter.js";
import type { OpenRouterEngineDeps } from "./openrouter.js";
import type {
  AgentEvent,
  AgentSession,
  CostBudget,
  PermissionDecision,
  PermissionEvaluator,
  ResolvedModel,
  SessionOpts,
  ToolDefinition,
} from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// SSE fixtures
// ─────────────────────────────────────────────────────────────────────────────

const encoder = new TextEncoder();

/** One complete SSE frame. */
function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function textChunk(content: string): unknown {
  return { id: "gen-1", choices: [{ index: 0, delta: { content } }] };
}

function finishChunk(reason: string): unknown {
  return { id: "gen-1", choices: [{ index: 0, delta: {}, finish_reason: reason }] };
}

function usageChunk(usage: Record<string, unknown>): unknown {
  return { id: "gen-1", choices: [], usage };
}

function toolCallChunk(
  index: number,
  fields: { id?: string; name?: string; args?: string },
): unknown {
  const fn: Record<string, string> = {};
  if (fields.name !== undefined) fn["name"] = fields.name;
  if (fields.args !== undefined) fn["arguments"] = fields.args;
  const call: Record<string, unknown> = { index, type: "function", function: fn };
  if (fields.id !== undefined) call["id"] = fields.id;
  return { id: "gen-1", choices: [{ index: 0, delta: { tool_calls: [call] } }] };
}

/** Build a streaming Response from raw wire pieces (chunk boundaries matter). */
function sseResponse(
  pieces: string[],
  init?: { status?: number; headers?: Record<string, string>; leaveOpen?: boolean },
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(encoder.encode(piece));
      if (!init?.leaveOpen) controller.close();
    },
  });
  return new Response(stream, {
    status: init?.status ?? 200,
    headers: { "content-type": "text/event-stream", ...(init?.headers ?? {}) },
  });
}

function errorResponse(status: number, body: string, headers?: Record<string, string>): Response {
  return new Response(body, { status, headers: headers ?? {} });
}

/** A well-formed one-shot text turn. */
function plainTextTurn(text: string, usage?: Record<string, unknown>): Response {
  const pieces = [
    ": OPENROUTER PROCESSING\n\n",
    frame(textChunk(text)),
    frame(finishChunk("stop")),
  ];
  if (usage) pieces.push(frame(usageChunk(usage)));
  pieces.push("data: [DONE]\n\n");
  return sseResponse(pieces);
}

// ─────────────────────────────────────────────────────────────────────────────
// Harness fixtures
// ─────────────────────────────────────────────────────────────────────────────

interface FetchCall {
  url: string;
  init: RequestInit;
  body: Record<string, unknown>;
}

let fetchCalls: FetchCall[] = [];
let fetchSpy: ReturnType<typeof vi.fn>;
const realFetch = globalThis.fetch;

/** Queue responses; each fetch pops the next factory. */
function mockFetch(responses: Array<() => Response>): void {
  const queue = [...responses];
  fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
    fetchCalls.push({
      url,
      init,
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
    });
    const next = queue.shift();
    if (!next) throw new Error(`unexpected fetch call #${fetchCalls.length}`);
    return next();
  });
  globalThis.fetch = fetchSpy as unknown as typeof fetch;
}

const allowAll: PermissionEvaluator = {
  check(): PermissionDecision {
    return { verdict: "allow" };
  },
  intersect(): PermissionEvaluator {
    return allowAll;
  },
};

const TOOLS: ToolDefinition[] = [
  {
    name: "Read",
    description: "Read a file from disk.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    readOnly: true,
  },
  {
    name: "Write",
    description: "Write a file to disk.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    },
  },
];

function model(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    alias: "flash",
    engine: "openrouter",
    id: "deepseek/deepseek-v4-flash-0731",
    configuredId: "deepseek/deepseek-v4-flash",
    params: { temperature: 0 },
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

function deps(overrides: Partial<OpenRouterEngineDeps> = {}): OpenRouterEngineDeps {
  return {
    runTool: async () => ({ output: "ok", isError: false }),
    apiKeyEnv: "OPENROUTER_API_KEY",
    env: { OPENROUTER_API_KEY: "sk-test" },
    sleep: async () => undefined,
    random: () => 0.5,
    newSessionId: () => "sess-test",
    ...overrides,
  };
}

async function startSession(
  d: Partial<OpenRouterEngineDeps> = {},
  o: Partial<SessionOpts> = {},
): Promise<AgentSession> {
  const engine = createOpenRouterEngine(deps(d));
  return engine.startSession(sessionOpts(o));
}

async function collect(session: AgentSession, text = "hello"): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of session.send({ type: "text", text })) events.push(event);
  return events;
}

function types(events: AgentEvent[]): string[] {
  return events.map((e) => e.type);
}

function messagesOf(call: FetchCall): Array<Record<string, unknown>> {
  return call.body["messages"] as Array<Record<string, unknown>>;
}

function call(index: number): FetchCall {
  const c = fetchCalls[index];
  if (!c) throw new Error(`no fetch call at index ${index}`);
  return c;
}

beforeEach(() => {
  fetchCalls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

// ─────────────────────────────────────────────────────────────────────────────

describe("openrouter engine — request shape", () => {
  it("streams a plain text turn and terminates with end_turn", async () => {
    mockFetch([() => plainTextTurn("Hello ")]);
    const session = await startSession();
    const events = await collect(session);

    expect(types(events)).toEqual(["text_delta", "done"]);
    expect(events[0]).toEqual({ type: "text_delta", text: "Hello " });
    expect(events[1]).toEqual({ type: "done", stopReason: "end_turn", text: "Hello " });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("sends model, stream, usage accounting, params and OpenAI-format tools", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const session = await startSession();
    await collect(session, "read a file");

    const first = call(0);
    expect(first.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(first.init.method).toBe("POST");
    const headers = first.init.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer sk-test");

    expect(first.body["model"]).toBe("deepseek/deepseek-v4-flash-0731");
    expect(first.body["stream"]).toBe(true);
    expect(first.body["usage"]).toEqual({ include: true });
    expect(first.body["temperature"]).toBe(0); // model.params passthrough
    expect(first.body["tools"]).toEqual([
      {
        type: "function",
        function: {
          name: "Read",
          description: "Read a file from disk.",
          parameters: TOOLS[0]!.inputSchema,
        },
      },
      {
        type: "function",
        function: {
          name: "Write",
          description: "Write a file to disk.",
          parameters: TOOLS[1]!.inputSchema,
        },
      },
    ]);
    expect(messagesOf(first)).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "read a file" },
    ]);
  });

  it("omits tools entirely when the session has none", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const session = await startSession({}, { tools: [] });
    await collect(session);
    expect(call(0).body["tools"]).toBeUndefined();
    expect(call(0).body["tool_choice"]).toBeUndefined();
  });

  it("model.params cannot clobber loop-critical fields", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const session = await startSession(
      {},
      { model: model({ params: { stream: false, messages: [], temperature: 0.7 } }) },
    );
    await collect(session);
    expect(call(0).body["stream"]).toBe(true);
    expect(messagesOf(call(0))).toHaveLength(2);
    expect(call(0).body["temperature"]).toBe(0.7);
  });
});

describe("openrouter engine — tool calling", () => {
  it("executes a tool call, emits events, and iterates to completion", async () => {
    const invocations: Array<{ name: string; input: unknown; ctx: ToolInvocation }> = [];
    const runTool: RunToolFn = async (name, input, ctx) => {
      invocations.push({ name, input, ctx });
      return { output: "1\tconst x = 1;", isError: false };
    };

    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "call_abc", name: "Read", args: "" })),
          frame(toolCallChunk(0, { args: '{"path":"src/a.ts"}' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("It declares x."),
    ]);

    const session = await startSession({ runTool });
    const events = await collect(session);

    expect(types(events)).toEqual(["tool_call", "tool_result", "text_delta", "done"]);
    expect(events[0]).toEqual({
      type: "tool_call",
      id: "call_abc",
      name: "Read",
      input: { path: "src/a.ts" },
    });
    expect(events[1]).toEqual({
      type: "tool_result",
      id: "call_abc",
      name: "Read",
      output: "1\tconst x = 1;",
      isError: false,
    });
    expect(events[3]).toEqual({
      type: "done",
      stopReason: "end_turn",
      text: "It declares x.",
    });

    expect(invocations).toHaveLength(1);
    expect(invocations[0]!.name).toBe("Read");
    expect(invocations[0]!.input).toEqual({ path: "src/a.ts" });
    expect(invocations[0]!.ctx.toolCallId).toBe("call_abc");
    expect(invocations[0]!.ctx.cwd).toBe("C:/work/braid");
    expect(invocations[0]!.ctx.sessionRef.sessionId).toBe("sess-test");
    expect(invocations[0]!.ctx.abortSignal.aborted).toBe(false);

    // Second request carries the assistant tool_calls turn and the tool result.
    const second = messagesOf(call(1));
    expect(second).toHaveLength(4);
    expect(second[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_abc",
          type: "function",
          function: { name: "Read", arguments: '{"path":"src/a.ts"}' },
        },
      ],
    });
    expect(second[3]).toEqual({
      role: "tool",
      tool_call_id: "call_abc",
      name: "Read",
      content: "1\tconst x = 1;",
    });
  });

  it("assembles argument deltas split across TCP reads", async () => {
    let captured: unknown;
    const runTool: RunToolFn = async (_name, input) => {
      captured = input;
      return { output: "written", isError: false };
    };

    // The wire bytes are chopped mid-frame, mid-JSON-string and mid-escape.
    const full =
      frame(toolCallChunk(0, { id: "call_1", name: "Wr" })) +
      frame(toolCallChunk(0, { name: "ite", args: '{"path":"a' })) +
      frame(toolCallChunk(0, { args: '.ts","content":"line1\\' })) +
      frame(toolCallChunk(0, { args: 'nline2"}' })) +
      frame(finishChunk("tool_calls")) +
      "data: [DONE]\n\n";

    const pieces: string[] = [];
    for (let i = 0; i < full.length; i += 17) pieces.push(full.slice(i, i + 17));

    mockFetch([() => sseResponse(pieces), () => plainTextTurn("done")]);

    const session = await startSession({ runTool });
    const events = await collect(session);

    expect(captured).toEqual({ path: "a.ts", content: "line1\nline2" });
    expect(events.find((e) => e.type === "tool_call")).toMatchObject({ name: "Write" });
  });

  it("runs parallel tool calls in stream order", async () => {
    const seen: string[] = [];
    const runTool: RunToolFn = async (name, input) => {
      seen.push(`${name}:${JSON.stringify(input)}`);
      return { output: `ran ${name}`, isError: false };
    };

    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Read", args: '{"path":"a"}' })),
          frame(toolCallChunk(1, { id: "c1", name: "Read", args: '{"path":"b"}' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("both read"),
    ]);

    const session = await startSession({ runTool });
    await collect(session);

    expect(seen).toEqual(['Read:{"path":"a"}', 'Read:{"path":"b"}']);
    const second = messagesOf(call(1));
    expect(second[3]).toMatchObject({ role: "tool", tool_call_id: "c0" });
    expect(second[4]).toMatchObject({ role: "tool", tool_call_id: "c1" });
  });

  it("refuses unknown tools without invoking the runtime", async () => {
    const runTool = vi.fn<RunToolFn>(async () => ({ output: "", isError: false }));
    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Nope", args: "{}" })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("ok"),
    ]);

    const session = await startSession({ runTool });
    const events = await collect(session);

    expect(runTool).not.toHaveBeenCalled();
    const result = events.find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ isError: true });
    expect((result as { output: string }).output).toContain('unknown tool "Nope"');
  });

  it("short-circuits a denied tool call before the runtime sees it", async () => {
    const runTool = vi.fn<RunToolFn>(async () => ({ output: "", isError: false }));
    const denyAll: PermissionEvaluator = {
      check: () => ({ verdict: "deny", rule: "Write(*)", reason: "read-only session" }),
      intersect: () => denyAll,
    };

    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Write", args: '{"path":"a","content":"b"}' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("understood"),
    ]);

    const session = await startSession({ runTool }, { permissions: denyAll });
    const events = await collect(session);

    expect(runTool).not.toHaveBeenCalled();
    const result = events.find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ isError: true });
    expect((result as { output: string }).output).toContain("permission denied");
    expect((result as { output: string }).output).toContain("read-only session");
  });

  it("survives a throwing tool runtime", async () => {
    const runTool: RunToolFn = async () => {
      throw new Error("boom");
    };
    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Read", args: '{"path":"a"}' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("recovered"),
    ]);

    const session = await startSession({ runTool });
    const events = await collect(session);
    const result = events.find((e) => e.type === "tool_result");
    expect(result).toMatchObject({ isError: true });
    expect((result as { output: string }).output).toContain("boom");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });
});

describe("openrouter engine — malformed tool arguments", () => {
  it("issues one repair round-trip on unparseable JSON", async () => {
    const runTool = vi.fn<RunToolFn>(async () => ({ output: "read", isError: false }));

    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "bad_1", name: "Read", args: '{"path": "src/a.ts"' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "good_1", name: "Read", args: '{"path":"src/a.ts"}' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("Recovered."),
    ]);

    const session = await startSession({ runTool });
    const events = await collect(session);

    // The malformed call never reaches the runtime; the good retry does.
    expect(runTool).toHaveBeenCalledTimes(1);
    expect(runTool.mock.calls[0]![1]).toEqual({ path: "src/a.ts" });

    const notice = events.find((e) => e.type === "notice");
    expect(notice).toBeDefined();
    expect((notice as { message: string }).message).toContain("unparseable arguments");

    // The repair message is appended as a tool result for the failed call id.
    const repair = messagesOf(call(1)).at(-1) as Record<string, unknown>;
    expect(repair["role"]).toBe("tool");
    expect(repair["tool_call_id"]).toBe("bad_1");
    expect(String(repair["content"])).toContain("failed validation");
    expect(String(repair["content"])).toContain("Retry the call");

    expect(events.at(-1)).toEqual({
      type: "done",
      stopReason: "end_turn",
      text: "Recovered.",
    });
  });

  it("gives up after three consecutive malformed turns", async () => {
    const malformed = (): Response =>
      sseResponse([
        frame(toolCallChunk(0, { id: "bad", name: "Read", args: "{oops" })),
        frame(finishChunk("tool_calls")),
        "data: [DONE]\n\n",
      ]);

    mockFetch([malformed, malformed, malformed]);
    const session = await startSession();
    const events = await collect(session);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const error = events.find((e) => e.type === "error");
    expect(error).toMatchObject({ type: "error", error: { code: "protocol", retryable: false } });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "error" });
  });

  it("treats empty arguments as an empty object", async () => {
    let captured: unknown = "unset";
    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Read", args: "" })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("ok"),
    ]);
    const session = await startSession({
      runTool: async (_n, input) => {
        captured = input;
        return { output: "ok", isError: false };
      },
    });
    await collect(session);
    expect(captured).toEqual({});
  });
});

describe("openrouter engine — usage and cost", () => {
  it("computes cost from pricing with cached-token discount", async () => {
    mockFetch([
      () =>
        plainTextTurn("hi", {
          prompt_tokens: 1000,
          completion_tokens: 50,
          total_tokens: 1050,
          prompt_tokens_details: { cached_tokens: 800 },
        }),
    ]);

    const session = await startSession(
      {},
      {
        model: model({
          pricing: {
            promptUsd: 0.000001, // $1.00 / M
            completionUsd: 0.000002, // $2.00 / M
            cachedInputUsd: 0.0000002, // $0.20 / M
          },
        }),
      },
    );
    const events = await collect(session);

    const usage = events.find((e) => e.type === "usage");
    expect(usage).toBeDefined();
    const u = (usage as { usage: { tokensIn: number; tokensOut: number; tokensCached: number; costUsd?: number } }).usage;
    expect(u.tokensIn).toBe(1000);
    expect(u.tokensOut).toBe(50);
    expect(u.tokensCached).toBe(800);
    // 200 fresh @ $1/M + 800 cached @ $0.20/M + 50 out @ $2/M
    expect(u.costUsd).toBeCloseTo(0.0002 + 0.00016 + 0.0001, 12);
  });

  it("defaults cached tokens to zero and prices them at the prompt rate when unpriced", async () => {
    mockFetch([
      () => plainTextTurn("hi", { prompt_tokens: 100, completion_tokens: 10 }),
    ]);
    const session = await startSession(
      {},
      { model: model({ pricing: { promptUsd: 0.00001, completionUsd: 0.00002 } }) },
    );
    const events = await collect(session);
    const u = (events.find((e) => e.type === "usage") as { usage: { tokensCached: number; costUsd?: number } }).usage;
    expect(u.tokensCached).toBe(0);
    expect(u.costUsd).toBeCloseTo(0.001 + 0.0002, 12);
  });

  it("falls back to the provider-reported cost when pricing is unknown", async () => {
    mockFetch([
      () =>
        plainTextTurn("hi", {
          prompt_tokens: 100,
          completion_tokens: 10,
          cost: 0.0042,
          prompt_tokens_details: { cached_tokens: 40 },
        }),
    ]);
    const session = await startSession();
    const events = await collect(session);
    const u = (events.find((e) => e.type === "usage") as { usage: { tokensCached: number; costUsd?: number } }).usage;
    expect(u.tokensCached).toBe(40);
    expect(u.costUsd).toBe(0.0042);
  });

  it("leaves cost undefined when neither pricing nor provider cost is available", async () => {
    mockFetch([() => plainTextTurn("hi", { prompt_tokens: 5, completion_tokens: 1 })]);
    const session = await startSession();
    const events = await collect(session);
    const u = (events.find((e) => e.type === "usage") as { usage: { costUsd?: number } }).usage;
    expect(u.costUsd).toBeUndefined();
  });
});

describe("openrouter engine — cache discipline", () => {
  it("keeps the system + tools prefix byte-identical and history append-only", async () => {
    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Read", args: '{"path":"a"}' })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("done"),
    ]);

    const session = await startSession();
    await collect(session, "first");
    // A second user turn on the same session must not disturb the prefix.
    mockFetch([() => plainTextTurn("second answer")]);
    const carried = fetchCalls.length;
    await collect(session, "second");

    expect(fetchCalls.length).toBeGreaterThan(carried);

    const prefixes = fetchCalls.map((c) => JSON.stringify(messagesOf(c)[0]));
    expect(new Set(prefixes).size).toBe(1);

    const toolBlobs = fetchCalls.map((c) => JSON.stringify(c.body["tools"]));
    expect(new Set(toolBlobs).size).toBe(1);

    // Append-only: every request's messages are a prefix of the next one's.
    for (let i = 1; i < fetchCalls.length; i++) {
      const prev = messagesOf(call(i - 1));
      const next = messagesOf(call(i));
      expect(next.length).toBeGreaterThan(prev.length);
      expect(JSON.stringify(next.slice(0, prev.length))).toBe(JSON.stringify(prev));
    }

    // Nothing timestamp-like leaked into the request.
    expect(JSON.stringify(call(0).body)).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
  });
});

describe("openrouter engine — auth, retries and failures", () => {
  it("starts a session without a key and surfaces auth failure on send", async () => {
    mockFetch([]);
    const engine = createOpenRouterEngine(deps({ env: {} }));
    const session = await engine.startSession(sessionOpts());
    const events = await collect(session);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({
      type: "error",
      error: { code: "auth", retryable: false },
    });
    expect((events[0] as { error: { message: string } }).error.message).toContain(
      "OPENROUTER_API_KEY",
    );
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "error" });
  });

  it("retries 429 with backoff and honours retry-after", async () => {
    const sleep = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(
      async () => undefined,
    );
    mockFetch([
      () => errorResponse(429, "slow down", { "retry-after": "2" }),
      () => plainTextTurn("finally"),
    ]);

    const session = await startSession({ sleep });
    const events = await collect(session);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls[0]![0]).toBe(2000); // retry-after wins over jitter
    expect(events.some((e) => e.type === "notice")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn", text: "finally" });
  });

  it("retries 5xx up to the attempt cap then reports a retryable error", async () => {
    const sleep = vi.fn<(ms: number, signal: AbortSignal) => Promise<void>>(
      async () => undefined,
    );
    mockFetch([
      () => errorResponse(503, "upstream down"),
      () => errorResponse(503, "upstream down"),
      () => errorResponse(503, "upstream down"),
    ]);

    const session = await startSession({ sleep });
    const events = await collect(session);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "model_unavailable", retryable: true },
    });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "error" });
  });

  it("never retries 400 or 401", async () => {
    mockFetch([() => errorResponse(400, "bad tool schema")]);
    let events = await collect(await startSession());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "protocol", retryable: false },
    });

    fetchCalls = [];
    mockFetch([() => errorResponse(401, "no key")]);
    events = await collect(await startSession());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "auth", retryable: false },
    });
  });

  it("maps an in-band stream error to a harness error", async () => {
    mockFetch([
      () =>
        sseResponse([
          frame(textChunk("partial")),
          frame({ error: { code: 429, message: "provider rate limit" } }),
          "data: [DONE]\n\n",
        ]),
    ]);
    const session = await startSession();
    const events = await collect(session);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "rate_limit", retryable: true },
    });
  });

  it("reports max_tokens when the provider truncates the turn", async () => {
    mockFetch([
      () => sseResponse([frame(textChunk("cut")), frame(finishChunk("length")), "data: [DONE]\n\n"]),
    ]);
    const events = await collect(await startSession());
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "max_tokens" });
  });
});

describe("openrouter engine — interruption and budget", () => {
  it("interrupt mid-stream ends the turn cleanly", async () => {
    mockFetch([
      () =>
        sseResponse([": OPENROUTER PROCESSING\n\n", frame(textChunk("thinking..."))], {
          leaveOpen: true,
        }),
    ]);

    const session = await startSession();
    const events: AgentEvent[] = [];
    for await (const event of session.send({ type: "text", text: "go" })) {
      events.push(event);
      if (event.type === "text_delta") await session.interrupt();
    }

    expect(types(events)).toEqual(["text_delta", "done"]);
    expect(events.at(-1)).toEqual({
      type: "done",
      stopReason: "interrupted",
      text: "thinking...",
    });
  });

  it("honours an externally supplied abort signal", async () => {
    const controller = new AbortController();
    mockFetch([
      () => sseResponse([frame(textChunk("partial"))], { leaveOpen: true }),
    ]);

    const session = await startSession({}, { abortSignal: controller.signal });
    const events: AgentEvent[] = [];
    for await (const event of session.send({ type: "text", text: "go" })) {
      events.push(event);
      if (event.type === "text_delta") controller.abort();
    }

    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "interrupted" });
  });

  it("stops the loop when the budget is exhausted", async () => {
    const charged: number[] = [];
    const budget: CostBudget = {
      limitUsd: 0.0001,
      spentUsd: () => 0,
      remainingUsd: () => 0,
      charge(usd) {
        charged.push(usd);
        return false;
      },
    };

    // The turn asks for a tool, but the budget stop must pre-empt execution.
    const runTool = vi.fn<RunToolFn>(async () => ({ output: "x", isError: false }));
    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Read", args: '{"path":"a"}' })),
          frame(finishChunk("tool_calls")),
          frame(usageChunk({ prompt_tokens: 100, completion_tokens: 10, cost: 0.5 })),
          "data: [DONE]\n\n",
        ]),
    ]);

    const session = await startSession({ runTool }, { budget });
    const events = await collect(session);

    expect(charged).toEqual([0.5]);
    expect(runTool).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "budget_exhausted" });
  });

  it("keeps going while the budget allows", async () => {
    const budget: CostBudget = {
      limitUsd: 10,
      spentUsd: () => 0,
      remainingUsd: () => 10,
      charge: () => true,
    };
    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "c0", name: "Read", args: '{"path":"a"}' })),
          frame(finishChunk("tool_calls")),
          frame(usageChunk({ prompt_tokens: 10, completion_tokens: 1, cost: 0.01 })),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("all done"),
    ]);
    const session = await startSession({}, { budget });
    const events = await collect(session);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });

  it("refuses to run after dispose", async () => {
    mockFetch([]);
    const session = await startSession();
    await session.dispose();
    const events = await collect(session);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({ type: "error", error: { code: "internal" } });
  });
});

describe("engine registry", () => {
  it("registers the openrouter engine and reports unknown ids", () => {
    const registry = createEngineRegistry({
      runTool: async () => ({ output: "", isError: false }),
      openrouter: { apiKeyEnv: "OPENROUTER_API_KEY" },
    });

    expect(registry.has("openrouter")).toBe(true);
    expect(registry.get("openrouter").id).toBe("openrouter");
    expect(registry.has("anthropic")).toBe(false);
    expect(registry.tryGet("anthropic")).toBeUndefined();
    expect(() => registry.get("anthropic")).toThrow(/no engine registered/);
  });

  it("accepts a late-registered anthropic engine", () => {
    const registry = createEngineRegistry({
      runTool: async () => ({ output: "", isError: false }),
      openrouter: { apiKeyEnv: "OPENROUTER_API_KEY" },
    });
    const stub = {
      id: "anthropic" as const,
      startSession: async (): Promise<AgentSession> => {
        throw new Error("not implemented");
      },
    };
    registry.register(stub);
    expect(registry.get("anthropic")).toBe(stub);
    expect(Object.keys(registry.engines).sort()).toEqual(["anthropic", "openrouter"]);
  });
});

describe("multimodal input", () => {
  it("maps image blocks to data-URI image_url parts", async () => {
    mockFetch([() => plainTextTurn("saw it")]);
    const session = await startSession();
    const events: AgentEvent[] = [];
    for await (const event of session.send({
      type: "blocks",
      blocks: [
        { type: "text", text: "what is this?" },
        { type: "image", mediaType: "image/png", dataBase64: "AAAA" },
      ],
    })) {
      events.push(event);
    }

    expect(messagesOf(call(0))[1]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "what is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ],
    });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });
});
