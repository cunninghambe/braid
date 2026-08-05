/**
 * Permission engine (SPEC.md §6.5).
 *
 * Reuses Claude Code's own config format — `permissions.allow` / `deny` / `ask`
 * arrays in `.claude/settings.json` (+ `settings.local.json`, + user-level) —
 * so the user maintains exactly one permission config for both harnesses.
 *
 * Rule syntax:
 *   - Bare tool name, e.g. "Read", "mcp__opencode__opencode_run": matches any
 *     call to that tool regardless of input.
 *   - Tool + argument pattern, e.g. "Bash(git *)", "Read(src/**)": the
 *     parenthesized part is a glob matched against a tool-specific subject
 *     string (see `subjectFor`). `*` matches within one path/word segment
 *     (never crosses `/`); `**` matches across segments.
 *
 * Precedence at evaluation time is always deny > ask > allow > default("ask"),
 * regardless of which source file a rule came from. Merging across the three
 * source files is "later wins": when the *same rule string* is re-declared in
 * a higher-precedence file under a different bucket, the later file's bucket
 * wins for that rule. Distinct rules from different files simply accumulate
 * and are then arbitrated by the deny > ask > allow precedence above.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";

import type { PermissionDecision, PermissionEvaluator, PermissionVerdict } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Rule sets
// ─────────────────────────────────────────────────────────────────────────────

/** The shape of `permissions` inside a Claude Code settings.json file. */
export interface PermissionRuleSet {
  allow: string[];
  deny: string[];
  ask: string[];
}

function emptyRuleSet(): PermissionRuleSet {
  return { allow: [], deny: [], ask: [] };
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule parsing
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedRule {
  /** Original rule text, surfaced in `PermissionDecision.rule` for logging. */
  raw: string;
  toolName: string;
  /** Undefined when the rule is bare (no parens) — matches any input. */
  patternRegex: RegExp | undefined;
}

/** Splits "Tool(pattern)" into ("Tool", "pattern"); "Tool" alone yields no pattern. */
const RULE_SHAPE = /^([^()]+?)(?:\((.*)\))?$/;

function parseRule(raw: string): ParsedRule {
  const trimmed = raw.trim();
  const match = RULE_SHAPE.exec(trimmed);
  if (!match) {
    return { raw, toolName: trimmed, patternRegex: undefined };
  }
  const toolName = (match[1] ?? trimmed).trim();
  const pattern = match[2];
  return {
    raw,
    toolName,
    patternRegex: pattern !== undefined ? globToRegExp(pattern) : undefined,
  };
}

/** Regex-special characters that must be escaped when translating a glob literally. */
const REGEX_SPECIAL_CHARS = new Set([".", "+", "^", "$", "{", "}", "(", ")", "|", "[", "]", "\\"]);

/**
 * Translates a glob-style pattern into a RegExp: `*` matches within a segment
 * (any run of characters not containing `/`), `**` matches across segments
 * (any run of characters, including `/`). Everything else is matched literally.
 */
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === undefined) continue;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
      continue;
    }
    out += REGEX_SPECIAL_CHARS.has(c) ? `\\${c}` : c;
  }
  return new RegExp(`^${out}$`);
}

/**
 * Extracts the string a rule's glob pattern is matched against, per SPEC §6.5:
 * Bash/Shell rules match the `command` field; file tools match `file_path` or
 * `path`; everything else matches the whole stringified input.
 */
function subjectFor(toolName: string, input: unknown): string {
  const obj =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : undefined;

  if ((toolName === "Bash" || toolName === "Shell") && obj && typeof obj["command"] === "string") {
    return obj["command"];
  }
  if (obj) {
    if (typeof obj["file_path"] === "string") return obj["file_path"];
    if (typeof obj["path"] === "string") return obj["path"];
  }
  try {
    return JSON.stringify(input) ?? String(input);
  } catch {
    return String(input);
  }
}

function ruleMatches(rule: ParsedRule, toolName: string, input: unknown): boolean {
  if (rule.toolName !== toolName) return false;
  if (!rule.patternRegex) return true;
  return rule.patternRegex.test(subjectFor(toolName, input));
}

// ─────────────────────────────────────────────────────────────────────────────
// Evaluator
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedRuleSet {
  allow: ParsedRule[];
  deny: ParsedRule[];
  ask: ParsedRule[];
}

function parseRuleSet(rules: PermissionRuleSet): ParsedRuleSet {
  return {
    allow: rules.allow.map(parseRule),
    deny: rules.deny.map(parseRule),
    ask: rules.ask.map(parseRule),
  };
}

class Evaluator implements PermissionEvaluator {
  constructor(
    private readonly rules: ParsedRuleSet,
    /** When set, any tool name absent from this set is denied outright — the
     *  narrowing applied by `intersect`. Undefined means "no narrowing yet." */
    private readonly grantedTools: ReadonlySet<string> | undefined,
  ) {}

