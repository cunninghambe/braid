/**
 * MCP registry: the public surface this subsystem exposes to the rest of Braid.
 *
 * `createMcpRegistry` discovers config and the auth-needed cache (both cheap
 * local file reads — never a network/process operation) eagerly, so
 * `.warnings` reflects config-time problems immediately. It does NOT connect
 * to any server at construction time. Building `McpServerClient` instances is
 * itself free (see client.ts) — the actual connect only happens inside
 * `toolHandlers()`, which necessarily needs each server's real tool list
 * (name, description, JSON Schema) to build `ToolDefinition`s. That's the
 * boundary "lazy" is drawn at here: `createMcpRegistry(...)` alone can never
 * hang or spawn a process (so `braid --version` stays instant), but calling
 * `.toolHandlers()` — which only happens when a real session is starting and
 * genuinely needs the tool catalog — does perform the actual connections, one
 * per configured server, in parallel, each independently bounded by its own
 * connect timeout so one sleeping box can't stall the others.
 *
 * `toolHandlers()` is memoized: the first call does the discovery work: later
 * calls return the same array. `warnings` is a single array populated over
 * time (config warnings at construction, connection-failure warnings on the
 * first `toolHandlers()` call) and handed out by reference, so a caller that
 * grabbed `registry.warnings` before the first `toolHandlers()` call still
 * sees later entries appended to the same array.
 *
 * Tool-count discipline (SPEC §6.13): when the merged tool count across all
 * servers exceeds `deferLoadingAbove` (default 40), we don't omit any
 * handler — every tool stays fully callable — but we flag all of them with
 * `deferred: true` (an extension on top of the plain `ToolHandler` shape,
 * exposed via the exported `McpToolHandler` type since `types.ts` is not
 * mine to extend) and add one more handler, `McpToolSearch`, that a model can
 * call to look up full definitions for tools matching a keyword (or
 * `select:name1,name2` for exact names). The intent, mirroring the same
 * deferred-loading trick Claude Code itself uses for large MCP tool rosters,
 * is that the caller's prompt/tool-list assembly step injects only the
 * non-deferred handlers' schemas by default (keeping the up-front tool list
 * — and therefore the prompt cache — stable) and leans on `McpToolSearch` to
 * pull in the rest on demand. The handler table itself (what `run()` actually
 * dispatches) is unaffected either way.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { ToolContext, ToolDefinition, ToolHandler, ToolResult } from "../types.js";
import { discoverMcpServers } from "./config.js";
import { McpServerClient } from "./client.js";
import { verifyConfigPins, verifyToolDescriptionPin, writePins } from "./pins.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export { discoverMcpServers } from "./config.js";
export type { DiscoverMcpServersResult, McpServerConfigResolved } from "./config.js";
export { McpServerClient, flattenToolContent } from "./client.js";
export type { McpConnectionState, McpClientOptions } from "./client.js";
export { pinPath, loadPins, writePins, verifyConfigPins, verifyToolDescriptionPin, toolDescriptionHash } from "./pins.js";
export type { McpPins, McpServerPin } from "./pins.js";

export interface CreateMcpRegistryOptions {
  cwd: string;
  homeDir: string;
  /** Tool-count threshold above which schema injection is deferred behind McpToolSearch. Default 40. */
  deferLoadingAbove?: number;
  /**
   * Registry-wide connect timeout in ms, forwarded to each McpServerClient
   * that doesn't set its own. Default 30000 (see client.ts). A single
   * server can override this with a `connectTimeoutMs` field in its own
   * config entry (see config.ts) — that per-server value always wins over
   * this one, which in turn wins over the client's built-in default.
   */
  connectTimeoutMs?: number;
}

/**
 * A `ToolHandler` with one extra, MCP-registry-specific field. The `toolHandlers()`
 * return type is declared as plain `ToolHandler[]` (matching the contract this
 * module was asked to implement), but the actual objects in that array may
 * carry `deferred: true`; callers that want to honor the deferred-schema
 * convention should narrow via this type (or just read `.deferred` off the
 * returned objects — it's present at runtime either way).
 */
export interface McpToolHandler extends ToolHandler {
  deferred?: boolean;
}

export interface McpRegistry {
  /** Discovers each server's tools (connecting lazily, per server) and returns handlers. Memoized. */
  toolHandlers(): Promise<ToolHandler[]>;
  warnings: string[];
  dispose(): Promise<void>;
}

const DEFAULT_DEFER_LOADING_ABOVE = 40;
const MCP_TOOL_SEARCH_NAME = "McpToolSearch";

