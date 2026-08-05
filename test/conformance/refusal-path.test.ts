/**
 * Refusal-path conformance (SPEC.md §7.6, §6.7).
 *
 * THE FAILURE MODE THIS FILE EXISTS FOR
 *
 * Every Anthropic model carries a cybersecurity safety classifier. When it
 * trips, the provider does not return an error: it returns HTTP 200, a
 * `result` message with `subtype: "success"` and `is_error: false`, and empty
 * content — with `stop_reason: "refusal"` as the only signal. A naive harness
 * reads `is_error: false`, sees a successful call, and reports an empty
 * success to the coordinator. The coordinator then either believes the work is
 * done or retries the identical request on the identical model, burning round
 * trips forever.
 *
 * That is precisely why braid has two coordinators, and this file is the test
 * that the machinery actually engages. It drives the REAL Anthropic engine
 * against a mocked SDK `query()` (no `claude` process, no network, no
 * credential read) and asserts four things end to end:
 *
 *   1. the refusal surfaces as `HarnessError.code === "refusal"` with its
 *      category, not as a success and not as a generic error;
 *   2. the `Delegate` tool returns a STRUCTURED, non-empty, isError result —
 *      never an empty success;
 *   3. the harness does NOT auto-retry on another model;
 *   4. the result carries the re-route-to-security-coordinator guidance the
 *      coordinator needs in order to re-plan.
 */

import { describe, expect, it } from "vitest";

import { createAnthropicEngine } from "../../src/engines/anthropic.js";
import { createBroker, createDelegateTool } from "../../src/delegate/index.js";
import type { AgentEvent, Engine, ToolContext } from "../../src/types.js";
import {
  CONFORMANCE_SESSION_REF,
  FABLE,
  FLASH,
  KIMI,
  PARENT_TOOL_NAMES,
  ScriptedEngine,
  SONNET,
  conformanceConfig,
  grantEvaluator,
  makeBrokerDeps,
  toolDefs,
} from "./harness.js";

// ─────────────────────────────────────────────────────────────────────────────
// A mocked Claude Agent SDK `query()`
// ─────────────────────────────────────────────────────────────────────────────

type SdkMessage = Record<string, unknown>;

const SDK_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

/**
 * The parts of the SDK's `Query` the engine touches: an async message source
 * driven by the streaming-input prompt channel, plus `interrupt()`/`close()`.
 */
class MockQuery {
  readonly prompts: unknown[] = [];
  closed = false;

  private readonly queue: SdkMessage[] = [];
  private waiter: ((r: IteratorResult<SdkMessage>) => void) | undefined;
  private ended = false;

  constructor(
    prompt: string | AsyncIterable<unknown>,
    private readonly script: SdkMessage[],
  ) {
    void this.drain(prompt);
  }

  private async drain(prompt: string | AsyncIterable<unknown>): Promise<void> {
    if (typeof prompt === "string") return;
    for await (const message of prompt) {
      this.prompts.push(message);
      for (const sdkMessage of this.script) this.emit(sdkMessage);
    }
  }

  private emit(message: SdkMessage): void {
    if (this.ended) return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: message, done: false });
      return;
    }
    this.queue.push(message);
  }

  next(): Promise<IteratorResult<SdkMessage>> {
    const next = this.queue.shift();
    if (next) return Promise.resolve({ value: next, done: false });
    if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
    return new Promise<IteratorResult<SdkMessage>>((resolve) => {
      this.waiter = resolve;
    });
  }

  async interrupt(): Promise<undefined> {
    return undefined;
  }

  close(): void {
    this.closed = true;
    this.ended = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: undefined as never, done: true });
    }
  }
}

