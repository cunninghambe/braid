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
import { DELEGATE_TOOL_NAME } from "./broker.js";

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
  "- `background: true` returns a task id immediately and runs the child alongside you.",
  "- `expect` validates the child's final message against a JSON Schema and returns the",
  "  parsed object; the child gets one corrective retry before this fails.",
  "",
  "A failed child returns a readable failure, never an exception: read the note, which",
  "names the cause (refusal, budget, depth cap, pool) and the recommended re-route, and",
  "re-plan rather than reissuing the identical delegation.",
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
        "The task. Must be self-contained: the child cannot see this conversation, the files " +
        "you have read, or the plan you are working from.",
    },
    background: {
      type: "boolean",
      description:
        "Run alongside you instead of blocking. Returns a task id immediately; the result " +
        "is delivered when the child finishes. Default false.",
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
  required: ["prompt"],
  additionalProperties: false,
};

// ─────────────────────────────────────────────────────────────────────────────
// Input validation
// ─────────────────────────────────────────────────────────────────────────────

type ParsedInput = { ok: true; request: DelegateRequest } | { ok: false; error: string };

function parseInput(input: unknown): ParsedInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, error: "input must be an object matching the Delegate schema" };
  }
  const raw = input as Record<string, unknown>;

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
  return { ok: true, request };
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────

function formatUsage(result: DelegateResult): string {
  const u = result.usage;
  const cost = u.costUsd !== undefined ? ` · $${u.costUsd.toFixed(4)}` : " · subscription";
  const cached = u.tokensCached > 0 ? ` · ${u.tokensCached} cached` : "";
  return `${u.tokensIn} in / ${u.tokensOut} out${cached}${cost}`;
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
 * metered fallback), the note, the usage, and the child's own words.
 */
export function renderDelegateResult(result: DelegateResult, request: DelegateRequest): string {
  const who = request.agent !== undefined ? `agent "${request.agent}" on ${result.model}` : `model ${result.model}`;
  const lines: string[] = [];

  if (result.ok) {
    if (request.background === true) {
      lines.push(`Started background task ${String(result.result)} (${who}).`);
      if (result.note) lines.push(`Note: ${result.note}`);
      return lines.join("\n");
    }
    lines.push(`Delegation to ${who} completed.`);
    if (result.note) lines.push(`Note: ${result.note}`);
    lines.push(`Usage: ${formatUsage(result)}`);
    lines.push("");
    lines.push(renderResultBody(result));
    return lines.join("\n");
  }

  const code = result.error?.code ?? "internal";
  lines.push(`Delegation to ${who} failed (${code}): ${result.error?.message ?? "no detail reported"}`);
  if (result.note) lines.push(`Note: ${result.note}`);
  lines.push(`Usage: ${formatUsage(result)}`);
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

/**
 * Build the handler.
 *
 * `ctx.delegate` is the supported path — the composition root attaches the
 * broker per session, and a leaf session simply has none. The optional
 * `fallback` exists for callers that build the tool and the broker together
 * (tests, `braid serve`) and never construct a `ToolContext` by hand.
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
      const delegate = ctx.delegate ?? fallback;
      if (!delegate) {
        return {
          output:
            "Error: delegation is not available in this session. You are at the harness's " +
            "maximum delegation depth, so there is no sub-agent to hand this to — do the work " +
            "yourself, or report back to your coordinator.",
          isError: true,
        };
      }

      const parsed = parseInput(input);
      if (!parsed.ok) {
        return { output: `Error: invalid Delegate input: ${parsed.error}`, isError: true };
      }

      let result: DelegateResult;
      try {
        result = await delegate(parsed.request);
      } catch (err) {
        // The broker contracts not to throw; if it ever does, the parent's loop
        // still must not die with it.
        const message = err instanceof Error ? err.message : String(err);
        return { output: `Error: delegation failed unexpectedly: ${message}`, isError: true };
      }

      const meta: Record<string, unknown> = {
        model: result.model,
        sessionId: result.sessionRef.sessionId,
        usage: result.usage,
      };
      if (result.note !== undefined) meta["note"] = result.note;
      if (parsed.request.label !== undefined) meta["label"] = parsed.request.label;
      if (parsed.request.background === true && result.ok) meta["taskId"] = result.result;

      return {
        output: renderDelegateResult(result, parsed.request),
        isError: !result.ok,
        meta,
      };
    },
  };
}

/** Ready-made handler for registries that resolve the delegate from context. */
export const delegateTool: ToolHandler = createDelegateTool();