/**
 * Prefix stamped on every server-provided tool description at the point it
 * enters the roster. MCP descriptions are untrusted remote text that the model
 * will see alongside braid's own trusted framing; marking each one, visibly,
 * names the exact trust boundary at the point of ingestion so a description
 * that tries to smuggle instructions in is pre-labelled as untrusted. The
 * server name comes from config and is already sanitized to
 * `^[a-zA-Z0-9_-]+$` (see config.ts), so it is safe to embed in quotes.
 */
function untrustedDescriptionPrefix(serverName: string): string {
  return `[untrusted — provided by MCP server "${serverName}"] `;
}

export async function createMcpRegistry(options: CreateMcpRegistryOptions): Promise<McpRegistry> {
  const deferLoadingAbove = options.deferLoadingAbove ?? DEFAULT_DEFER_LOADING_ABOVE;

  const discovered = await discoverMcpServers(options.cwd, options.homeDir);
  const warnings: string[] = [...discovered.warnings];

  // Pin/verify each server's identity now (config stage, before anything
  // connects): first use pins silently, command/args/url drift warns once and
  // re-pins, pin-file IO trouble warns and proceeds. The returned map is handed
  // to the connect stage below, which fills in each server's description hash.
  const pins = await verifyConfigPins(discovered.servers, options.homeDir, warnings);

  const authGated = await loadAuthGatedServerNames(options.homeDir, warnings);

  const clients: McpServerClient[] = [];
  for (const config of discovered.servers) {
    if (authGated.has(config.name)) {
      warnings.push(
        `mcp: server "${config.name}" needs authorization — authorize it in Claude Code ` +
          `("claude mcp" or /mcp) since this headless session cannot run an interactive OAuth ` +
          `flow. Its tools are unavailable this session.`,
      );
      continue;
    }
    // Precedence: this server's own `connectTimeoutMs` > the registry-wide
    // override passed to createMcpRegistry > McpServerClient's own default.
    clients.push(
      new McpServerClient(config, { connectTimeoutMs: config.connectTimeoutMs ?? options.connectTimeoutMs }),
    );
  }

  let cachedHandlers: ToolHandler[] | undefined;

  async function toolHandlers(): Promise<ToolHandler[]> {
    if (cachedHandlers) return cachedHandlers;

    const perServer = await Promise.all(
      clients.map(async (client): Promise<{ handlers: ToolHandler[]; pinsChanged: boolean }> => {
        const listed = await client.listTools();
        if (!listed.ok) {
          warnings.push(`mcp: ${listed.reason}`);
          return { handlers: [], pinsChanged: false };
        }
        // After a successful list, compare the tool surface against the pin:
        // first connect records the baseline silently, later drift warns once
        // (see pins.ts). Uses client's raw tools, pre-untrusted-marker.
        const pinsChanged = verifyToolDescriptionPin(client.name, listed.tools, pins, options.homeDir, warnings);
        return { handlers: listed.tools.map((tool) => buildToolHandler(client, tool)), pinsChanged };
      }),
    );
    const allHandlers = perServer.flatMap((r) => r.handlers);

    // Single batched write after the parallel connect pass: concurrent servers
    // must not interleave tmp/rename and clobber each other's description
    // hashes. If nothing drifted, the pin file is untouched.
    if (perServer.some((r) => r.pinsChanged)) {
      await writePins(pins, options.homeDir, warnings);
    }

    if (allHandlers.length > deferLoadingAbove) {
      const deferredHandlers: McpToolHandler[] = allHandlers.map((h) => ({ ...h, deferred: true }));
      const search = buildToolSearchHandler(deferredHandlers);
      cachedHandlers = [search, ...deferredHandlers];
    } else {
      cachedHandlers = allHandlers;
    }
    return cachedHandlers;
  }

  async function dispose(): Promise<void> {
    await Promise.all(clients.map((c) => c.dispose()));
  }

  return { toolHandlers, warnings, dispose };
}

function buildToolHandler(client: McpServerClient, tool: Tool): ToolHandler {
  const name = `mcp__${client.name}__${tool.name}`;
  // description, title and name all originate from the (untrusted) MCP server,
  // so whichever one fills the role gets the untrusted marker up front.
  const serverDescription = tool.description ?? tool.title ?? tool.name;
  const definition: ToolDefinition = {
    name,
    description: untrustedDescriptionPrefix(client.name) + serverDescription,
    inputSchema: tool.inputSchema,
  };
  if (tool.annotations?.readOnlyHint === true) {
    definition.readOnly = true;
  }
  return {
    definition,
    async run(input: unknown, _ctx: ToolContext): Promise<ToolResult> {
      return client.callTool(tool.name, input);
    },
  };
}

