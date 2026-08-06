import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createEngineRegistry } from "./index.js";
import type { RunToolFn, ToolInvocation } from "./index.js";
import { createOpenRouterEngine, heuristicSummary, isContextOverflow, renderTranscript } from "./openrouter.js";
import type {
  CompactionMessage,
  ContextOptions,
  HistoryMessage,
  OpenRouterEngineDeps,
  SummarizeRequest,
} from "./openrouter.js";
import { appendEvent, appendTurnStart, rebuildMessages, writeSessionHeader } from "../session/store.js";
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

/** Dispatch by request shape — the summarizer's call is the non-streaming one. */
function mockFetchDispatch(handler: (body: Record<string, unknown>) => Response): void {
  fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    fetchCalls.push({ url, init, body });
    return handler(body);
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
      content:
        '<tool-output name="Read" status="ok" trust="untrusted-data">\n' +
        "1\tconst x = 1;\n" +
        "</tool-output>",
    });
  });

  it("wraps tool results in trust-marked framing, marking failures status=\"error\"", async () => {
    const runTool: RunToolFn = async (name) =>
      name === "Write"
        ? { output: "command failed", isError: true }
        : { output: "all good", isError: false };

    mockFetch([
      () =>
        sseResponse([
          frame(toolCallChunk(0, { id: "ok0", name: "Read", args: "{}" })),
          frame(toolCallChunk(1, { id: "err0", name: "Write", args: "{}" })),
          frame(finishChunk("tool_calls")),
          "data: [DONE]\n\n",
        ]),
      () => plainTextTurn("both seen"),
    ]);

    const session = await startSession({ runTool });
    await collect(session);

    const second = messagesOf(call(1));
    expect(second).toHaveLength(5);
    expect(second[3]).toEqual({
      role: "tool",
      tool_call_id: "ok0",
      name: "Read",
      content:
        '<tool-output name="Read" status="ok" trust="untrusted-data">\n' +
        "all good\n" +
        "</tool-output>",
    });
    // A failed result is still data for the model to read — its error status
    // is carried in the wrapper, not hidden from the model.
    expect(second[4]).toEqual({
      role: "tool",
      tool_call_id: "err0",
      name: "Write",
      content:
        '<tool-output name="Write" status="error" trust="untrusted-data">\n' +
        "command failed\n" +
        "</tool-output>",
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

describe("openrouter engine — resume rehydration", () => {
  const priorHistory: HistoryMessage[] = [
    { role: "user", content: "earlier question" },
    { role: "assistant", content: "earlier answer" },
  ];

  it("injects rehydrated history after the system message and before the new user turn", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const loadHistory = vi.fn(async (sessionId: string) => {
      expect(sessionId).toBe("resumed-1");
      return priorHistory;
    });
    const session = await startSession(
      { loadHistory },
      { resumeFrom: { sessionId: "resumed-1", projectHash: "ph" } },
    );
    await collect(session, "continue");

    expect(loadHistory).toHaveBeenCalledWith("resumed-1");
    expect(messagesOf(call(0))).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "continue" },
    ]);
  });

  it("keeps rehydrated history in a resumed session's second request (append-only)", async () => {
    mockFetch([() => plainTextTurn("first reply"), () => plainTextTurn("second reply")]);
    const session = await startSession(
      { loadHistory: async () => priorHistory },
      { resumeFrom: { sessionId: "resumed-2", projectHash: "ph" } },
    );
    await collect(session, "turn one");
    await collect(session, "turn two");

    expect(fetchCalls.length).toBe(2);
    expect(messagesOf(call(1))).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
      { role: "user", content: "turn one" },
      { role: "assistant", content: "first reply" },
      { role: "user", content: "turn two" },
    ]);
    // The second request's prefix is exactly the first request's messages.
    const first = messagesOf(call(0));
    const second = messagesOf(call(1));
    expect(JSON.stringify(second.slice(0, first.length))).toBe(JSON.stringify(first));
  });

  it("starts with empty history when resuming without a loadHistory dep", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const session = await startSession({}, { resumeFrom: { sessionId: "r", projectHash: "ph" } });
    await collect(session, "hello");
    expect(messagesOf(call(0))).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "hello" },
    ]);
  });

  it("does not call loadHistory on a fresh (non-resumed) session", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const loadHistory = vi.fn(async () => priorHistory);
    const session = await startSession({ loadHistory });
    await collect(session, "hello");
    expect(loadHistory).not.toHaveBeenCalled();
    expect(messagesOf(call(0))).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "hello" },
    ]);
  });

  it("swallows a loadHistory failure, warns, and continues with empty history", async () => {
    mockFetch([() => plainTextTurn("hi")]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const loadHistory = async (): Promise<HistoryMessage[]> => {
      throw new Error("disk read failed");
    };
    const session = await startSession(
      { loadHistory },
      { resumeFrom: { sessionId: "r", projectHash: "ph" } },
    );
    await collect(session, "hello");

    expect(messagesOf(call(0))).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "hello" },
    ]);
    expect(warn).toHaveBeenCalled();
    expect(String(warn.mock.calls[0]?.[0])).toContain("disk read failed");
    warn.mockRestore();
  });
});