  check(toolName: string, input: unknown): PermissionDecision {
    if (this.grantedTools && !this.grantedTools.has(toolName)) {
      return {
        verdict: "deny",
        reason: `tool "${toolName}" is not in this session's granted tool set`,
      };
    }

    for (const rule of this.rules.deny) {
      if (ruleMatches(rule, toolName, input)) return { verdict: "deny", rule: rule.raw };
    }
    for (const rule of this.rules.ask) {
      if (ruleMatches(rule, toolName, input)) return { verdict: "ask", rule: rule.raw };
    }
    for (const rule of this.rules.allow) {
      if (ruleMatches(rule, toolName, input)) return { verdict: "allow", rule: rule.raw };
    }
    return { verdict: "ask" };
  }

  intersect(allowedTools: string[] | undefined): PermissionEvaluator {
    if (allowedTools === undefined) {
      // No narrowing requested: the child inherits exactly what the parent granted.
      return new Evaluator(this.rules, this.grantedTools);
    }
    const requested = new Set(allowedTools);
    const narrowed = this.grantedTools
      ? new Set([...this.grantedTools].filter((t) => requested.has(t)))
      : requested;
    return new Evaluator(this.rules, narrowed);
  }
}

/** Pure constructor for testing: build an evaluator directly from a rule set. */
export function createEvaluator(rules: PermissionRuleSet): PermissionEvaluator {
  return new Evaluator(parseRuleSet(rules), undefined);
}

// ─────────────────────────────────────────────────────────────────────────────
// Merge across settings files — later source wins per rule string
// ─────────────────────────────────────────────────────────────────────────────

function mergeRuleSets(sources: PermissionRuleSet[]): PermissionRuleSet {
  const categoryOf = new Map<string, PermissionVerdict>();
  for (const src of sources) {
    // Processed weakest-to-strongest so that if one source's own file lists
    // the same rule text more than once, the safer bucket wins for it.
    for (const cat of ["allow", "ask", "deny"] as const) {
      for (const rule of src[cat]) categoryOf.set(rule, cat);
    }
  }
  const merged = emptyRuleSet();
  for (const [rule, cat] of categoryOf) merged[cat].push(rule);
  return merged;
}

// ─────────────────────────────────────────────────────────────────────────────
// Loading from disk
// ─────────────────────────────────────────────────────────────────────────────

/** `~/.claude/settings.json` */
export function userSettingsPath(homeDir: string): string {
  return join(homeDir, ".claude", "settings.json");
}

/** `<project>/.claude/settings.json` */
export function projectSettingsPath(cwd: string): string {
  return join(cwd, ".claude", "settings.json");
}

/** `<project>/.claude/settings.local.json` */
export function projectLocalSettingsPath(cwd: string): string {
  return join(cwd, ".claude", "settings.local.json");
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function coerceStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : [];
}

/**
 * Reads and parses one settings.json(c) file's `permissions` block. A missing
 * file is normal and yields an empty rule set silently; an unreadable or
 * unparsable file also yields an empty rule set, but is warned about — a
 * malformed settings file should never crash tool execution.
 */
async function readRuleSet(filePath: string): Promise<PermissionRuleSet> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return emptyRuleSet();
    console.warn(`[braid] permissions: could not read ${filePath}: ${errorMessage(err)}`);
    return emptyRuleSet();
  }

  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
    allowEmptyContent: true,
  });

  if (errors.length > 0) {
    console.warn(`[braid] permissions: ${filePath} failed to parse; ignoring this layer`);
    return emptyRuleSet();
  }
  if (typeof parsed !== "object" || parsed === null) return emptyRuleSet();

  const permissions = (parsed as Record<string, unknown>)["permissions"];
  if (typeof permissions !== "object" || permissions === null) return emptyRuleSet();
  const p = permissions as Record<string, unknown>;

  return {
    allow: coerceStringArray(p["allow"]),
    deny: coerceStringArray(p["deny"]),
    ask: coerceStringArray(p["ask"]),
  };
}

/**
 * Loads and merges permission rules from the three Claude Code settings
 * locations (later wins): `~/.claude/settings.json`,
 * `<project>/.claude/settings.json`, `<project>/.claude/settings.local.json`.
 */
export async function loadPermissions(cwd: string, homeDir: string): Promise<PermissionEvaluator> {
  const sources = await Promise.all([
    readRuleSet(userSettingsPath(homeDir)),
    readRuleSet(projectSettingsPath(cwd)),
    readRuleSet(projectLocalSettingsPath(cwd)),
  ]);
  return createEvaluator(mergeRuleSets(sources));
}