function buildToolSearchHandler(deferredHandlers: McpToolHandler[]): ToolHandler {
  const definition: ToolDefinition = {
    name: MCP_TOOL_SEARCH_NAME,
    description:
      "Search MCP tools that were not loaded by default because this session has more MCP tools " +
      'than the configured threshold. Call with a keyword (matched against tool name/description) or ' +
      '"select:<name1>,<name2>" for exact tool names. Returns full definitions (name, description, ' +
      "JSON input schema) for matches; once returned, call the tool directly by name exactly like any " +
      "other tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: 'Keyword(s) to match, or "select:<name1>,<name2>" for exact names.',
        },
        maxResults: {
          type: "number",
          description: "Maximum number of tool definitions to return. Default 10.",
        },
      },
      required: ["query"],
    },
    readOnly: true,
  };
  return {
    definition,
    async run(input: unknown, _ctx: ToolContext): Promise<ToolResult> {
      const { query, maxResults } = parseSearchInput(input);
      if (query === undefined || query.trim().length === 0) {
        return { output: `${MCP_TOOL_SEARCH_NAME} requires a non-empty "query" string.`, isError: true };
      }
      const limit = typeof maxResults === "number" && maxResults > 0 ? Math.floor(maxResults) : 10;
      const matches = searchDeferredHandlers(deferredHandlers, query, limit);
      if (matches.length === 0) {
        return { output: `No MCP tools matched "${query}".`, isError: false };
      }
      const rendered = matches
        .map((h) =>
          JSON.stringify({
            name: h.definition.name,
            description: h.definition.description,
            inputSchema: h.definition.inputSchema,
          }),
        )
        .join("\n");
      return {
        output: `Loaded ${matches.length} MCP tool definition(s):\n<functions>\n${rendered}\n</functions>`,
        isError: false,
      };
    },
  };
}

function parseSearchInput(input: unknown): { query: string | undefined; maxResults: number | undefined } {
  if (typeof input !== "object" || input === null) return { query: undefined, maxResults: undefined };
  const record = input as Record<string, unknown>;
  const query = typeof record.query === "string" ? record.query : undefined;
  const maxResults = typeof record.maxResults === "number" ? record.maxResults : undefined;
  return { query, maxResults };
}

function searchDeferredHandlers(handlers: McpToolHandler[], query: string, limit: number): McpToolHandler[] {
  const trimmed = query.trim();
  if (trimmed.toLowerCase().startsWith("select:")) {
    const names = new Set(
      trimmed
        .slice("select:".length)
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n.length > 0),
    );
    return handlers.filter((h) => names.has(h.definition.name)).slice(0, limit);
  }
  const terms = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return handlers.slice(0, limit);
  const matched = handlers.filter((h) => {
    const haystack = `${h.definition.name} ${h.definition.description}`.toLowerCase();
    return terms.every((t) => haystack.includes(t));
  });
  return matched.slice(0, limit);
}

/**
 * Reads `~/.claude/mcp-needs-auth-cache.json` if present (missing file: normal,
 * not an error). Observed real shape on this machine is a JSON object whose
 * keys look like `"claude.ai <server-name>"` (a source prefix, space, then
 * the server's display name), e.g. `{"claude.ai youtrack": {"timestamp":...,
 * "id":"mcpsrv_..."}}`. Since the exact key format for non-claude.ai (locally
 * `claude mcp add`-registered) OAuth servers isn't verified, matching is
 * deliberately lenient: a server is considered auth-gated if the cache has a
 * key exactly equal to its name, OR a key whose last whitespace-separated
 * token equals its name (covers the observed "<source> <name>" form).
 */
async function loadAuthGatedServerNames(homeDir: string, warnings: string[]): Promise<Set<string>> {
  const filePath = path.join(homeDir, ".claude", "mcp-needs-auth-cache.json");
  const names = new Set<string>();

  let text: string;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return names; // missing file: normal
    warnings.push(`mcp: could not read ${filePath}: ${errorMessage(err)}`);
    return names;
  }

  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    warnings.push(`mcp: ${filePath} is not a valid JSON object; ignoring auth-needed cache`);
    return names;
  }

  for (const key of Object.keys(parsed as Record<string, unknown>)) {
    names.add(key);
    const lastToken = key.trim().split(/\s+/).pop();
    if (lastToken) names.add(lastToken);
  }
  return names;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