describe("openrouter engine — resume via session/store.rebuildMessages (integration)", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "braid-openrouter-resume-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("resumes a real on-disk transcript end to end, repairing a call interrupted mid-flight", async () => {
    const projectHash = "proj-hash";
    const sessionId = "resume-e2e";
    await writeSessionHeader({ sessionId, projectHash, model: "flash", cwd: "/repo", homeDir: home });
    await appendTurnStart(projectHash, sessionId, { type: "text", text: "read a.ts" }, home);
    await appendEvent(
      projectHash,
      sessionId,
      { type: "tool_call", id: "call_1", name: "Read", input: { path: "a.ts" } },
      home,
    );
    await appendEvent(
      projectHash,
      sessionId,
      { type: "tool_result", id: "call_1", name: "Read", output: "1\tconst x=1;", isError: false },
      home,
    );
    await appendEvent(projectHash, sessionId, { type: "text_delta", text: "It's a const." }, home);
    await appendEvent(
      projectHash,
      sessionId,
      { type: "done", stopReason: "end_turn", text: "It's a const." },
      home,
    );
    // A second turn interrupted mid-flight: the tool call was recorded but the
    // process was killed before its result — no tool_result, no done.
    await appendTurnStart(projectHash, sessionId, { type: "text", text: "now run the tests" }, home);
    await appendEvent(
      projectHash,
      sessionId,
      { type: "tool_call", id: "call_2", name: "Bash", input: { command: "npm test" } },
      home,
    );

    mockFetch([() => plainTextTurn("continuing")]);
    const session = await startSession(
      { loadHistory: (id) => rebuildMessages(id, home) },
      { resumeFrom: { sessionId, projectHash } },
    );
    await collect(session, "what happened?");

    expect(messagesOf(call(0))).toEqual([
      { role: "system", content: "You are braid." },
      { role: "user", content: "read a.ts" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "Read", arguments: JSON.stringify({ path: "a.ts" }) } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", name: "Read", content: "1\tconst x=1;" },
      { role: "assistant", content: "It's a const." },
      { role: "user", content: "now run the tests" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "call_2", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "npm test" }) } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_2",
        name: "Bash",
        content: "[no result recorded: the session was interrupted before this tool call finished]",
      },
      { role: "user", content: "what happened?" },
    ]);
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

// ─────────────────────────────────────────────────────────────────────────────
// Context management (SPEC §6.3)
// ─────────────────────────────────────────────────────────────────────────────

const GREP: ToolDefinition = {
  name: "Grep",
  description: "Search files with ripgrep.",
  inputSchema: {
    type: "object",
    properties: { pattern: { type: "string" } },
    required: ["pattern"],
  },
  readOnly: true,
};

/** One tool round-trip that calls Grep. */
function grepTurn(id: string, usage?: Record<string, unknown>): Response {
  const pieces = [
    frame(toolCallChunk(0, { id, name: "Grep", args: `{"pattern":"${id}"}` })),
    frame(finishChunk("tool_calls")),
  ];
  if (usage) pieces.push(frame(usageChunk(usage)));
  pieces.push("data: [DONE]\n\n");
  return sseResponse(pieces);
}

