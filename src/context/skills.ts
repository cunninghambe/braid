/**
 * Skills discovery and loading (SPEC.md §6.6).
 *
 * Scans the same search path Claude Code uses, so a single skills directory
 * serves both engines identically:
 *
 *   ~/.claude/skills/<name>/SKILL.md                                    -> "user"
 *   ~/.claude/plugins/marketplaces/**\/plugins/<plugin>/skills/<name>/SKILL.md
 *   ~/.claude/plugins/marketplaces/**\/external_plugins/<plugin>/skills/<name>/SKILL.md
 *                                                                        -> "plugin", name "<plugin>:<name>"
 *   <project>/.claude/skills/<name>/SKILL.md                            -> "project"
 *   ~/.braid/skills/<name>/SKILL.md                                     -> "braid"
 *
 * Precedence on name collision: project > user > plugin > braid. A skill whose
 * frontmatter is missing or fails to parse is skipped with a warning — never
 * thrown — so one bad SKILL.md can't take down context assembly.
 */

import fg from "fast-glob";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";

import type { SkillMeta } from "../types.js";

export interface SkillDiscoveryResult {
  skills: SkillMeta[];
  warnings: string[];
}

interface ParsedFrontmatter {
  data: Record<string, unknown>;
  body: string;
}

// Frontmatter is a leading `---` line, YAML, then a closing `---` line. Anything
// after (including a missing trailing newline at EOF) is the body.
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

/** Accepts a YAML array of strings or a comma-separated string; returns undefined otherwise. */
function toStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const strs = value.filter((v): v is string => typeof v === "string");
    return strs.length > 0 ? strs : undefined;
  }
  if (typeof value === "string") {
    const parts = value
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    return parts.length > 0 ? parts : undefined;
  }
  return undefined;
}

/** Glob a directory for "<name>/SKILL.md"; returns [] (never throws) when the directory is absent. */
async function globSkillFiles(dir: string): Promise<string[]> {
  try {
    const found = await fg("*/SKILL.md", {
      cwd: dir,
      absolute: true,
      onlyFiles: true,
      suppressErrors: true,
    });
    // fast-glob always returns forward-slash paths; normalize to the native
    // separator so downstream path.relative/path.sep logic behaves on Windows.
    return found.map((p) => path.normalize(p)).sort();
  } catch {
    return [];
  }
}

async function loadSkillFromFile(
  filePath: string,
  source: SkillMeta["source"],
  pluginName: string | undefined,
  warnings: string[],
): Promise<SkillMeta | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    warnings.push(`skills: failed to read ${filePath}: ${(err as Error).message}`);
    return undefined;
  }

  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    warnings.push(`skills: missing or unparseable frontmatter in ${filePath}`);
    return undefined;
  }

  const { data } = parsed;
  const rawName = data["name"];
  const description = data["description"];

  if (typeof rawName !== "string" || rawName.trim() === "") {
    warnings.push(`skills: missing or invalid "name" in frontmatter of ${filePath}`);
    return undefined;
  }
  if (typeof description !== "string" || description.trim() === "") {
    warnings.push(`skills: missing or invalid "description" in frontmatter of ${filePath}`);
    return undefined;
  }

  const name = pluginName !== undefined ? `${pluginName}:${rawName.trim()}` : rawName.trim();
  const allowedTools = toStringArray(data["allowed-tools"]);

  const meta: SkillMeta = {
    name,
    description: description.trim(),
    path: filePath,
    source,
    pluginName,
    allowedTools,
  };
  return meta;
}

/** Extracts `<plugin>` from a matched `.../plugins/<plugin>/skills/<name>/SKILL.md` path. */
function pluginNameFromPath(marketplacesDir: string, filePath: string): string | undefined {
  const rel = path.relative(marketplacesDir, filePath);
  const parts = rel.split(path.sep);
  const skillsIdx = parts.indexOf("skills");
  if (skillsIdx <= 0) return undefined;
  return parts[skillsIdx - 1];
}

async function globPluginSkillFiles(marketplacesDir: string, kind: "plugins" | "external_plugins"): Promise<string[]> {
  try {
    const found = await fg(`**/${kind}/*/skills/*/SKILL.md`, {
      cwd: marketplacesDir,
      absolute: true,
      onlyFiles: true,
      suppressErrors: true,
    });
    return found.map((p) => path.normalize(p)).sort();
  } catch {
    return [];
  }
}

/**
 * Discover every skill visible from `cwd` with `homeDir` as the user's home.
 * Never throws; unreadable/malformed skills are dropped with a warning.
 */
export async function discoverSkills(cwd: string, homeDir: string): Promise<SkillDiscoveryResult> {
  const warnings: string[] = [];
  const byName = new Map<string, SkillMeta>();

  // Precedence low -> high: braid, plugin, user, project. Later writes to the
  // map win, so we walk sources in ascending precedence order.

  // braid
  const braidDir = path.join(homeDir, ".braid", "skills");
  for (const f of await globSkillFiles(braidDir)) {
    const meta = await loadSkillFromFile(f, "braid", undefined, warnings);
    if (meta) byName.set(meta.name, meta);
  }

  // plugin (plugins/ and external_plugins/ under every marketplace)
  const marketplacesDir = path.join(homeDir, ".claude", "plugins", "marketplaces");
  const pluginFiles = [
    ...(await globPluginSkillFiles(marketplacesDir, "plugins")),
    ...(await globPluginSkillFiles(marketplacesDir, "external_plugins")),
  ].sort();
  for (const f of pluginFiles) {
    const pluginName = pluginNameFromPath(marketplacesDir, f);
    if (pluginName === undefined) {
      warnings.push(`skills: could not determine plugin name for ${f}`);
      continue;
    }
    const meta = await loadSkillFromFile(f, "plugin", pluginName, warnings);
    if (meta) byName.set(meta.name, meta);
  }

  // user
  const userDir = path.join(homeDir, ".claude", "skills");
  for (const f of await globSkillFiles(userDir)) {
    const meta = await loadSkillFromFile(f, "user", undefined, warnings);
    if (meta) byName.set(meta.name, meta);
  }

  // project
  const projectDir = path.join(path.resolve(cwd), ".claude", "skills");
  for (const f of await globSkillFiles(projectDir)) {
    const meta = await loadSkillFromFile(f, "project", undefined, warnings);
    if (meta) byName.set(meta.name, meta);
  }

  const skills = Array.from(byName.values()).sort((a, b) => a.name.localeCompare(b.name));
  warnings.sort();
  return { skills, warnings };
}

/** Returns the SKILL.md body (everything below the closing frontmatter `---`). */
export async function loadSkillBody(skill: SkillMeta): Promise<string> {
  const raw = await fs.readFile(skill.path, "utf8");
  const parsed = parseFrontmatter(raw);
  if (!parsed) {
    // Shouldn't happen for a skill that survived discovery, but degrade
    // gracefully rather than throwing on a body-load call.
    return raw;
  }
  return parsed.body.replace(/^\r?\n/, "");
}
