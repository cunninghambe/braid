/**
 * The `Delegate` tool (SPEC.md §6.7).
 *
 * A thin, model-facing shell over the broker: validate the request shape, hand
 * it to `ctx.delegate`, and render the `DelegateResult` as text the calling
 * model can actually act on. All the judgment lives in the broker; all the
 * *wording* lives here, because the description is the only routing guidance a
 * coordinator gets at call time.
 *
 * The tool never throws. Bad input, an absent delegate, or a failed child all
 * come back as `{isError: true}` results — the same contract every other tool
 * in the harness honours.
 */

import type { DelegateFn, DelegateRequest, DelegateResult, JsonSchema, ToolContext, ToolHandler, ToolResult } from "../types.js";
import { DELEGATE_TOOL_NAME, asBrokerDelegate, type BrokeredDelegateRequest } from "./broker.js";

// ─────────────────────────────────────────────────────────────────────────────
// Description — the routing guidance a coordinator reads at call time
// ─────────────────────────────────────────────────────────────────────────────

const DESCRIPTION = [
  "Run a self-contained task in a fresh sub-agent session, on any model in the delegation",
  "pool and on either engine (Anthropic subscription or OpenRouter metered), and get its",
  "final message back as this tool's result. The child starts with no memory of this",
  "conversation: whatever it needs must be in `prompt`.",
  "",
  "DELEGATE WHEN:",
  "- The work is mechanical and voluminous (bulk refactors, applying a specified patch",
  "  across many files, writing tests to a spec) — hand it to a cheap worker instead of",
  "  spending coordinator turns on it.",
  "- Independent work items can run in parallel — fan out several children rather than",
  "  serializing the work yourself.",
  "- The task belongs to a domain you cannot serve (see SECURITY below).",
  "- You want a second opinion from a different model on a diff or a design.",
  "",
  "DO NOT DELEGATE WHEN:",
  "- The task needs context you would have to re-explain at length; briefing a child can",
  "  cost more than doing it.",
  "- It is a one-line change, a single file read, or a quick check — just do it.",
  "- It is the judgment call you were asked for. Delegating the decision itself, then",
  "  rubber-stamping the answer, is worse than deciding.",
  "- You would only be splitting a task whose halves need to see each other's work.",
  "",
  "SECURITY WORK IS ROUTED DIFFERENTLY, and this is a capability boundary, not a style",
  "preference: every Anthropic model (fable, opus, sonnet, haiku) carries a cybersecurity",
  "safety classifier that refuses most security content — including benign, authorized",
  "defensive work such as vulnerability analysis, hardening, or pentest planning. A refusal",
  "is a successful response with empty content, not an error, so retrying the same request",
  "on the same model just burns a round trip. `kimi` is the security coordinator and carries",
  "no such classifier; it delegates the mechanical parts to `flash`, which is the security",
  "worker as well as the default general worker. If the task in front of you is security",
  "work and you are an Anthropic model, delegate it with model: \"kimi\".",
  "",
  "USAGE:",
  "- `agent`: a named agent from the registry. Its file supplies the system prompt, model,",
  "  and tool grant; `model`, `system`, and `tools` are ignored alongside it.",
  "- `model`: an ad-hoc child on that model, with your own `system` (the role) and `tools`.",
  "  Omit `system` for a general-purpose worker; omit `model` for the default worker.",
  "- `tools` can only NARROW: anything you were not granted yourself is dropped silently.",
  "- `background: true` returns a task id immediately and runs the child alongside you;",
  "  redeem the finished result with `Delegate({ taskId: \"<id>\" })` (it waits if the",
  "  child is still running) and list the in-flight children with",
  "  `Delegate({ listTasks: true })`.",
  "- `expect` validates the child's final message against a JSON Schema and returns the",
  "  parsed object; the child gets one corrective retry before this fails.",
  "",
  "A failed child returns a readable failure, never an exception, and the two kinds of",
  "failure call for different responses. \"Declined by the harness\" (depth cap, delegation",
  "pool, spend needing confirmation) means nothing was spawned and nothing was spent — the",
  "identical call will be declined identically, so change the plan. \"The child ran and",
  "failed\" (refusal, budget, protocol, provider error) means work happened; read the note,",
  "which names the cause and the recommended re-route.",
].join("\n");