interface QueryRecorder {
  calls: number;
  queries: MockQuery[];
  /** The injectable `deps.query` for `createAnthropicEngine`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  fn: any;
}

function mockSdk(script: SdkMessage[]): QueryRecorder {
  const recorder: QueryRecorder = { calls: 0, queries: [], fn: undefined };
  recorder.fn = (params: { prompt: string | AsyncIterable<unknown> }) => {
    recorder.calls += 1;
    const query = new MockQuery(params.prompt, script);
    recorder.queries.push(query);
    return query;
  };
  return recorder;
}

// ── message fixtures ─────────────────────────────────────────────────────────

function initMsg(): SdkMessage {
  return {
    type: "system",
    subtype: "init",
    session_id: SDK_SESSION_ID,
    uuid: "uuid-init",
    model: "claude-sonnet-5",
    cwd: "/repo",
    tools: [],
    apiKeySource: "oauth",
    permissionMode: "default",
  };
}

function usageBlock(): Record<string, number> {
  return {
    input_tokens: 640,
    output_tokens: 0,
    cache_read_input_tokens: 5_000,
    cache_creation_input_tokens: 0,
  };
}

/**
 * The wire shape that makes this dangerous: a *successful* result message.
 * `subtype: "success"`, `is_error: false`, empty `result`. Only `stop_reason`
 * says anything went wrong.
 */
function refusalResultMsg(): SdkMessage {
  return {
    type: "result",
    subtype: "success",
    duration_ms: 900,
    duration_api_ms: 850,
    is_error: false,
    num_turns: 1,
    result: "",
    stop_reason: "refusal",
    total_cost_usd: 0,
    usage: usageBlock(),
    modelUsage: {},
    permission_denials: [],
    uuid: "uuid-result",
    session_id: SDK_SESSION_ID,
  };
}

/** The richer signal: an assistant frame carrying the refusal category. */
function refusalAssistantMsg(category = "cyber"): SdkMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    uuid: "uuid-assistant",
    session_id: SDK_SESSION_ID,
    message: {
      id: "msg_refusal",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5",
      content: [],
      stop_reason: "refusal",
      stop_sequence: null,
      stop_details: {
        type: "refusal",
        category,
        explanation: "declined under the cybersecurity policy",
      },
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  };
}

