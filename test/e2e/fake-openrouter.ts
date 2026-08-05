/**
 * A local, OpenAI-compatible fake of the OpenRouter API.
 *
 * Speaks the two endpoints braid actually uses:
 *
 *   POST /api/v1/chat/completions   streaming SSE (and the non-streaming form
 *                                   the compaction summarizer uses)
 *   GET  /api/v1/models             the catalog the model resolver reads
 *
 * Tests drive it with a `Responder`: a pure function from "the request braid
 * just made" to "what the model says next". Every request is recorded, so a
 * test can assert on the exact wire traffic (system prompt, tool list, message
 * history) as well as on the CLI's output.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// ─────────────────────────────────────────────────────────────────────────────
// Wire shapes (only the parts braid sends or reads)
// ─────────────────────────────────────────────────────────────────────────────

export interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type WireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | Array<Record<string, unknown>> }
  | { role: "assistant"; content: string | null; tool_calls?: WireToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

export interface RecordedRequest {
  /** Request path, e.g. "/api/v1/chat/completions". */
  path: string;
  model: string;
  stream: boolean;
  messages: WireMessage[];
  /** Names of the tools offered on this request, in wire order. */
  toolNames: string[];
  authorization: string | undefined;
  /** The whole parsed body, for assertions the helpers above don't cover. */
  body: Record<string, unknown>;
}

export interface FakeUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  /** Provider-reported cost. Ignored by braid whenever the catalog has pricing. */
  cost?: number;
}

export type FakeReply =
  /** A plain final answer. */
  | { kind: "text"; text: string; usage?: Partial<FakeUsage> }
  /** One or more tool calls, optionally preceded by assistant text. */
  | {
      kind: "tool_calls";
      text?: string;
      calls: Array<{ id: string; name: string; arguments: unknown }>;
      usage?: Partial<FakeUsage>;
    }
  /** A raw HTTP failure, for exercising the engine's error mapping. */
  | { kind: "http_error"; status: number; body?: string };

/**
 * Decide what the model says. `index` is the 0-based ordinal of this
 * chat-completions request within the server's lifetime, across every session
 * (a delegated child's requests are interleaved with its parent's).
 */
export type Responder = (req: RecordedRequest, index: number) => FakeReply;

export interface CatalogEntry {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: Record<string, string>;
}

export interface FakeOpenRouter {
  /** e.g. "http://127.0.0.1:53125" — pass as BRAID_E2E_OPENROUTER_BASE. */
  readonly baseUrl: string;
  /** Every request the server has seen, oldest first. */
  readonly requests: RecordedRequest[];
  /** Just the chat-completions requests, oldest first. */
  chatRequests(): RecordedRequest[];
  setResponder(responder: Responder): void;
  close(): Promise<void>;
}

const DEFAULT_USAGE: FakeUsage = {
  prompt_tokens: 1200,
  completion_tokens: 40,
  cached_tokens: 0,
};

// ─────────────────────────────────────────────────────────────────────────────
// Request helpers, for use inside a Responder
// ─────────────────────────────────────────────────────────────────────────────

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = part as Record<string, unknown>;
        return typeof p["text"] === "string" ? p["text"] : "";
      })
      .join("\n");
  }
  return "";
}

/** The most recent `user` message's text, which is the prompt just issued. */
export function lastUserText(req: RecordedRequest): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const msg = req.messages[i];
    if (msg && msg.role === "user") return textOf(msg.content);
  }
  return "";
}

/** The system prompt (always message 0 for an OpenRouter session). */
export function systemText(req: RecordedRequest): string {
  const first = req.messages[0];
  return first && first.role === "system" ? first.content : "";
}

/** Every `tool` message in the history, oldest first. */
export function toolMessages(req: RecordedRequest): Array<{ name: string; content: string }> {
  const out: Array<{ name: string; content: string }> = [];
  for (const msg of req.messages) {
    if (msg.role === "tool") out.push({ name: msg.name, content: msg.content });
  }
  return out;
}

/** Concatenation of every tool result the model has been shown so far. */
export function allToolText(req: RecordedRequest): string {
  return toolMessages(req)
    .map((m) => `${m.name}:\n${m.content}`)
    .join("\n---\n");
}

/** True once the model has been handed at least one tool result. */
export function hasToolResults(req: RecordedRequest): boolean {
  return req.messages.some((m) => m.role === "tool");
}

// ─────────────────────────────────────────────────────────────────────────────
// SSE rendering
// ─────────────────────────────────────────────────────────────────────────────

function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

/** Split a string into `n` roughly equal pieces so the client must reassemble. */
function shred(value: string, n: number): string[] {
  if (value.length === 0) return [""];
  const size = Math.max(1, Math.ceil(value.length / n));
  const parts: string[] = [];
  for (let i = 0; i < value.length; i += size) parts.push(value.slice(i, i + size));
  return parts;
}

function usageFrame(id: string, finishReason: string, usage: FakeUsage): string {
  const payload: Record<string, unknown> = {
    id,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
      prompt_tokens_details: { cached_tokens: usage.cached_tokens },
      ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
    },
  };
  return frame(payload);
}