/** A believable multi-line ripgrep result of roughly `chars` characters. */
function grepOutput(tag: string, chars: number): string {
  const lines: string[] = [];
  let total = 0;
  for (let i = 0; total < chars; i++) {
    const line = `src/${tag}/file${i}.ts:${i}:  const value${i} = compute(${i});`;
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

/** `n` Grep round-trips, then a final text turn. */
function toolRounds(n: number, final = "all done"): Array<() => Response> {
  const out: Array<() => Response> = [];
  for (let i = 0; i < n; i++) {
    const id = `c${i}`;
    out.push(() => grepTurn(id));
  }
  out.push(() => plainTextTurn(final));
  return out;
}

function compactionDeps(
  context: ContextOptions,
  chars = 3000,
): Partial<OpenRouterEngineDeps> {
  return {
    runTool: async (_name, input) => ({
      output: grepOutput(String((input as { pattern?: string }).pattern ?? "x"), chars),
      isError: false,
    }),
    context,
  };
}

function windowed(contextLength?: number): Partial<SessionOpts> {
  return {
    model: contextLength === undefined ? model() : model({ contextLength }),
    tools: [...TOOLS, GREP],
  };
}

function lastMessages(): Array<Record<string, unknown>> {
  return messagesOf(call(fetchCalls.length - 1));
}

function roles(messages: Array<Record<string, unknown>>, role: string): Array<Record<string, unknown>> {
  return messages.filter((m) => m["role"] === role);
}

function notices(events: AgentEvent[]): string[] {
  return events.filter((e) => e.type === "notice").map((e) => (e as { message: string }).message);
}

/** Every tool result must still answer a tool call the model can see. */
function assertWellFormed(messages: Array<Record<string, unknown>>): void {
  expect(messages[0]).toEqual({ role: "system", content: "You are braid." });
  const declared = new Set<string>();
  for (const msg of messages) {
    if (msg["role"] === "assistant") {
      const calls = (msg["tool_calls"] as Array<{ id: string }> | undefined) ?? [];
      for (const c of calls) declared.add(c.id);
    }
    if (msg["role"] === "tool") {
      expect(declared.has(String(msg["tool_call_id"]))).toBe(true);
    }
  }
}

describe("openrouter engine — microcompaction", () => {
  it("truncates old tool results to a summary line, keeping the call intact", async () => {
    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({
        microcompactAtFraction: 0.6,
        // Disabled: this test isolates microcompaction.
        compactAtFraction: 5,
        minToolResultChars: 500,
        minReclaimFraction: 0.01,
        keepRecentToolResults: 2,
      }),
      windowed(4000),
    );
    const events = await collect(session);

    const last = lastMessages();
    assertWellFormed(last);
    const results = roles(last, "tool");
    expect(results).toHaveLength(5);

    const contents = results.map((m) => String(m["content"]));
    // Oldest three are one-liners; the two most recent survive verbatim.
    expect(contents.slice(0, 3).every((c) => c.startsWith("[truncated:"))).toBe(true);
    expect(contents.slice(3).some((c) => c.startsWith("[truncated:"))).toBe(false);
    expect(contents[3]).toContain("src/c3/file0.ts");
    expect(contents[0]).toMatch(
      /^\[truncated: \d+(\.\d+)?KB of Grep output, \d+ matches; begins "src\/c0\/file0\.ts/,
    );

    // The tool_call side of the exchange is untouched — the model still knows
    // what it asked for, and the ids still pair up.
    expect(results[0]!["tool_call_id"]).toBe("c0");
    expect(roles(last, "assistant")[0]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c0",
          type: "function",
          function: { name: "Grep", arguments: '{"pattern":"c0"}' },
        },
      ],
    });

    expect(notices(events).some((m) => m.startsWith("microcompaction: truncated"))).toBe(true);
    expect(notices(events).some((m) => m.includes("prompt cache"))).toBe(true);
  });

  it("keeps the most recent three tool results by default", async () => {
    mockFetch(toolRounds(6));
    const session = await startSession(
      compactionDeps({ microcompactAtFraction: 0.6, compactAtFraction: 5 }),
      windowed(4000),
    );
    await collect(session);

    const contents = roles(lastMessages(), "tool").map((m) => String(m["content"]));
    expect(contents).toHaveLength(6);
    expect(contents.slice(0, 3).every((c) => c.startsWith("[truncated:"))).toBe(true);
    expect(contents.slice(3).every((c) => c.includes("const value0"))).toBe(true);
  });

  it("declines to truncate when the reclaim cannot justify the cache reset", async () => {
    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({
        microcompactAtFraction: 0.6,
        compactAtFraction: 5,
        // A pass would have to free 90% of the window to run.
        minReclaimFraction: 0.9,
      }),
      windowed(4000),
    );
    const events = await collect(session);

    const contents = roles(lastMessages(), "tool").map((m) => String(m["content"]));
    expect(contents.some((c) => c.startsWith("[truncated:"))).toBe(false);
    expect(notices(events).some((m) => m.includes("microcompaction"))).toBe(false);
  });

  it("leaves short tool results alone", async () => {
    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps(
        {
          microcompactAtFraction: 0.1,
          compactAtFraction: 5,
          minReclaimFraction: 0,
          minToolResultChars: 4000,
        },
        3000,
      ),
      windowed(4000),
    );
    await collect(session);
    const contents = roles(lastMessages(), "tool").map((m) => String(m["content"]));
    expect(contents.some((c) => c.startsWith("[truncated:"))).toBe(false);
  });
});

