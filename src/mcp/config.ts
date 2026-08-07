/**
 * MCP server config discovery.
 *
 * Reads Claude Code's own config shape from three sources, in precedence order
 * (later wins on a name collision):
 *
 *   1. `~/.claude.json`            -> `.mcpServers`   (source: "global")
 *   2. `<project>/.mcp.json`       -> `.mcpServers`   (source: "project")
 *   3. `~/.braid/config.jsonc`     -> `.mcpServers`   (source: "braid")
 *
 * A missing file at any of these paths is normal (not an error, no warning).
 * A file that exists but fails to parse, or whose `mcpServers` value has the
 * wrong shape, produces one warning and that source is skipped entirely.
 * Individual malformed server entries within an otherwise-valid file are
 * skipped one at a time, each with its own warning, so one bad entry doesn't
 * take down the rest of the file.
 *
 * We parse with `jsonc-parser` for all three files (not just the `.jsonc`
 * one) because it accepts plain JSON as a strict subset and additionally
 * tolerates comments/trailing commas users may have hand-edited in.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import type { McpServerConfig } from "../types.js";

/**
 * A `McpServerConfig` with one extra, braid-specific field. `types.ts` is
 * frozen (not mine to extend — see the file's own header), so this lives
 * here as an additive extension, mirroring the `McpToolHandler`/`deferred`
 * pattern in index.ts.
 *
 * `connectTimeoutMs` lets a single slow server (an ssh tunnel to a box that
 * may be waking from idle, or just on a slow network) get a longer connect
 * budget than the registry-wide default, without forcing every other server
 * to wait that long too. Read from an entry's own `"connectTimeoutMs"` key —
 * a braid-only addition to the shared Claude Code config shape; Claude Code
 * itself ignores keys it doesn't recognize, so this is safe to hand-edit
 * into `~/.claude.json`/`.mcp.json` alongside the standard fields.
 */
export interface McpServerConfigResolved extends McpServerConfig {
  /** Per-server override for the connect timeout (ms). Must be a positive number. */
  connectTimeoutMs?: number;
}

export interface DiscoverMcpServersResult {
  servers: McpServerConfigResolved[];
  warnings: string[];
}

type ConfigSource = McpServerConfig["source"];

/** Discover and merge MCP server configs from all three sources. Never throws. */
export async function discoverMcpServers(cwd: string, homeDir: string): Promise<DiscoverMcpServersResult> {
  const warnings: string[] = [];

  const globalPath = path.join(homeDir, ".claude.json");
  const projectPath = path.join(cwd, ".mcp.json");
  const braidPath = path.join(homeDir, ".braid", "config.jsonc");

  // Precedence: global -> project -> braid, later wins on name collision.
  // Read in that order and let a Map's natural "last write wins" do the merge.
  const globalServers = await loadServersFromFile(globalPath, "global", warnings);
  const projectServers = await loadServersFromFile(projectPath, "project", warnings);
  const braidServers = await loadServersFromFile(braidPath, "braid", warnings);

  const merged = new Map<string, McpServerConfigResolved>();
  for (const [name, cfg] of globalServers) merged.set(name, cfg);
  for (const [name, cfg] of projectServers) merged.set(name, cfg);
  for (const [name, cfg] of braidServers) merged.set(name, cfg);

  return { servers: Array.from(merged.values()), warnings };
}

async function loadServersFromFile(
  filePath: string,
  source: ConfigSource,
  warnings: string[],
): Promise<Map<string, McpServerConfigResolved>> {
  const result = new Map<string, McpServerConfigResolved>();

  let text: string;
  try {
    text = await fs.readFile(filePath, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return result; // missing file: normal, not an error
    warnings.push(`mcp: could not read ${filePath}: ${errorMessage(err)}`);
    return result;
  }

  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    warnings.push(`mcp: ${filePath} is not valid JSON/JSONC (${errors.length} parse error(s)); skipping`);
    return result;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    warnings.push(`mcp: ${filePath} does not contain a JSON object; skipping`);
    return result;
  }

  const mcpServers = (parsed as Record<string, unknown>).mcpServers;
  if (mcpServers === undefined) {
    return result; // file has no mcpServers key: normal, nothing to add
  }
  if (typeof mcpServers !== "object" || mcpServers === null || Array.isArray(mcpServers)) {
    warnings.push(`mcp: ${filePath} "mcpServers" is not an object; skipping`);
    return result;
  }

  for (const [rawName, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
    const name = sanitizeServerName(rawName);
    if (name !== rawName) {
      warnings.push(
        `mcp: ${filePath} server "${rawName}" contains characters that are illegal in a tool ` +
          `name; using "${name}" instead (tools appear as mcp__${name}__<tool>)`,
      );
    }
    const normalized = normalizeEntry(name, rawEntry, source, filePath, warnings);
    if (normalized) result.set(name, normalized);
  }
  return result;
}

/**
 * Make a config key safe to embed in a tool name.
 *
 * Tool names must match `^[a-zA-Z0-9_-]{1,128}$`. A server key with a space in
 * it would otherwise mint `mcp__weird name__do_it`, and an invalid name in the
 * list invalidates the WHOLE request's tools — one oddly-named server in
 * `~/.claude.json` would take down every session, not just its own tools.
 *
 * Double underscores are collapsed because `__` is the field separator in
 * `mcp__<server>__<tool>`; leaving them in would make the name ambiguous to
 * parse back apart.
 */
export function sanitizeServerName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_{2,}/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 64) : "server";
}