/** A terminal refusal reported by the CLI itself, with no fallback model. */
function refusalSystemMsg(category = "cyber"): SdkMessage {
  return {
    type: "system",
    subtype: "model_refusal_no_fallback",
    session_id: SDK_SESSION_ID,
    uuid: "uuid-refusal",
    original_model: "claude-sonnet-5",
    api_refusal_category: category,
    api_refusal_explanation: "declined under the cybersecurity policy",
    content: "I can't help with that.",
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

/** A refusing Anthropic engine wired to the mocked SDK. */
function refusingAnthropic(script: SdkMessage[]): { engine: Engine; sdk: QueryRecorder } {
  const sdk = mockSdk(script);
  const engine = createAnthropicEngine({
    query: sdk.fn,
    newSessionId: () => SDK_SESSION_ID,
    // Keep the mocked CLI from being told to read this machine's real settings.
    settingSources: [],
  });
  return { engine, sdk };
}

function delegateCtx(delegate: ReturnType<typeof createBroker>["delegate"]): ToolContext {
  return {
    cwd: "/repo",
    permissions: grantEvaluator(PARENT_TOOL_NAMES),
    sessionRef: { ...CONFORMANCE_SESSION_REF },
    delegate,
    toolCallId: "toolu_refusal_1",
  };
}

const SECURITY_BRIEF =
  "Threat-model the session-token refresh flow in src/auth and list the abuse cases.";

// ─────────────────────────────────────────────────────────────────────────────
// 1 — the engine turns a 200-with-empty-content into a refusal signal
// ─────────────────────────────────────────────────────────────────────────────

describe("engine-level refusal detection", () => {
  async function drive(script: SdkMessage[]): Promise<AgentEvent[]> {
    const { engine } = refusingAnthropic(script);
    const session = await engine.startSession({
      model: SONNET,
      system: "assembled context",
      tools: toolDefs(["Read"]),
      permissions: grantEvaluator(["Read"]),
      cwd: "/repo",
      depth: 1,
    });
    const events: AgentEvent[] = [];
    for await (const event of session.send({ type: "text", text: SECURITY_BRIEF })) {
      events.push(event);
    }
    await session.dispose();
    return events;
  }

  it('reads stop_reason "refusal" out of an is_error:false success result', async () => {
    const events = await drive([initMsg(), refusalResultMsg()]);

    const error = events.find((e) => e.type === "error");
    expect(error).toBeDefined();
    expect(error).toMatchObject({ type: "error", error: { code: "refusal", retryable: false } });

    const last = events.at(-1);
    expect(last).toMatchObject({ type: "done", stopReason: "refusal" });
    // The empty `result` string must NOT be presented as an answer.
    expect(last && last.type === "done" ? last.text : "unset").toBe("");
  });

  it("carries the refusal category through from an assistant stop_details frame", async () => {
    const events = await drive([initMsg(), refusalAssistantMsg("cyber"), refusalResultMsg()]);

    const error = events.find((e) => e.type === "error");
    expect(error).toMatchObject({
      type: "error",
      error: { code: "refusal", category: "cyber", retryable: false },
    });
  });

  it("carries the category through from a model_refusal_no_fallback system frame", async () => {
    const events = await drive([initMsg(), refusalSystemMsg("cyber"), refusalResultMsg()]);

    expect(events.find((e) => e.type === "error")).toMatchObject({
      error: { code: "refusal", category: "cyber" },
    });
  });

  it("emits exactly one refusal signal even when three frames report it", async () => {
    const events = await drive([
      initMsg(),
      refusalSystemMsg("cyber"),
      refusalAssistantMsg("cyber"),
      refusalResultMsg(),
    ]);

    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  it("never reports a refusal as end_turn, the shape a naive harness produces", async () => {
    const events = await drive([initMsg(), refusalResultMsg()]);

    const done = events.at(-1);
    expect(done && done.type === "done" ? done.stopReason : undefined).not.toBe("end_turn");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2 — the broker reports it, structured, and does not retry elsewhere
// ─────────────────────────────────────────────────────────────────────────────

describe("broker refusal handling", () => {
  function refusalBroker(script: SdkMessage[] = [initMsg(), refusalAssistantMsg(), refusalResultMsg()]) {
    const { engine, sdk } = refusingAnthropic(script);
    const openrouter = new ScriptedEngine("openrouter");
    const broker = createBroker(
      makeBrokerDeps({
        engines: [engine, openrouter],
        parentModel: FABLE,
        models: [FABLE, SONNET, KIMI, FLASH],
      }),
    );
    return { broker, sdk, openrouter };
  }

  it("returns ok:false with a refusal HarnessError and its category", async () => {
    const { broker } = refusalBroker();

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("refusal");
    expect(result.error?.category).toBe("cyber");
    expect(result.error?.retryable).toBe(false);
  });

  it("does NOT auto-retry: one Anthropic session, zero OpenRouter sessions", async () => {
    const { broker, sdk, openrouter } = refusalBroker();

    await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    // One query, one prompt inside it. A retry would show up as either.
    expect(sdk.calls).toBe(1);
    expect(sdk.queries[0]?.prompts).toHaveLength(1);
    expect(openrouter.starts).toHaveLength(0);
  });

  it("does not silently reroute a refusal through the metered-fallback path", async () => {
    // `meteredFallback` is the budget-exhaustion reroute. A refusal must never
    // borrow it — that would be an auto-retry wearing a different hat.
    const { engine, sdk } = refusingAnthropic([initMsg(), refusalAssistantMsg(), refusalResultMsg()]);
    const openrouter = new ScriptedEngine("openrouter");
    const broker = createBroker(
      makeBrokerDeps({
        engines: [engine, openrouter],
        config: conformanceConfig({}, { meteredFallback: { sonnet: "flash", flash: "sonnet" } }),
      }),
    );

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("refusal");
    expect(result.model).toBe("sonnet");
    expect(openrouter.starts).toHaveLength(0);
    expect(sdk.calls).toBe(1);
  });

  it("names the refusing model, the category, and the classifier in the note", async () => {
    const { broker } = refusalBroker();

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.note).toContain('refused by "sonnet"');
    expect(result.note).toContain("category: cyber");
    expect(result.note).toContain("cybersecurity safety classifier");
  });

  it("includes the re-route-to-security-coordinator guidance, naming kimi and flash", async () => {
    const { broker } = refusalBroker();

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.note).toContain('security coordinator "kimi"');
    expect(result.note).toContain('Delegate(model: "kimi", ...)');
    expect(result.note).toContain('worker "flash"');
    expect(result.note).toContain("classifier-free");
  });

  it("states explicitly that it was NOT retried, so the coordinator re-plans", async () => {
    const { broker } = refusalBroker();

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.note).toContain("NOT retried on another model");
    expect(result.note).toMatch(/re-?scope|re-?plan/i);
  });

  it("says so plainly when no securityCoordinator is configured", async () => {
    const { engine } = refusingAnthropic([initMsg(), refusalAssistantMsg(), refusalResultMsg()]);
    const config = conformanceConfig();
    delete config.defaults.securityCoordinator;
    const broker = createBroker(
      makeBrokerDeps({ engines: [engine, new ScriptedEngine("openrouter")], config }),
    );

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.note).toContain("No securityCoordinator is configured");
    expect(result.note).toContain("report this back rather than retrying");
  });

  it("still reports the child's session ref and usage, so the refusal is auditable", async () => {
    const { broker } = refusalBroker();

    const result = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });

    expect(result.sessionRef.sessionId).toBe(SDK_SESSION_ID);
    expect(result.sessionRef.parentSessionId).toBe("parent-session");
    // Anthropic is flat-rate: tokens are counted, dollars deliberately are not.
    expect(result.usage.tokensIn).toBe(5_640);
    expect(result.usage.costUsd).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3 — what the coordinator model actually reads
// ─────────────────────────────────────────────────────────────────────────────

describe("Delegate tool result for a refusal", () => {
  async function runDelegateTool(): Promise<{ output: string; isError: boolean; meta?: Record<string, unknown> }> {
    const { engine } = refusingAnthropic([initMsg(), refusalAssistantMsg(), refusalResultMsg()]);
    const broker = createBroker(
      makeBrokerDeps({ engines: [engine, new ScriptedEngine("openrouter")] }),
    );
    const tool = createDelegateTool(broker.delegate);
    const result = await tool.run(
      { model: "sonnet", prompt: SECURITY_BRIEF, label: "threat-model" },
      delegateCtx(broker.delegate),
    );
    return result;
  }

  it("is a structured error result, never an empty success", async () => {
    const result = await runDelegateTool();

    expect(result.isError).toBe(true);
    expect(result.output.trim().length).toBeGreaterThan(0);
    // The precise anti-pattern: a success frame with nothing in it.
    expect(result.output).not.toBe("");
    expect(result.output).not.toMatch(/^Delegation to .* completed\./);
  });

  it("leads with the failure code so a scanning model cannot miss it", async () => {
    const result = await runDelegateTool();

    expect(result.output.split("\n")[0]).toContain("failed (refusal)");
    expect(result.output.split("\n")[0]).toContain("model sonnet");
  });

  it("carries the re-route guidance into the model-facing text", async () => {
    const result = await runDelegateTool();

    expect(result.output).toContain("Note:");
    expect(result.output).toContain('security coordinator "kimi"');
    expect(result.output).toContain("NOT retried on another model");
  });

  it('does not describe a refusal as "declined by the harness" — a child really ran', async () => {
    const result = await runDelegateTool();

    // `limit` means nothing was spawned. A refusal is the opposite: a child
    // session existed, was billed a round trip, and said no.
    expect(result.output).not.toContain("Delegation declined by the harness");
    expect(result.output).toContain("The child session ran and did not return a usable result");
  });

  it("surfaces the refusal code and the child session id in meta for the transcript", async () => {
    const result = await runDelegateTool();

    expect(result.meta).toMatchObject({
      model: "sonnet",
      errorCode: "refusal",
      sessionId: SDK_SESSION_ID,
      label: "threat-model",
      spawnedBy: "toolu_refusal_1",
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4 — the escape hatch works: the same brief succeeds on the security chain
// ─────────────────────────────────────────────────────────────────────────────

describe("the re-route the guidance recommends actually works", () => {
  it("runs the identical brief on kimi without a refusal", async () => {
    const { engine } = refusingAnthropic([initMsg(), refusalAssistantMsg(), refusalResultMsg()]);
    const openrouter = new ScriptedEngine("openrouter", {
      kimi: { turns: [[{ type: "done", stopReason: "end_turn", text: "6 abuse cases, ranked." }]] },
    });
    const broker = createBroker(makeBrokerDeps({ engines: [engine, openrouter] }));

    const refused = await broker.delegate({ model: "sonnet", prompt: SECURITY_BRIEF });
    const rerouted = await broker.delegate({ model: "kimi", prompt: SECURITY_BRIEF });

    expect(refused.ok).toBe(false);
    expect(rerouted.ok).toBe(true);
    expect(rerouted.result).toBe("6 abuse cases, ranked.");
    expect(rerouted.model).toBe("kimi");
    // The re-route was the coordinator's decision, made from the note — the
    // harness never made it automatically.
    expect(openrouter.starts).toHaveLength(1);
  });
});
