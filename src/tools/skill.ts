/**
 * Skill tool — progressive disclosure for skills (SPEC.md §6.6).
 *
 * The assembled system context (context/assemble.ts, part 3 "SKILLS INDEX")
 * lists every discovered skill's invocation name and one-line description
 * only — never the full body. This tool is the other half of that contract:
 * given a name exactly as it appears in the index (plugin skills use the
 * "plugin:name" form), it returns the skill's complete SKILL.md body via
 * `loadSkillBody`. Without this tool the skills index is inert — a model can
 * see a skill exists but can never actually load its instructions.
 *
 * Two construction paths, per the differing needs of callers:
 *
 * - `createSkillTool(skills)` — a factory over an already-discovered skill
 *   list, for callers that ran `discoverSkills` once up front and want every
 *   call to resolve against that fixed snapshot (no re-scanning the disk per
 *   call).
 * - `skillTool` — a ready-to-use default instance for callers with no list
 *   in hand (e.g. the static `builtinTools` array in tools/index.ts, which is
 *   assembled before any session's cwd is known). It discovers lazily: the
 *   first call for a given `ctx.cwd` triggers `discoverSkills`, and the
 *   result is cached for that cwd so repeat calls in the same session don't
 *   re-scan.
 */
import { homedir } from "node:os";
import type { SkillMeta, ToolContext, ToolDefinition, ToolHandler, ToolResult } from "../types.js";
import { discoverSkills, loadSkillBody } from "../context/skills.js";

// ─────────────────────────────────────────────────────────────────────────────
// Input parsing
// ─────────────────────────────────────────────────────────────────────────────

interface SkillInput {
  name: string;
}

function parseInput(input: unknown): SkillInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const name = obj["name"];
  if (typeof name !== "string" || name.trim() === "") {
    return { error: "name must be a non-empty string." };
  }

  return { name: name.trim() };
}

// ─────────────────────────────────────────────────────────────────────────────
// Definition
// ─────────────────────────────────────────────────────────────────────────────

const definition: ToolDefinition = {
  name: "Skill",
  description:
    "Load the full instructions for a skill before doing the kind of work it covers. Your system " +
    "context includes a skills index listing every discoverable skill's invocation name and a " +
    "one-line description only (progressive disclosure) — call this tool with that exact name to " +
    "load the skill's complete SKILL.md body (setup, examples, edge cases, resource references). " +
    'Plugin skills use the "plugin:name" form shown in the index (e.g. ' +
    '"productivity:memory-management"); pass the name exactly as it appears there. Skill names not ' +
    "listed in the index do not exist — do not guess one.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description:
          'The skill\'s invocation name exactly as it appears in the skills index (plugin skills are "plugin:name").',
      },
    },
    required: ["name"],
  },
  readOnly: true,
};

// ─────────────────────────────────────────────────────────────────────────────
// Fuzzy "did you mean" suggestions for an unknown skill name
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return up to `limit` candidates most similar to `target`, best match
 * first. Deliberately self-contained (rather than importing
 * models/resolver.ts's equivalent) so tools/ stays free of cross-subsystem
 * imports beyond the context/skills.ts dependency this tool exists to wrap.
 */
function findClosestNames(target: string, candidates: readonly string[], limit = 3): string[] {
  const targetLower = target.toLowerCase();
  return candidates
    .map((candidate) => ({ candidate, score: similarityScore(targetLower, candidate.toLowerCase()) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

function similarityScore(a: string, b: string): number {
  if (a === b) return 1000;
  const substringBonus = b.includes(a) || a.includes(b) ? 100 : 0;
  const distance = levenshtein(a, b);
  const maxLen = Math.max(a.length, b.length, 1);
  const closeness = 1 - distance / maxLen;
  return substringBonus + closeness * 50;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = [];
  for (let i = 0; i <= m; i++) dp.push(new Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[m]![n]!;
}

// ─────────────────────────────────────────────────────────────────────────────
// Resolution + load
// ─────────────────────────────────────────────────────────────────────────────

async function resolveAndLoad(name: string, skills: SkillMeta[]): Promise<ToolResult> {
  const found = skills.find((s) => s.name === name);

  if (!found) {
    if (skills.length === 0) {
      return {
        output: `Unknown skill "${name}". No skills are discoverable in this session.`,
        isError: true,
      };
    }
    const suggestions = findClosestNames(
      name,
      skills.map((s) => s.name),
    );
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    return {
      output: `Unknown skill "${name}".${hint}`,
      isError: true,
    };
  }

  let body: string;
  try {
    body = await loadSkillBody(found);
  } catch (err) {
    return {
      output: `Failed to load skill "${name}" from ${found.path}: ${(err as Error).message}`,
      isError: true,
    };
  }

  return {
    output: body,
    isError: false,
    meta: { name: found.name, path: found.path, source: found.source, pluginName: found.pluginName },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Construction
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Build a Skill tool over an already-discovered skill list. Every call
 * resolves against this fixed snapshot — no disk access per call.
 */
export function createSkillTool(skills: SkillMeta[]): ToolHandler {
  return {
    definition,
    async run(input: unknown, _ctx: ToolContext): Promise<ToolResult> {
      const parsed = parseInput(input);
      if ("error" in parsed) {
        return { output: parsed.error, isError: true };
      }
      return resolveAndLoad(parsed.name, skills);
    },
  };
}

/**
 * Build a Skill tool that discovers skills lazily from `ctx.cwd` on first
 * use, caching the result per cwd so a long-lived process (the REPL, a
 * multi-turn headless run) doesn't re-scan the disk on every call.
 */
function createLazySkillTool(): ToolHandler {
  const cache = new Map<string, Promise<SkillMeta[]>>();

  function skillsFor(cwd: string): Promise<SkillMeta[]> {
    let cached = cache.get(cwd);
    if (!cached) {
      cached = discoverSkills(cwd, homedir()).then((result) => result.skills);
      cache.set(cwd, cached);
    }
    return cached;
  }

  return {
    definition,
    async run(input: unknown, ctx: ToolContext): Promise<ToolResult> {
      const parsed = parseInput(input);
      if ("error" in parsed) {
        return { output: parsed.error, isError: true };
      }
      const skills = await skillsFor(ctx.cwd);
      return resolveAndLoad(parsed.name, skills);
    },
  };
}

/** Default instance for callers with no pre-discovered skill list in hand. */
export const skillTool: ToolHandler = createLazySkillTool();