// ─────────────────────────────────────────────────────────────────────────────
// Input schema — mirrors DelegateRequest exactly (SPEC §6.7)
// ─────────────────────────────────────────────────────────────────────────────

const INPUT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    agent: {
      type: "string",
      description:
        "Name of a registered agent to run. Mutually exclusive with `model`; when set, " +
        "`system` and `tools` are taken from the agent definition.",
    },
    model: {
      type: "string",
      description:
        'Model for an ad-hoc child: a registry alias ("flash", "kimi", "sonnet", "opus"), ' +
        '"inherit" to run on your own model, or an explicit ref when unregistered models are ' +
        "allowed. Defaults to the configured default worker.",
    },
    system: {
      type: "string",
      description:
        "System prompt for an ad-hoc child — the role you are hiring it into. Ignored when " +
        "`agent` is set. Omit for a general-purpose worker.",
    },
    tools: {
      type: "array",
      items: { type: "string" },
      description:
        "Tool names the child may call. Intersected with your own grant — you cannot widen it. " +
        "Omit to pass your whole grant through.",
    },
    prompt: {
      type: "string",
      description:
        "The task, when spawning a child. Must be self-contained: the child cannot see " +
        "this conversation, the files you have read, or the plan you are working from. " +
        "Required for spawning; omit it when redeeming or listing background tasks.",
    },
    background: {
      type: "boolean",
      description:
        "Run alongside you instead of blocking. Returns a task id immediately; redeem " +
        "the result later with `taskId`. Default false.",
    },
    taskId: {
      type: "string",
      description:
        "Redeem a background task started with `background: true`: returns its result, " +
        "waiting if it is still running. Mutually exclusive with the spawn fields " +
        "(`prompt`, `model`, `agent`, and the rest).",
    },
    listTasks: {
      type: "boolean",
      description:
        "List the background tasks currently in flight (ids, labels, models). Mutually " +
        "exclusive with the spawn fields (`prompt`, `model`, `agent`, and the rest).",
    },
    expect: {
      type: "object",
      description:
        "Require structured output. The child's final message is validated against `schema` " +
        "and the parsed object is returned as the result.",
      properties: {
        type: { type: "string", enum: ["json_schema"] },
        schema: { type: "object", description: "JSON Schema the child's output must satisfy." },
      },
      required: ["type", "schema"],
    },
    label: {
      type: "string",
      description: "Short name for this child in transcripts and the UI, e.g. \"test-writer\".",
    },
  },
  // `prompt` is required for spawning but not for `taskId`/`listTasks`, so there
  // is no required set here: a client-side schema that demanded `prompt` would
  // make the redeem and list modes literally uncallable. The parser enforces
  // spawn-mode's prompt below.
  required: [],
  additionalProperties: false,
};

// ─────────────────────────────────────────────────────────────────────────────
// Input validation
// ─────────────────────────────────────────────────────────────────────────────

type ParsedInput =
  | { ok: true; kind: "spawn"; request: DelegateRequest }
  | { ok: true; kind: "redeem"; taskId: string }
  | { ok: true; kind: "list" }
  | { ok: false; error: string };

/** The spawn-only fields, shared by every reject-above check in redeem/list mode. */
const SPAWN_ONLY_KEYS = ["agent", "model", "system", "tools", "prompt", "background", "expect", "label"] as const;