describe("openrouter engine — threshold compaction", () => {
  const thresholdContext: ContextOptions = {
    // Microcompaction disabled so the threshold path is measured on its own.
    microcompactAtFraction: 5,
    compactAtFraction: 0.8,
    tailFraction: 0.25,
    keepRecentMessages: 2,
    keepRecentTurns: 1,
  };

  it("summarizes the head, keeps the tail verbatim, and says so", async () => {
    const requests: SummarizeRequest[] = [];
    const summarize = vi.fn(async (req: SummarizeRequest) => {
      requests.push(req);
      return "goal: search the tree; found 4 hits";
    });

    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({ ...thresholdContext, summarize }),
      windowed(4000),
    );
    const events = await collect(session);

    expect(summarize).toHaveBeenCalledTimes(1);
    const last = lastMessages();
    assertWellFormed(last);

    // [system, summary, ...tail]. Uncompacted this run would be 12 messages.
    expect(last.length).toBeLessThan(12);
    expect(last[0]).toEqual({ role: "system", content: "You are braid." });
    expect(last[1]!["role"]).toBe("user");
    expect(String(last[1]!["content"])).toContain("[conversation summary");
    expect(String(last[1]!["content"])).toContain("goal: search the tree; found 4 hits");
    // The tail is kept verbatim — same ids, same untruncated bytes.
    expect(last.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ id: "c4" }] });
    expect(last.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c4" });
    expect(String(last.at(-1)!["content"])).toContain("src/c4/file0.ts");
    expect(String(last.at(-1)!["content"])).not.toContain("[truncated:");

    const notice = notices(events).find((m) => m.startsWith("compacted conversation"));
    expect(notice).toBeDefined();
    expect(notice).toContain("of the 4.0K-token window");
    expect(notice).toContain("prompt cache");
  });

  it("hands the summarizer the dropped messages in provider-neutral form", async () => {
    let captured: SummarizeRequest | undefined;
    const summarize = async (req: SummarizeRequest): Promise<string> => {
      captured = req;
      return "summary";
    };

    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({ ...thresholdContext, summarize }),
      windowed(4000),
    );
    await collect(session);

    expect(captured).toBeDefined();
    const req = captured as SummarizeRequest;
    expect(req.model.alias).toBe("flash");
    expect(req.previousSummary).toBeUndefined();
    expect(req.approxTokens).toBeGreaterThan(500);
    expect(req.signal.aborted).toBe(false);

    // The opening user turn plus whole Grep round-trips — never half of one,
    // and never the system message (index 0 is not compactable).
    expect(req.messages.length).toBeGreaterThanOrEqual(5);
    expect(req.messages.length % 2).toBe(1);
    expect(req.messages.every((m) => m.role !== "system")).toBe(true);
    expect(req.messages[0]).toEqual({ role: "user", text: "hello" });
    expect(req.messages[1]).toMatchObject({
      role: "assistant",
      toolCalls: [{ id: "c0", name: "Grep", arguments: '{"pattern":"c0"}' }],
    });
    expect(req.messages[2]).toMatchObject({
      role: "tool",
      toolName: "Grep",
      toolCallId: "c0",
    });
    expect(req.messages[2]!.text).toContain("src/c0/file0.ts");
  });

  it("folds the previous summary into the next one", async () => {
    let n = 0;
    const seen: Array<string | undefined> = [];
    const summarize = async (req: SummarizeRequest): Promise<string> => {
      seen.push(req.previousSummary);
      n += 1;
      return `SUMMARY ${n}`;
    };

    const d = compactionDeps({ ...thresholdContext, summarize });
    const session = await startSession(d, windowed(4000));

    mockFetch(toolRounds(5));
    await collect(session, "first");
    mockFetch(toolRounds(5, "second done"));
    await collect(session, "second");

    // Each pass after the first is handed the block the previous one wrote.
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toBeUndefined();
    expect(seen.slice(1)).toEqual(seen.slice(1).map((_, i) => `SUMMARY ${i + 1}`));
    const last = lastMessages();
    assertWellFormed(last);
    expect(String(last[1]!["content"])).toContain(`SUMMARY ${n}`);
    // Exactly one summary block survives — they do not stack up.
    expect(last.filter((m) => String(m["content"]).includes("[conversation summary"))).toHaveLength(1);
  });

  it("falls back to a mechanical outline when the summarizer fails", async () => {
    const summarize = async (): Promise<string> => {
      throw new Error("summarizer offline");
    };

    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({ ...thresholdContext, summarize }),
      windowed(4000),
    );
    const events = await collect(session);

    const warn = notices(events).find((m) => m.includes("falling back"));
    expect(warn).toBeDefined();
    expect(warn).toContain("summarizer offline");

    const summaryBlock = String(lastMessages()[1]!["content"]);
    expect(summaryBlock).toContain("Automatic summarization was unavailable");
    expect(summaryBlock).toMatch(/Tools used: Grep×[1-9]/);
    expect(summaryBlock).toContain('Earliest request: "hello"');
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });

  it("does nothing when the model's context window is unknown", async () => {
    const summarize = vi.fn(async () => "never");
    mockFetch(toolRounds(6));
    const session = await startSession(
      compactionDeps({ ...thresholdContext, summarize }),
      windowed(undefined),
    );
    const events = await collect(session);

    expect(summarize).not.toHaveBeenCalled();
    expect(notices(events)).toEqual([]);
    expect(lastMessages()).toHaveLength(14);
  });

  it("uses fallbackContextLength when the catalog has none", async () => {
    const summarize = vi.fn(async () => "fallback summary");
    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({ ...thresholdContext, summarize, fallbackContextLength: 4000 }),
      windowed(undefined),
    );
    await collect(session);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(String(lastMessages()[1]!["content"])).toContain("fallback summary");
  });

  it("respects enabled: false", async () => {
    const summarize = vi.fn(async () => "never");
    mockFetch(toolRounds(6));
    const session = await startSession(
      compactionDeps({ ...thresholdContext, summarize, enabled: false }),
      windowed(4000),
    );
    const events = await collect(session);

    expect(summarize).not.toHaveBeenCalled();
    expect(notices(events)).toEqual([]);
    expect(lastMessages()).toHaveLength(14);
  });

  it("warns instead of thrashing when the recent turns alone fill the window", async () => {
    const summarize = vi.fn(async () => "never");
    mockFetch(toolRounds(2));
    const session = await startSession(
      compactionDeps(
        {
          microcompactAtFraction: 5,
          compactAtFraction: 0.1,
          tailFraction: 1,
          summarize,
        },
        3000,
      ),
      windowed(4000),
    );
    const events = await collect(session);

    expect(summarize).not.toHaveBeenCalled();
    expect(notices(events).some((m) => m.includes("nothing older left to compact"))).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });
});

