/**
 * Agent registry discovery (SPEC.md §6.7).
 *
 * Scans the Claude Code `.claude/agents/*.md` format, extended with
 * cross-engine `model:` refs (the field is passed through untyped-checked as
 * a `ModelSelector` — resolution against the model registry happens
 * elsewhere):
 *
 *   <project>/.claude/agents/*.md  -> "project"
 *   ~/.claude/agents/*.md          -> "user"
 *   ~/.braid/agents/*.md           -> "braid"
 *
 * Precedence on name collision: project > user > braid (same rule as
 * skills). A `.md` file with missing/unparseable frontmatter is skipped with
 * a warning — never thrown. Absent directories (e.g. `~/.claude/agents` not
 * existing yet on this machine) are treated as "no agents there", not an error.
 */

import fg from "fast-glob";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

import type { AgentDefinition, ModelSelector } from "../types.js";

export interface AgentDiscoveryResult {
  agents: AgentDefinition[];
  warnings: string[];
}

interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/;

function parseFrontmatter(raw: string): ParsedFrontmatter | undefined {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return undefined;
  const yamlText = match[1] ?? "";
  const body = match[2] ?? "";
  let data: unknown;
  try {
    data = parseYaml(yamlText);
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== "object" || Array.isArray(data)) return undefined;
  return { data: data as Record<string, unknown>, body };
}

/**
 * Split a comma-separated tool list on TOP-LEVEL commas only.
 *
 * Real Claude Code agent files parameterize tools, and the parameters are
 * themselves comma-separated lists:
 *
 *   tools: Read, Grep, Agent(claude-security:scan-inventory, claude-security:scan-researcher)
 *
 * A naive `split(",")` shreds that into `Agent(claude-security:scan-inventory`
 * and `claude-security:scan-researcher)` — two tokens, neither of which is a
 * tool name, so the grant silently loses `Agent` and gains two phantoms. Depth
 * tracking over `(`, `[`, and `{` keeps a parameterized tool one token.
 *
 * Quoted spans are skipped wholesale, so a comma or bracket inside
 * `Bash(git commit -m "a, b")` is inert. Unbalanced brackets are not an error
 * worth failing an agent file over: the remainder simply stays in the current
 * token, which degrades to "one long token" rather than to a wrong grant.
 */
export function splitToolList(value: string): string[] {
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: '"' | "'" | undefined;

  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i] as string;

    if (quote !== undefined) {
      current += ch;
      // Backslash escapes only inside double quotes, matching shell/JSON habit.
      if (ch === "\\" && quote === '"' && i + 1 < value.length) {
        current += value[i + 1] as string;
        i += 1;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth -= 1;
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  parts.push(current);

  return parts.map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Accepts a YAML array of strings or a comma-separated string; returns undefined otherwise. */
function toStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const strs = value.filter((v): v is string => typeof v === "string");
    return strs.length > 0 ? strs : undefined;
  }
  if (typeof value === "string") {
    const parts = splitToolList(value);
    return parts.length > 0 ? parts : undefined;
  }
  return undefined;
}

/** Glob a directory for `*.md`; returns [] (never throws) when the directory is absent. */
async function globAgentFiles(dir: string): Promise<string[]> {
  try {
    const found = await fg("*.md", {
      cwd: dir,
      absolute: true,
      onlyFiles: true,
      suppressErrors: true,
    });
    return found.map((p) => path.normalize(p)).sort();
  } catch {
    return [];
  }
}

async function loadAgentFromFile(
  filePath: string,
  source: AgentDefinition["source"],
  warnings: string[],
): Promise<AgentDefinition | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    warnings.push(`agents: failed to read ${filePath}: ${(err as Error).message}`);
    return undefined;
  }

  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    warnings.push(`agents: missing or unparseable frontmatter in ${filePath}`);
    return undefined;
  }

  const { data, body } = parsed;
  const rawName = data["name"];
  const description = data["description"];

  if (typeof rawName !== "string" || rawName.trim() === "") {
    warnings.push(`agents: missing or invalid "name" in frontmatter of ${filePath}`);
    return undefined;
  }
  if (typeof description !== "string" || description.trim() === "") {
    warnings.push(`agents: missing or invalid "description" in frontmatter of ${filePath}`);
    return undefined;
  }

  const rawModel = data["model"];
  const model: ModelSelector | undefined = typeof rawModel === "string" && rawModel.trim() !== "" ? rawModel.trim() : undefined;
  const tools = toStringArray(data["tools"]);
  const systemPrompt = body.replace(/^\r?\n/, "");

  const def: AgentDefinition = {
    name: rawName.trim(),
    description: description.trim(),
    model,
    tools,
    systemPrompt,
    source,
    path: filePath,
  };
  return def;
}

/**
 * Discover every agent definition visible from `cwd` with `homeDir` as the
 * user's home. Never throws; unreadable/malformed agent files are dropped
 * with a warning, and absent directories are treated as empty.
 */
export async function discoverAgents(cwd: string, homeDir: string): Promise<AgentDiscoveryResult> {
  const warnings: string[] = [];
  const byName = new Map<string, AgentDefinition>();

  // Precedence low -> high: braid, user, project.

  const braidDir = path.join(homeDir, ".braid", "agents");
  for (const f of await globAgentFiles(braidDir)) {
    const def = await loadAgentFromFile(f, "braid", warnings);
    if (def) byName.set(def.name, def);
  }

  const userDir = path.join(homeDir, ".claude", "agents");
  for (const f of await globAgentFiles(userDir)) {
    const def = await loadAgentFromFile(f, "user", warnings);
    if (def) byName.set(def.name, def);
  }

  const projectDir = path.join(path.resolve(cwd), ".claude", "agents");
  for (const f of await globAgentFiles(projectDir)) {
    const def = await loadAgentFromFile(f, "project", warnings);
    if (def) byName.set(def.name, def);
  }

  const agents = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  warnings.sort();
  return { agents, warnings };
}