function parseInput(input: unknown): ParsedInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, error: "input must be an object matching the Delegate schema" };
  }
  const raw = input as Record<string, unknown>;

  const hasTaskId = raw["taskId"] !== undefined && raw["taskId"] !== null;
  const hasList = raw["listTasks"] !== undefined && raw["listTasks"] !== null;

  if (hasTaskId || hasList) {
    // Redeeming and listing are alternatives to spawning, and to each other.
    // Mixing them with a spawn field would silently guess which request the
    // model meant, so any combination is a schema error.
    for (const key of SPAWN_ONLY_KEYS) {
      if (raw[key] !== undefined && raw[key] !== null) {
        return { ok: false, error: `"${key}" cannot be combined with ${hasTaskId ? '"taskId"' : '"listTasks"'}` };
      }
    }
    if (hasTaskId && hasList) {
      return { ok: false, error: '"taskId" and "listTasks" are mutually exclusive' };
    }
    if (hasTaskId) {
      const taskId = raw["taskId"];
      if (typeof taskId !== "string" || taskId.trim().length === 0) {
        return { ok: false, error: '"taskId" must be a non-empty string' };
      }
      return { ok: true, kind: "redeem", taskId };
    }
    if (raw["listTasks"] !== true) {
      return { ok: false, error: '"listTasks" must be true' };
    }
    return { ok: true, kind: "list" };
  }

  const prompt = raw["prompt"];
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    return { ok: false, error: '"prompt" is required and must be a non-empty string' };
  }

  const request: DelegateRequest = { prompt };

  for (const key of ["agent", "model", "system", "label"] as const) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") return { ok: false, error: `"${key}" must be a string` };
    request[key] = value;
  }

  const tools = raw["tools"];
  if (tools !== undefined && tools !== null) {
    if (!Array.isArray(tools) || tools.some((t) => typeof t !== "string")) {
      return { ok: false, error: '"tools" must be an array of tool-name strings' };
    }
    request.tools = tools as string[];
  }

  const background = raw["background"];
  if (background !== undefined && background !== null) {
    if (typeof background !== "boolean") return { ok: false, error: '"background" must be a boolean' };
    request.background = background;
  }

  const expect = raw["expect"];
  if (expect !== undefined && expect !== null) {
    if (typeof expect !== "object" || Array.isArray(expect)) {
      return { ok: false, error: '"expect" must be an object of the form {type: "json_schema", schema: {...}}' };
    }
    const e = expect as Record<string, unknown>;
    const schema = e["schema"];
    if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
      return { ok: false, error: '"expect.schema" must be a JSON Schema object' };
    }
    if (e["type"] !== undefined && e["type"] !== "json_schema") {
      return { ok: false, error: '"expect.type" must be "json_schema"' };
    }
    request.expect = { type: "json_schema", schema: schema as JsonSchema };
  }

  // `agent` and `model` together is not fatal — the agent definition wins, and
  // the rendered result names the model that actually ran — so it is accepted
  // rather than bounced back as a schema error.
  return { ok: true, kind: "spawn", request };
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────

function formatTurnUsage(u: DelegateResult["usage"]): string {
  const cost = u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : " · subscription";
  const cached = u.tokensCached > 0 ? ` · ${u.tokensCached} cached` : "";
  return `${u.tokensIn} in / ${u.tokensOut} out${cached}${cost}`;
}

function formatUsage(result: DelegateResult): string {
  return formatTurnUsage(result.usage);
}

/**
 * One line per model when more than one ran. The combined figure above it is a
 * sum across models after a metered fallback, which is the wrong number to
 * reason about cost with — this is the breakdown that isn't.
 */
function perModelLines(result: DelegateResult): string[] {
  const breakdown = result.perModelUsage;
  if (!breakdown || breakdown.length < 2) return [];
  return [
    "Per model:",
    ...breakdown.map((entry) => `  ${entry.model} (${entry.engine}): ${formatTurnUsage(entry.usage)}`),
  ];
}

function renderResultBody(result: DelegateResult): string {
  if (typeof result.result === "string") return result.result;
  try {
    return JSON.stringify(result.result, null, 2);
  } catch {
    return String(result.result);
  }
}