function writeSse(res: ServerResponse, reply: FakeReply, index: number): void {
  const id = `gen-e2e-${index}`;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    Connection: "close",
  });

  // A real provider emits keep-alive comments; the engine must skip them.
  res.write(": OPENROUTER PROCESSING\n\n");

  if (reply.kind === "text") {
    const usage = { ...DEFAULT_USAGE, ...reply.usage };
    for (const piece of shred(reply.text, 3)) {
      res.write(frame({ id, choices: [{ index: 0, delta: { role: "assistant", content: piece } }] }));
    }
    res.write(usageFrame(id, "stop", usage));
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  // The union also has an `http_error` variant, which is handled earlier;
  // narrow explicitly so this stays true if a variant is ever added.
  if (reply.kind !== "tool_calls") {
    res.write("data: [DONE]\n\n");
    res.end();
    return;
  }

  const usage = { ...DEFAULT_USAGE, ...reply.usage };
  if (reply.text) {
    res.write(frame({ id, choices: [{ index: 0, delta: { role: "assistant", content: reply.text } }] }));
  }
  reply.calls.forEach((call, i) => {
    // Header frame: id + name, empty arguments — exactly how OpenAI opens a call.
    res.write(
      frame({
        id,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: i, id: call.id, type: "function", function: { name: call.name, arguments: "" } },
              ],
            },
          },
        ],
      }),
    );
    // Argument fragments, deliberately split mid-JSON.
    for (const piece of shred(JSON.stringify(call.arguments), 3)) {
      res.write(
        frame({
          id,
          choices: [{ index: 0, delta: { tool_calls: [{ index: i, function: { arguments: piece } }] } }],
        }),
      );
    }
  });
  res.write(usageFrame(id, "tool_calls", usage));
  res.write("data: [DONE]\n\n");
  res.end();
}

/**
 * The non-streaming form (`stream: false`). Braid only sends this from the
 * compaction summarizer, which asks for prose and never offers tools — so a
 * `tool_calls` reply degrades to its optional text rather than inventing a
 * tool-call shape no caller would read.
 */
function writeJsonCompletion(res: ServerResponse, reply: FakeReply): void {
  const text = reply.kind === "text" ? reply.text : reply.kind === "tool_calls" ? (reply.text ?? "") : "";
  const usage = { ...DEFAULT_USAGE, ...(reply.kind === "http_error" ? {} : reply.usage) };
  const body = JSON.stringify({
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      prompt_tokens_details: { cached_tokens: usage.cached_tokens },
    },
  });
  res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}

// ─────────────────────────────────────────────────────────────────────────────
// Server
// ─────────────────────────────────────────────────────────────────────────────

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export interface StartFakeOptions {
  /** Initial responder. Replaceable per test with `setResponder`. */
  responder?: Responder;
  /** Served from GET /api/v1/models. */
  catalog?: CatalogEntry[];
}

export async function startFakeOpenRouter(options: StartFakeOptions = {}): Promise<FakeOpenRouter> {
  const requests: RecordedRequest[] = [];
  let responder: Responder =
    options.responder ?? (() => ({ kind: "text", text: "fake openrouter: no responder configured" }));
  const catalog = options.catalog ?? [];
  let chatCount = 0;

  const server: Server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";

      if (req.method === "GET" && path.endsWith("/models")) {
        const body = JSON.stringify({ data: catalog });
        requests.push({
          path,
          model: "",
          stream: false,
          messages: [],
          toolNames: [],
          authorization: req.headers.authorization,
          body: {},
        });
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }

      if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(await readBody(req)) as Record<string, unknown>;
      } catch (err) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end(`fake openrouter: unparseable request body: ${String(err)}`);
        return;
      }

      const rawTools = Array.isArray(parsed["tools"]) ? (parsed["tools"] as unknown[]) : [];
      const recorded: RecordedRequest = {
        path,
        model: typeof parsed["model"] === "string" ? parsed["model"] : "",
        stream: parsed["stream"] === true,
        messages: Array.isArray(parsed["messages"]) ? (parsed["messages"] as WireMessage[]) : [],
        toolNames: rawTools.map((t) => {
          const fn = (t as Record<string, unknown>)["function"] as Record<string, unknown> | undefined;
          return typeof fn?.["name"] === "string" ? (fn["name"] as string) : "";
        }),
        authorization: req.headers.authorization,
        body: parsed,
      };
      requests.push(recorded);

      const index = chatCount++;
      let reply: FakeReply;
      try {
        reply = responder(recorded, index);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`fake openrouter: responder threw: ${message}`);
        return;
      }

      if (reply.kind === "http_error") {
        const body = reply.body ?? `fake openrouter: HTTP ${reply.status}`;
        res.writeHead(reply.status, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body) });
        res.end(body);
        return;
      }

      if (recorded.stream) writeSse(res, reply, index);
      else writeJsonCompletion(res, reply);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    requests,
    chatRequests() {
      return requests.filter((r) => r.path.endsWith("/chat/completions"));
    },
    setResponder(next: Responder) {
      responder = next;
      chatCount = 0;
    },
    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    },
  };
}
