/**
 * MCP client: one connection per server, connected lazily.
 *
 * SDK import paths verified against the installed `@modelcontextprotocol/sdk`
 * (package.json reports 1.30.0, satisfying the pinned "^1.12.0" dependency)
 * by reading its `exports` map and the referenced `.d.ts` files directly:
 *   - node_modules/@modelcontextprotocol/sdk/package.json (exports map)
 *   - .../dist/esm/client/index.d.ts   (Client, ClientOptions)
 *   - .../dist/esm/client/stdio.d.ts   (StdioClientTransport, StdioServerParameters,
 *                                       getDefaultEnvironment)
 *   - .../dist/esm/client/streamableHttp.d.ts (StreamableHTTPClientTransport,
 *                                       StreamableHTTPClientTransportOptions)
 *   - .../dist/esm/client/sse.d.ts     (SSEClientTransport, SSEClientTransportOptions)
 *   - .../dist/esm/types.d.ts          (Tool, ContentBlock, CallToolRequest params shape)
 *   - .../dist/esm/shared/transport.d.ts (Transport)
 *   - .../dist/esm/shared/protocol.d.ts  (RequestOptions.timeout, Protocol#onclose/#onerror)
 *
 * Transport selection mirrors the config shape (see config.ts): `command`
 * entries get a `StdioClientTransport`; `url` entries get a remote transport —
 * `StreamableHTTPClientTransport` for `http` (the modern protocol, and the
 * default inferred for a bare `url`) and `SSEClientTransport` for the legacy
 * `sse` type. Remote headers (with `${ENV_VAR}` already expanded by config.ts)
 * ride every HTTP request the transport makes; for SSE that includes the
 * initial EventSource GET, not just the POSTs.
 *
 * Lazy connection: constructing an McpServerClient does nothing observable —
 * no process spawn, no socket. The first call to listTools() or callTool()
 * triggers doConnect(), and every call after that reuses the same in-flight
 * or completed connection. This is deliberate: one real server on this
 * machine ("hetzner") is an ssh tunnel to a box that may be asleep, and
 * `braid --version` must return instantly regardless of its state.
 *
 * A server that fails to connect (spawn error, timeout, handshake failure)
 * is marked "failed" once; every subsequent listTools()/callTool() for that
 * server returns a structured failure instead of retrying or throwing, so a
 * flaky server degrades to "its tools are unavailable" rather than crashing
 * or repeatedly hanging the harness.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
  type StdioServerParameters,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ContentBlock, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { McpServerConfig, ToolResult } from "../types.js";

export type McpConnectionState = "idle" | "connecting" | "ready" | "failed";

export interface McpClientOptions {
  /**
   * Connection timeout in ms (covers process spawn through the initialize
   * handshake). Default 30000 — see `DEFAULT_CONNECT_TIMEOUT_MS` for why.
   */
  connectTimeoutMs?: number;
}

export type McpConnectResult = { ok: true } | { ok: false; reason: string };
export type McpListToolsResult = { ok: true; tools: Tool[] } | { ok: false; reason: string };

/**
 * Default connect budget, covering process spawn through the initialize
 * handshake. A warm ssh round-trip to the `hetzner` server (TCP handshake +
 * auth + spawning the remote `node` process + its module resolution)
 * measures well under 2s on this machine, but the budget has to cover the
 * unmeasured cold case too: a box waking from idle, a slow network path, or
 * a remote `node_modules` that needs disk I/O it doesn't need once warm.
 * 15s (the original default) is tight for that; 30s gives real headroom
 * without making a genuinely dead server hang around for a minute. A
 * specific server can still ask for more via its config's
 * `connectTimeoutMs` (see config.ts) — e.g. a tunnel known to be extra slow.
 */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;

/** One lazily-connected client for a single configured MCP server. */
export class McpServerClient {
  readonly config: McpServerConfig;
  private readonly connectTimeoutMs: number;
  private state: McpConnectionState = "idle";
  private client: Client | undefined;
  private connectPromise: Promise<void> | undefined;
  private failureReason: string | undefined;
  private toolsCache: Tool[] | undefined;