/**
 * Render a `DelegateResult` for the calling model.
 *
 * Everything the coordinator needs to re-plan is in here and nowhere else: the
 * model that actually ran (which is not always the one requested — see the
 * metered fallback), the note, the usage, the per-model breakdown when a
 * fallback split the spend, and the child's own words.
 *
 * The failure wording is load-bearing. `limit` means the harness declined and
 * no child ever existed; every other code means a child session was created and
 * something about it went wrong. A coordinator that cannot tell those apart
 * either retries a call that can only be declined again, or re-plans around a
 * transient provider error it should simply have retried.
 */
export function renderDelegateResult(result: DelegateResult, request: DelegateRequest): string {
  const who = request.agent !== undefined ? `agent "${request.agent}" on ${result.model}` : `model ${result.model}`;
  const lines: string[] = [];

  if (result.ok) {
    if (request.background === true) {
      const id = result.taskId ?? String(result.result);
      lines.push(`Started background task ${id} (${who}).`);
      if (result.note) lines.push(`Note: ${result.note}`);
      return lines.join("\n");
    }
    lines.push(`Delegation to ${who} completed.`);
    if (result.note) lines.push(`Note: ${result.note}`);
    lines.push(`Usage: ${formatUsage(result)}`);
    lines.push(...perModelLines(result));
    lines.push("");
    lines.push(renderResultBody(result));
    return lines.join("\n");
  }

  const code = result.error?.code ?? "internal";
  const detail = result.error?.message ?? "no detail reported";

  if (code === "limit") {
    // Nothing ran. Say so first, before the coordinator reaches for a retry.
    lines.push(`Delegation declined by the harness (limit): ${detail}`);
    lines.push(
      "No child was spawned and nothing was spent. Reissuing this same call will be declined " +
        "again — re-plan (do the work yourself, pick a model in the pool, or narrow the task).",
    );
    if (result.note) lines.push(`Note: ${result.note}`);
    return lines.join("\n");
  }

  lines.push(`Delegation to ${who} failed (${code}): ${detail}`);
  lines.push(
    result.error?.retryable === true
      ? "The child session ran and failed on a retryable error; a retry may succeed."
      : "The child session ran and did not return a usable result; read the note before retrying.",
  );
  if (result.note) lines.push(`Note: ${result.note}`);
  lines.push(`Usage: ${formatUsage(result)}`);
  lines.push(...perModelLines(result));
  const body = renderResultBody(result);
  if (body.trim().length > 0) {
    lines.push("");
    lines.push("Partial output from the child:");
    lines.push(body);
  }
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────

/** Meta shared by the spawn and redeem paths; only what exists is attached. */
function resultMeta(result: DelegateResult, request: DelegateRequest): Record<string, unknown> {
  const meta: Record<string, unknown> = {
    model: result.model,
    sessionId: result.sessionRef.sessionId,
    usage: result.usage,
  };
  if (result.note !== undefined) meta["note"] = result.note;
  if (request.label !== undefined) meta["label"] = request.label;
  if (result.taskId !== undefined) meta["taskId"] = result.taskId;
  if (result.perModelUsage !== undefined) meta["perModelUsage"] = result.perModelUsage;
  if (result.sessionRef.spawnedBy !== undefined) meta["spawnedBy"] = result.sessionRef.spawnedBy;
  if (result.error?.code !== undefined) meta["errorCode"] = result.error.code;
  return meta;
}

/**
 * Handle a `taskId` (redeem) or `listTasks` (list) call — the two modes that
 * never spawn a child.
 *
 * Both need the broker's background surface, which callers smuggle onto the
 * delegate function object and which `asBrokerDelegate` recovers here. When
 * that surface is missing — no delegate at all, or the older attach path that
 * only ever carried the spawn endpoint — say so as a clean non-error: there is
 * no task registry to redeem from, and nothing for the coordinator to retry.
 */
async function runBackgroundCall(
  parsed: { kind: "redeem"; taskId: string } | { kind: "list" },
  delegate: DelegateFn | undefined,
): Promise<ToolResult> {
  const brokerDelegate = asBrokerDelegate(delegate);
  if (!brokerDelegate) {
    const mode = parsed.kind === "list" ? "list background tasks" : "redeem a background task";
    return {
      output:
        `Background tasks are not available in this session, so there is nothing to ${mode}: the ` +
        "delegate attached to this session does not carry the broker's task registry. Ask the " +
        "coordinator that started the task to redeem it, or re-run the work in the foreground.",
      isError: false,
    };
  }

  if (parsed.kind === "redeem") {
    // `renderDelegateResult` keys its "who ran" wording off the request, and the
    // redeem request never had a `model` of its own — the task's own result
    // carries it. A bare prompt satisfies the type; nothing else is used here.
    const request: DelegateRequest = { prompt: parsed.taskId };
    const result = await brokerDelegate.awaitTask(parsed.taskId);
    return { output: renderDelegateResult(result, request), isError: !result.ok, meta: resultMeta(result, request) };
  }

  const tasks = brokerDelegate.pendingTasks();
  if (tasks.length === 0) {
    return { output: "No background tasks are currently running.", isError: false };
  }
  return {
    output: "Running background tasks:" + tasks.map((t) => `\n- ${t.id} (${t.label}) on ${t.model}`).join(""),
    isError: false,
  };
}

/**
 * Build the handler.
 *
 * `ctx.delegate` is the supported path — the composition root attaches the
 * broker per session, and a leaf session simply has none. The optional
 * `fallback` exists for callers that build the tool and the broker together
 * (tests, other embedders) and never construct a `ToolContext` by hand.
 */
export function createDelegateTool(fallback?: DelegateFn): ToolHandler {
  return {
    definition: {
      name: DELEGATE_TOOL_NAME,
      description: DESCRIPTION,
      inputSchema: INPUT_SCHEMA,
      readOnly: false,
    },
    async run(input: unknown, ctx: ToolContext): Promise<ToolResult> {
      // Read synchronously, before the first await: one ToolContext is shared
      // by every call in a session and `toolCallId` is refreshed per call, so
      // the value is only reliably ours right now. This is the id that becomes
      // the child's `SessionRef.spawnedBy` — the delegation tree's only record
      // of WHICH call in the parent produced this child.
      const toolCallId = ctx.toolCallId;
      const delegate = ctx.delegate ?? fallback;

      const parsed = parseInput(input);
      if (!parsed.ok) {
        return { output: `Error: invalid Delegate input: ${parsed.error}`, isError: true };
      }

      // Redeeming and listing spawn nothing, so they keep their own gentle
      // explanation rather than the spawn-only depth-cap error below.
      if (parsed.kind !== "spawn") {
        return runBackgroundCall(parsed, delegate);
      }

      if (!delegate) {
        return {
          output:
            "Error: delegation is not available in this session. You are at the harness's " +
            "maximum delegation depth, so there is no sub-agent to hand this to — do the work " +
            "yourself, or report back to your coordinator.",
          isError: true,
        };
      }

      // The tool-call id is harness metadata, not model input: it is attached
      // here, after parsing, so nothing the model wrote can reach it.
      const request: BrokeredDelegateRequest = parsed.request;
      if (typeof toolCallId === "string" && toolCallId.length > 0) request.spawnedBy = toolCallId;

      let result: DelegateResult;
      try {
        result = await delegate(request);
      } catch (err) {
        // The broker contracts not to throw; if it ever does, the parent's loop
        // still must not die with it.
        const message = err instanceof Error ? err.message : String(err);
        return { output: `Error: delegation failed unexpectedly: ${message}`, isError: true };
      }

      const meta = resultMeta(result, request);

      return {
        output: renderDelegateResult(result, request),
        isError: !result.ok,
        meta,
      };
    },
  };
}

/** Ready-made handler for registries that resolve the delegate from context. */
export const delegateTool: ToolHandler = createDelegateTool();