function normalizeEntry(
  name: string,
  raw: unknown,
  source: ConfigSource,
  filePath: string,
  warnings: string[],
): McpServerConfigResolved | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    warnings.push(`mcp: ${filePath} server "${name}" is not an object; skipping`);
    return undefined;
  }
  const entry = raw as Record<string, unknown>;

  const declaredType = typeof entry.type === "string" ? entry.type : undefined;
  const command = typeof entry.command === "string" ? entry.command : undefined;
  const url = typeof entry.url === "string" ? entry.url : undefined;

  // A server is either stdio (we spawn a `command`) or remote (we talk to a
  // `url`) — never both. Claude Code writes exactly one, so an entry carrying
  // both is almost certainly a hand-edit mistake; silently preferring one over
  // the other would mask it, so the whole entry is rejected with a clear error.
  if (command !== undefined && url !== undefined) {
    warnings.push(
      `mcp: ${filePath} server "${name}" has both "command" and "url"; exactly ` +
        `one is allowed (stdio uses "command", remote uses "url"); skipping`,
    );
    return undefined;
  }

  // Accept type: "stdio" | "http" | "sse" verbatim; otherwise default to "stdio"
  // when a command is present and "http" when a url is present, per spec.
  let transport: McpServerConfig["transport"];
  if (declaredType === "stdio" || declaredType === "http" || declaredType === "sse") {
    transport = declaredType;
  } else if (command !== undefined) {
    transport = "stdio";
  } else if (url !== undefined) {
    transport = "http";
  } else {
    warnings.push(
      `mcp: ${filePath} server "${name}" has no recognizable "type"/"command"/"url"; skipping`,
    );
    return undefined;
  }

  if (transport === "stdio" && command === undefined) {
    warnings.push(`mcp: ${filePath} server "${name}" declares stdio transport but has no "command"; skipping`);
    return undefined;
  }
  if ((transport === "http" || transport === "sse") && url === undefined) {
    warnings.push(`mcp: ${filePath} server "${name}" declares ${transport} transport but has no "url"; skipping`);
    return undefined;
  }

  // Remote transports talk HTTP by definition; a url with any other scheme
  // (ftp:, mailto:, a bare host with no scheme at all, ...) is a config bug we
  // refuse to guess our way past. Limiting to http/https here also keeps the
  // client's `new URL(...)` construction infallible at connect time.
  if ((transport === "http" || transport === "sse") && url !== undefined) {
    const scheme = urlScheme(url);
    if (scheme !== "http" && scheme !== "https") {
      warnings.push(
        `mcp: ${filePath} server "${name}" has a url with an unsupported scheme ` +
          `${scheme === undefined ? "(the url does not parse)" : `\`${scheme}\``} ` +
          `(http/https only); skipping`,
      );
      return undefined;
    }
  }

  const args = Array.isArray(entry.args)
    ? entry.args.filter((a): a is string => typeof a === "string")
    : undefined;
  const env = isStringRecord(entry.env) ? entry.env : undefined;
  const headers = resolveRemoteHeaders(entry.headers, name, filePath, warnings);

  const config: McpServerConfigResolved = { name, transport, source };
  if (command !== undefined) config.command = command;
  if (args !== undefined) config.args = args;
  if (env !== undefined) config.env = env;
  if (url !== undefined) config.url = url;
  if (headers !== undefined) config.headers = headers;

  // Braid-only extension (not part of Claude Code's shape): a per-server
  // connect timeout override. Invalid values are warned about and dropped —
  // never enough to skip the whole server entry, since the server is
  // otherwise well-formed and should still get the registry-wide default.
  if ("connectTimeoutMs" in entry) {
    const rawTimeout = entry.connectTimeoutMs;
    if (typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0) {
      config.connectTimeoutMs = rawTimeout;
    } else {
      warnings.push(
        `mcp: ${filePath} server "${name}" has an invalid "connectTimeoutMs" (must be a positive number); ` +
          `ignoring it and using the default connect timeout`,
      );
    }
  }

  return config;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((v) => typeof v === "string");
}

/** The scheme of a url string if it parses, else undefined (malformed url). */
function urlScheme(url: string): string | undefined {
  try {
    return new URL(url).protocol.replace(/:$/, "");
  } catch {
    return undefined;
  }
}

/** Matches `${VAR_NAME}` tokens inside a header value. */
const HEADER_ENV_REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Expand `${ENV_VAR}` references inside a remote server's header values
 * against the current process environment, supporting the pattern users
 * hand-write into Claude Code config as `"Authorization": "Bearer
 * ${ANTHROPIC_API_KEY}"`. (There is no stdio-env precedent to mirror here —
 * stdio `env` is passed through verbatim to the spawned process, so the two
 * are deliberately independent.)
 *
 * A header that references an unset/empty variable is dropped with a warning
 * rather than sent literally as `${VAR}`: a secret header reaching the server
 * as the literal template string would fail auth confusingly and look like a
 * typo. The server entry itself is still loaded (degrade to warning, never
 * crash) — just without that one header.
 */
function resolveRemoteHeaders(
  raw: unknown,
  name: string,
  filePath: string,
  warnings: string[],
): Record<string, string> | undefined {
  if (!isStringRecord(raw)) return undefined;
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const missing = new Set<string>();
    const expanded = value.replace(HEADER_ENV_REF, (_m, varName: string) => {
      const envValue = process.env[varName];
      if (envValue === undefined || envValue === "") {
        missing.add(varName);
        return value; // placeholder; the header is dropped below anyway
      }
      return envValue;
    });
    if (missing.size > 0) {
      warnings.push(
        `mcp: ${filePath} server "${name}" header "${key}" references one or more ` +
          `environment variables that are not set (${[...missing].map((v) => `\${${v}}`).join(", ")}); ` +
          `dropping that header (the server is still loaded)`,
      );
      continue;
    }
    resolved[key] = expanded;
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