  constructor(config: McpServerConfig, options: McpClientOptions = {}) {
    this.config = config;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  get name(): string {
    return this.config.name;
  }

  get status(): McpConnectionState {
    return this.state;
  }

  /** Connects on first call; safe to call repeatedly, dedupes concurrent callers. */
  async ensureConnected(): Promise<McpConnectResult> {
    if (this.state === "ready") return { ok: true };
    if (this.state === "failed") {
      return { ok: false, reason: this.failureReason ?? `mcp server "${this.config.name}" is unavailable` };
    }
    if (!this.connectPromise) {
      this.connectPromise = this.doConnect();
    }
    try {
      await this.connectPromise;
      return { ok: true };
    } catch {
      return { ok: false, reason: this.failureReason ?? `mcp server "${this.config.name}" failed to connect` };
    }
  }

  async listTools(): Promise<McpListToolsResult> {
    const connected = await this.ensureConnected();
    if (!connected.ok) return connected;
    if (this.toolsCache) return { ok: true, tools: this.toolsCache };
    try {
      const result = await this.client!.listTools();
      this.toolsCache = result.tools;
      return { ok: true, tools: result.tools };
    } catch (err) {
      this.state = "failed";
      this.failureReason = `mcp server "${this.config.name}" failed to list tools: ${errorMessage(err)}`;
      return { ok: false, reason: this.failureReason };
    }
  }

  /** Calls a tool by its raw (unprefixed) name as known to this server. Never throws. */
  async callTool(toolName: string, args: unknown): Promise<ToolResult> {
    const connected = await this.ensureConnected();
    if (!connected.ok) {
      return { output: connected.reason, isError: true };
    }
    try {
      const raw = await this.client!.callTool({ name: toolName, arguments: toToolArguments(args) });
      return toToolResult(raw);
    } catch (err) {
      return {
        output: `mcp tool "${this.config.name}__${toolName}" call failed: ${errorMessage(err)}`,
        isError: true,
      };
    }
  }

  /** Closes the live connection, if any. Safe to call even if never connected. */
  async dispose(): Promise<void> {
    const client = this.client;
    if (client && (this.state === "ready" || this.state === "connecting")) {
      try {
        await client.close();
      } catch {
        // Best-effort; the process is going away either way.
      }
    }
    this.state = "failed";
    this.failureReason = `mcp server "${this.config.name}" was disposed`;
  }

  private async doConnect(): Promise<void> {
    this.state = "connecting";

    const built = this.buildTransport();
    if (!built.ok) {
      this.state = "failed";
      this.failureReason = built.reason;
      throw new Error(built.reason);
    }

    const client = new Client({ name: "braid", version: "0.1.0" }, { capabilities: {} });
    client.onerror = (err: Error) => {
      this.failureReason = `mcp server "${this.config.name}" error: ${errorMessage(err)}`;
    };
    client.onclose = () => {
      // A close after we were ready means the server died mid-session; mark it
      // failed so subsequent calls report an error instead of hanging or
      // silently reconnecting into a bad state.
      if (this.state === "ready") {
        this.state = "failed";
        this.failureReason = `mcp server "${this.config.name}" connection closed unexpectedly`;
      }
    };

    try {
      await withTimeout(
        client.connect(built.transport, { timeout: this.connectTimeoutMs }),
        this.connectTimeoutMs,
        `mcp server "${this.config.name}" did not respond within ${this.connectTimeoutMs}ms`,
      );
    } catch (err) {
      this.state = "failed";
      this.failureReason = `mcp server "${this.config.name}" failed to connect: ${errorMessage(err)}`;
      throw err;
    }

    this.client = client;
    this.state = "ready";
  }

  private buildTransport(): { ok: true; transport: Transport } | { ok: false; reason: string } {
    if (this.config.transport === "stdio") {
      if (!this.config.command) {
        return { ok: false, reason: `mcp server "${this.config.name}" is missing "command" for stdio transport` };
      }
      // The configured `env` is treated as additions on top of the SDK's safe
      // default-inherited environment (PATH, HOME/USERPROFILE, etc.), not a
      // replacement for it. The real fixture on this machine sets `env: {}`
      // for a server whose command is `ssh` — passing that literally to the
      // transport (which uses exactly what's given, no merge, when `env` is
      // present at all) would spawn `ssh` with no PATH and fail outright.
      const params: StdioServerParameters = {
        command: this.config.command,
        args: this.config.args,
        env: { ...getDefaultEnvironment(), ...(this.config.env ?? {}) },
      };
      return { ok: true, transport: new StdioClientTransport(params) };
    }
    if (this.config.transport === "http" || this.config.transport === "sse") {
      return this.buildRemoteTransport();
    }
    return {
      ok: false,
      reason: `mcp server "${this.config.name}" uses unknown transport "${this.config.transport}"`,
    };
  }

  private buildRemoteTransport(): { ok: true; transport: Transport } | { ok: false; reason: string } {
    const url = this.config.url;
    if (!url) {
      return {
        ok: false,
        reason: `mcp server "${this.config.name}" is missing "url" for ${this.config.transport} transport`,
      };
    }
    // config.ts already restricts remote urls to http/https (and rejects
    // urls that do not parse), so this construction is infallible in
    // practice — but keep the guard anyway so a hand-built config can't
    // crash the harness.
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, reason: `mcp server "${this.config.name}" has an invalid url "${url}"` };
    }
    // Headers here are final string-valued maps: config.ts already expanded
    // any `${ENV_VAR}` tokens (see config.ts resolveRemoteHeaders).
    const headers = this.config.headers;
    if (this.config.transport === "sse") {
      // Legacy SSE: the initial GET is an EventSource stream and every
      // message is a separate POST. The SDK's SSEClientTransport merges
      // `requestInit.headers` into ALL requests (the EventSource GET's fetch
      // and the POSTs — see its `_commonHeaders()`), so secret headers ride
      // both without needing a separate `eventSourceInit` (which has no
      // `headers` option in this SDK version anyway).
      return {
        ok: true,
        transport: new SSEClientTransport(parsed, {
          requestInit: headers ? { headers } : undefined,
        }),
      };
    }
    // Streamable HTTP — the modern protocol and the default inferred for a
    // bare `url` in config.ts.
    return {
      ok: true,
      transport: new StreamableHTTPClientTransport(parsed, {
        requestInit: headers ? { headers } : undefined,
      }),
    };
  }
}

