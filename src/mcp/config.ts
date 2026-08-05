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

export interface DiscoverMcpServersResult {
  servers: McpServerConfig[];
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

  const merged = new Map<string, McpServerConfig>();
  for (const [name, cfg] of globalServers) merged.set(name, cfg);
  for (const [name, cfg] of projectServers) merged.set(name, cfg);
  for (const [name, cfg] of braidServers) merged.set(name, cfg);

  return { servers: Array.from(merged.values()), warnings };
}

async function loadServersFromFile(
  filePath: string,
  source: ConfigSource,
  warnings: string[],
): Promise<Map<string, McpServerConfig>> {
  const result = new Map<string, McpServerConfig>();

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

  for (const [name, rawEntry] of Object.entries(mcpServers as Record<string, unknown>)) {
    const normalized = normalizeEntry(name, rawEntry, source, filePath, warnings);
    if (normalized) result.set(name, normalized);
  }
  return result;
}

function normalizeEntry(
  name: string,
  raw: unknown,
  source: ConfigSource,
  filePath: string,
  warnings: string[],
): McpServerConfig | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    warnings.push(`mcp: ${filePath} server "${name}" is not an object; skipping`);
    return undefined;
  }
  const entry = raw as Record<string, unknown>;

  const declaredType = typeof entry.type === "string" ? entry.type : undefined;
  const command = typeof entry.command === "string" ? entry.command : undefined;
  const url = typeof entry.url === "string" ? entry.url : undefined;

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

  const args = Array.isArray(entry.args)
    ? entry.args.filter((a): a is string => typeof a === "string")
    : undefined;
  const env = isStringRecord(entry.env) ? entry.env : undefined;
  const headers = isStringRecord(entry.headers) ? entry.headers : undefined;

  const config: McpServerConfig = { name, transport, source };
  if (command !== undefined) config.command = command;
  if (args !== undefined) config.args = args;
  if (env !== undefined) config.env = env;
  if (url !== undefined) config.url = url;
  if (headers !== undefined) config.headers = headers;
  return config;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).every((v) => typeof v === "string");
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