describe("openrouter engine — size estimation", () => {
  const context: ContextOptions = {
    microcompactAtFraction: 5,
    compactAtFraction: 0.8,
    tailFraction: 0.25,
    keepRecentMessages: 2,
    keepRecentTurns: 1,
  };

  it("trusts the provider's prompt_tokens over the character proxy", async () => {
    const summarize = vi.fn(async () => "calibrated");
    // Three rounds are well under the window by character count alone...
    mockFetch([
      () => grepTurn("c0"),
      () => grepTurn("c1"),
      // ...but the provider says the real prompt is far larger than it looks.
      () => grepTurn("c2", { prompt_tokens: 20_000, completion_tokens: 10 }),
      () => plainTextTurn("done"),
    ]);
    const session = await startSession(
      compactionDeps({ ...context, summarize }),
      windowed(4000),
    );
    await collect(session);
    expect(summarize).toHaveBeenCalledTimes(1);
  });

  it("does not compact when the provider reports a smaller prompt than it looks", async () => {
    const summarize = vi.fn(async () => "never");
    // By characters alone this crosses 80% of a 4000-token window; the
    // provider's own numbers say otherwise, so the cache stays warm.
    const usage = { prompt_tokens: 100, completion_tokens: 5 };
    mockFetch([
      () => grepTurn("c0", usage),
      () => grepTurn("c1", usage),
      () => grepTurn("c2", usage),
      () => grepTurn("c3", usage),
      () => grepTurn("c4", usage),
      () => plainTextTurn("done", usage),
    ]);
    const session = await startSession(
      compactionDeps({ ...context, summarize }),
      windowed(4000),
    );
    await collect(session);

    expect(summarize).not.toHaveBeenCalled();
    expect(roles(lastMessages(), "tool")).toHaveLength(5);
  });
});