/** Flattens MCP content blocks into model-facing text. Exported for direct unit testing. */
export function flattenToolContent(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push(block.text);
        break;
      case "image":
        parts.push(`[image: ${block.mimeType}, ~${approxBytes(block.data)} bytes]`);
        break;
      case "audio":
        parts.push(`[audio: ${block.mimeType}, ~${approxBytes(block.data)} bytes]`);
        break;
      case "resource": {
        const resource = block.resource;
        if ("text" in resource) {
          parts.push(resource.text);
        } else {
          const mime = resource.mimeType ? `, ${resource.mimeType}` : "";
          parts.push(`[resource: ${resource.uri}${mime}, ~${approxBytes(resource.blob)} bytes]`);
        }
        break;
      }
      case "resource_link":
        parts.push(`[resource link: ${block.uri}${block.name ? ` (${block.name})` : ""}]`);
        break;
      default:
        parts.push(JSON.stringify(block));
    }
  }
  return parts.join("\n");
}

function approxBytes(base64: string): number {
  return Math.round((base64.length * 3) / 4);
}

function toToolArguments(input: unknown): Record<string, unknown> | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  // Defensive fallback for a malformed/non-object call; forward something
  // rather than throwing, since ToolHandler.run must not throw for callers.
  return { value: input };
}

/** Accepts the SDK's callTool() result (modern `content[]` shape or the legacy `toolResult` shape). */
function toToolResult(raw: unknown): ToolResult {
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.content)) {
      const output = flattenToolContent(obj.content as ContentBlock[]);
      return {
        output: output.length > 0 ? output : "(tool returned empty content)",
        isError: obj.isError === true,
      };
    }
    if ("toolResult" in obj) {
      const toolResult = obj.toolResult;
      return {
        output: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult),
        isError: false,
      };
    }
  }
  return { output: "(tool returned no content)", isError: false };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