describe("openrouter engine — default summarizer", () => {
  function summaryResponse(content: string, usage?: Record<string, unknown>): Response {
    const body: Record<string, unknown> = {
      id: "gen-summary",
      choices: [{ index: 0, message: { role: "assistant", content } }],
    };
    if (usage) body["usage"] = usage;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  it("summarizes with one non-streaming call to the same model, metered", async () => {
    const streams = toolRounds(5);
    const queue = [...streams];
    mockFetchDispatch((body) => {
      if (body["stream"] === false) {
        return summaryResponse("COMPACT SUMMARY", {
          prompt_tokens: 1200,
          completion_tokens: 80,
          cost: 0.002,
        });
      }
      const next = queue.shift();
      if (!next) throw new Error("unexpected streaming request");
      return next();
    });

    const charged: number[] = [];
    const budget: CostBudget = {
      limitUsd: 10,
      spentUsd: () => 0,
      remainingUsd: () => 10,
      charge(usd) {
        charged.push(usd);
        return true;
      },
    };

    const session = await startSession(
      compactionDeps({
        microcompactAtFraction: 5,
        compactAtFraction: 0.8,
        tailFraction: 0.25,
        keepRecentMessages: 2,
        keepRecentTurns: 1,
      }),
      { ...windowed(4000), budget },
    );
    const events = await collect(session);

    const summaryCall = fetchCalls.find((c) => c.body["stream"] === false);
    expect(summaryCall).toBeDefined();
    expect(summaryCall!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(summaryCall!.body["model"]).toBe("deepseek/deepseek-v4-flash-0731");
    expect(summaryCall!.body["tools"]).toBeUndefined();
    expect(summaryCall!.body["max_tokens"]).toBe(1024);
    const summaryMessages = messagesOf(summaryCall!);
    expect(summaryMessages).toHaveLength(2);
    expect(String(summaryMessages[0]!["content"])).toContain("compacting the transcript");
    expect(String(summaryMessages[1]!["content"])).toContain("[assistant calls Grep");
    expect(String(summaryMessages[1]!["content"])).toContain("src/c0/file0.ts");

    // The summary lands in the live prefix, and its cost is visible.
    expect(String(lastMessages()[1]!["content"])).toContain("COMPACT SUMMARY");
    const usageEvents = events.filter((e) => e.type === "usage");
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({ usage: { tokensIn: 1200, tokensOut: 80 } });
    expect(charged).toEqual([0.002]);
  });

  it("falls back to the outline when the summarizer call is rejected", async () => {
    const queue = [...toolRounds(5)];
    mockFetchDispatch((body) => {
      if (body["stream"] === false) return errorResponse(500, "summarizer exploded");
      const next = queue.shift();
      if (!next) throw new Error("unexpected streaming request");
      return next();
    });

    const session = await startSession(
      compactionDeps({
        microcompactAtFraction: 5,
        compactAtFraction: 0.8,
        tailFraction: 0.25,
        keepRecentMessages: 2,
        keepRecentTurns: 1,
      }),
      windowed(4000),
    );
    const events = await collect(session);

    expect(notices(events).some((m) => m.includes("HTTP 500"))).toBe(true);
    expect(String(lastMessages()[1]!["content"])).toContain(
      "Automatic summarization was unavailable",
    );
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn" });
  });
});

describe("openrouter engine — context_overflow", () => {
  const noAutoCompact: Partial<OpenRouterEngineDeps> = {
    context: { compactOnOverflow: false },
  };

  it("maps a 400 whose body names the context window", async () => {
    mockFetch([
      () =>
        errorResponse(
          400,
          JSON.stringify({
            error: {
              message:
                "This endpoint's maximum context length is 163840 tokens. " +
                "However, you requested about 190000 tokens.",
            },
          }),
        ),
    ]);
    const events = await collect(await startSession(noAutoCompact));

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "context_overflow", retryable: false },
    });
    expect((events.find((e) => e.type === "error") as { error: { message: string } }).error.message)
      .toContain("exceeds the model's context window");
  });

  it("maps 413 unconditionally and leaves other 400s as protocol errors", async () => {
    mockFetch([() => errorResponse(413, "Request Entity Too Large")]);
    let events = await collect(await startSession(noAutoCompact));
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "context_overflow" },
    });

    fetchCalls = [];
    mockFetch([() => errorResponse(400, "tool 'Grep' has an invalid schema")]);
    events = await collect(await startSession(noAutoCompact));
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "protocol" },
    });
  });

  it("maps an in-band overflow reported inside the stream", async () => {
    mockFetch([
      () =>
        sseResponse([
          frame({
            error: { code: 400, message: "prompt is too long: 210000 tokens > 200000 maximum" },
          }),
          "data: [DONE]\n\n",
        ]),
    ]);
    const events = await collect(await startSession(noAutoCompact));
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "context_overflow", retryable: false },
    });
  });

  it("compacts and retries once when the provider reports an overflow", async () => {
    const summarize = vi.fn(async () => "recovered summary");
    const queue: Array<() => Response> = [
      () => grepTurn("c0"),
      () => grepTurn("c1"),
      () => errorResponse(400, "maximum context length exceeded"),
      () => plainTextTurn("carried on"),
    ];
    mockFetch(queue);

    const session = await startSession(
      compactionDeps({
        // Both thresholds off: only the overflow path can compact here.
        microcompactAtFraction: 5,
        compactAtFraction: 5,
        tailFraction: 0.3,
        keepRecentMessages: 2,
        keepRecentTurns: 1,
        summarize,
      }),
      windowed(4000),
    );
    const events = await collect(session);

    expect(summarize).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(notices(events).some((m) => m.includes("compacting the conversation and retrying"))).toBe(
      true,
    );

    // The retry carries the compacted prefix, and the run completes normally.
    const retry = messagesOf(call(3));
    assertWellFormed(retry);
    expect(String(retry[1]!["content"])).toContain("recovered summary");
    expect(retry.length).toBeLessThan(messagesOf(call(2)).length);
    expect(events.find((e) => e.type === "error")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "end_turn", text: "carried on" });
  });

  it("surfaces the error instead of retrying when compaction cannot help", async () => {
    mockFetch([() => errorResponse(400, "maximum context length exceeded")]);
    // A two-message conversation has no head to compact.
    const session = await startSession({ context: { fallbackContextLength: 4000 } });
    const events = await collect(session);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "context_overflow" },
    });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "error" });
  });
});

describe("openrouter engine — cache discipline under compaction", () => {
  it("keeps a byte-identical prefix across turns when the threshold is never crossed", async () => {
    // A real window (1049K, as the live catalog reports for flash) against a
    // conversation nowhere near it: nothing may be rewritten.
    const summarize = vi.fn(async () => "never");
    mockFetch(toolRounds(5));
    const session = await startSession(
      compactionDeps({ summarize }),
      windowed(1_049_000),
    );
    const first = await collect(session, "first");

    mockFetch(toolRounds(3, "second done"));
    const second = await collect(session, "second");

    expect(summarize).not.toHaveBeenCalled();
    expect(notices(first)).toEqual([]);
    expect(notices(second)).toEqual([]);
    expect(fetchCalls.length).toBe(10);

    // Every request's message array is a byte-exact prefix of the next one's.
    for (let i = 1; i < fetchCalls.length; i++) {
      const prev = messagesOf(call(i - 1));
      const next = messagesOf(call(i));
      expect(next.length).toBeGreaterThan(prev.length);
      expect(JSON.stringify(next.slice(0, prev.length))).toBe(JSON.stringify(prev));
    }
    // ... including the system message and the serialized tool list.
    expect(new Set(fetchCalls.map((c) => JSON.stringify(messagesOf(c)[0]))).size).toBe(1);
    expect(new Set(fetchCalls.map((c) => JSON.stringify(c.body["tools"]))).size).toBe(1);
    expect(roles(lastMessages(), "tool").every((m) => !String(m["content"]).startsWith("[truncated:"))).toBe(
      true,
    );
  });

  it("resets the prefix exactly once per compaction, never incrementally", async () => {
    const summarize = vi.fn(async () => "one summary");
    mockFetch(toolRounds(6));
    const session = await startSession(
      compactionDeps({
        microcompactAtFraction: 5,
        compactAtFraction: 0.8,
        tailFraction: 0.25,
        keepRecentMessages: 2,
        keepRecentTurns: 1,
        summarize,
      }),
      windowed(4000),
    );
    const events = await collect(session);

    // One compaction for six rounds: large step, not a rewrite per turn.
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(notices(events).filter((m) => m.startsWith("compacted conversation"))).toHaveLength(1);

    // The prefix is append-only on either side of the single reset.
    let rewrites = 0;
    for (let i = 1; i < fetchCalls.length; i++) {
      const prev = JSON.stringify(messagesOf(call(i - 1)));
      const next = messagesOf(call(i));
      if (JSON.stringify(next.slice(0, messagesOf(call(i - 1)).length)) !== prev) rewrites++;
    }
    expect(rewrites).toBe(1);
  });
});

describe("openrouter engine — compaction helpers", () => {
  it("recognizes the phrasings providers use for an oversized prompt", () => {
    for (const body of [
      "This endpoint's maximum context length is 163840 tokens",
      "context_length_exceeded",
      "Input validation error: `inputs` tokens exceed the model's context window",
      "prompt is too long: 210000 tokens > 200000 maximum",
      "Please reduce the length of the messages or completion",
      "input length and `max_tokens` exceed context limit",
      "Request too large for model",
    ]) {
      expect(isContextOverflow(body)).toBe(true);
    }
    for (const body of ["", "invalid tool schema", "model not found", "rate limit exceeded"]) {
      expect(isContextOverflow(body)).toBe(false);
    }
  });

  it("renders a transcript and elides the middle when it overflows the budget", () => {
    const messages: CompactionMessage[] = [
      { role: "user", text: "find the bug" },
      {
        role: "assistant",
        text: "looking",
        toolCalls: [{ id: "c0", name: "Grep", arguments: '{"pattern":"x"}' }],
      },
      { role: "tool", text: "a".repeat(200), toolName: "Grep", toolCallId: "c0" },
    ];

    const full = renderTranscript(messages, 10_000);
    expect(full).toContain("[user]\nfind the bug");
    expect(full).toContain('[assistant calls Grep {"pattern":"x"}]');
    expect(full).toContain("[result of Grep]");

    const clipped = renderTranscript(messages, 120);
    expect(clipped).toContain("characters elided");
    expect(clipped.length).toBeLessThan(full.length);
  });

  it("produces a usable outline without a model", () => {
    const messages: CompactionMessage[] = [
      { role: "user", text: "refactor the parser" },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "c0", name: "Read", arguments: '{"path":"src/parse.ts"}' }],
      },
      { role: "tool", text: "1\tcode", toolName: "Read", toolCallId: "c0" },
      { role: "assistant", text: "the parser is recursive descent" },
    ];

    const outline = heuristicSummary(messages, "earlier: set up the repo");
    expect(outline).toContain("earlier: set up the repo");
    expect(outline).toContain('Earliest request: "refactor the parser"');
    expect(outline).toContain("Tools used: Read×1");
    expect(outline).toContain("Paths referenced: src/parse.ts");
    expect(outline).toContain('Last assistant note: "the parser is recursive descent"');
    // Deterministic: the same input always yields the same block.
    expect(heuristicSummary(messages, "earlier: set up the repo")).toBe(outline);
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
