/**
 * Permission engine (SPEC.md §6.5).
 *
 * Reuses Claude Code's own config format — `permissions.allow` / `deny` / `ask`
 * arrays in `.claude/settings.json` (+ `settings.local.json`, + user-level) —
 * so the user maintains exactly one permission config for both harnesses. That
 * promise is only real if the rule syntax people actually write is the syntax
 * this file implements, so the supported shapes are enumerated here and each
 * one is pinned by a test built from a real settings file.
 *
 * ─── Rule syntax ────────────────────────────────────────────────────────────
 *
 *   Tool                     Bare name. Matches any call to that tool.
 *                            e.g. `WebSearch`, `mcp__opencode__opencode_run`.
 *
 *   Tool(prefix:*)           Command-prefix rule. Matches any invocation whose
 *                            subject BEGINS with `prefix` at a word boundary.
 *                            `Bash(gh repo:*)` matches `gh repo list` and
 *                            `gh repo view x`, but not `gh auth login`, not
 *                            `gh repository`, and not `echo gh repo`.
 *
 *   Tool(glob)               Glob rule. `*` and `**` are wildcards; every other
 *                            character is literal. `\` escapes the next
 *                            character, so `\(`, `\)`, `\*` and `\\` are the
 *                            way to write those literally (this is why real
 *                            settings files contain `ollama.exe` spelled with
 *                            doubled backslashes).
 *
 *   WebFetch(domain:host)    Host rule. Matches a fetch whose URL host is
 *                            exactly `host`, case-insensitively.
 *
 * ─── Why the glob depends on the tool ───────────────────────────────────────
 *
 * A single `*` means "within one path segment" only when the subject IS a path.
 * A command line is not a path and `/` is not a separator in it: under path
 * semantics `Bash(git *)` silently stops matching at `git add src/cli/run.ts`,
 * and — far worse — the deny rule `Bash(rm *)` stops matching `rm -rf /tmp/x`.
 * So `subjectFor` classifies the subject (command / path / url / opaque) and
 * the glob is compiled against that classification:
 *
 *   path      `*` -> [^/]*        `**` -> .*
 *   otherwise `*` -> .*           `**` -> .*
 *
 * ─── Why matching depends on the bucket ─────────────────────────────────────
 *
 * A shell command line can carry several commands (`gh repo list && rm -rf /`).
 * A rule that matches "the command line" would let the first clause vouch for
 * the second. Command subjects are therefore split into their constituent
 * commands and evaluated per clause, in the direction that is safe for the
 * bucket the rule lives in:
 *
 *   allow ("permit" mode)    EVERY clause must match, and the line must not
 *                            contain command substitution — otherwise the rule
 *                            does not match and the call falls through to ask.
 *   deny / ask ("restrict")  ANY clause matching is enough.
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

/** Options that affect how patterns are interpreted. */
export interface EvaluatorOptions {
  /** Absolute home directory, so `Read(~/notes/**)` can resolve `~`. */
  homeDir?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Subjects — what a rule's pattern is actually matched against
// ─────────────────────────────────────────────────────────────────────────────

/**
 * How the subject string should be interpreted. This is what decides glob
 * semantics and whether clause-splitting applies; see the header.
 */
export type SubjectKind = "command" | "path" | "url" | "opaque";

interface Subject {
  kind: SubjectKind;
  value: string;
}

/**
 * Tools whose `command` input is a shell command line. `Bash` is braid's own
 * shell tool (named for rule parity, see tools/shell.ts); the others exist so
 * that rules a user already wrote for Claude Code — which has shipped
 * `PowerShell(...)` and `Shell(...)` rules — keep their intended meaning.
 */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "Shell", "PowerShell", "Pwsh"]);

/** Input fields that name a filesystem path, in priority order. */
const PATH_FIELDS = ["file_path", "path", "notebook_path"] as const;

/**
 * Extracts the string a rule's pattern is matched against, and how to read it:
 * shell tools match the `command` field, WebFetch matches its `url`, file tools
 * match `file_path`/`path`/`notebook_path`, and everything else falls back to
 * the whole stringified input.
 */
function subjectFor(toolName: string, input: unknown): Subject {
  const obj =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : undefined;

  if (COMMAND_TOOLS.has(toolName) && obj) {
    const command = obj["command"];
    if (typeof command === "string") return { kind: "command", value: command };
  }
  if (toolName === "WebFetch" && obj) {
    const url = obj["url"];
    if (typeof url === "string") return { kind: "url", value: url };
  }
  if (obj) {
    for (const field of PATH_FIELDS) {
      const value = obj[field];
      if (typeof value === "string") return { kind: "path", value: normalizePath(value) };
    }
  }

  let text: string;
  try {
    text = JSON.stringify(input) ?? String(input);
  } catch {
    text = String(input);
  }
  return { kind: "opaque", value: text };
}

// ─────────────────────────────────────────────────────────────────────────────
// Path normalization
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Collapses `.` and `..` segments textually.
 *
 * The tool runtime resolves the path before touching disk (`confinePath` calls
 * `path.resolve`), so a rule matched against the *unresolved* spelling is
 * matching a different string than the one that gets opened:
 * `Read(/c/users/me/.ssh/**)` in `deny` missed `C:/Users/me/x/../.ssh/id_rsa`
 * while the tool cheerfully read `C:/Users/me/.ssh/id_rsa`. The check subject
 * and the filesystem target must be the same path.
 *
 * A leading `..` that would climb above the root is dropped rather than kept,
 * matching `path.resolve`.
 */
function collapseDotSegments(input: string): string {
  const leadingSlash = input.startsWith("/");
  const out: string[] = [];
  for (const raw of input.split("/")) {
    if (raw === "." || raw === "") continue;
    if (raw === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!leadingSlash) out.push("..");
      continue;
    }
    out.push(trimComponent(raw));
  }
  return (leadingSlash ? "/" : "") + out.join("/");
}

/**
 * Drops trailing dots and spaces from a path component.
 *
 * Win32 strips them when opening a file, so `secret.txt.` and `secret.txt `
 * name the same file as `secret.txt` — but a matcher that keeps them sees
 * three different strings, and a `deny` written against the real name misses
 * two of them. Not currently exploitable (Node's `fs` refuses to open the
 * decorated spellings, so a missed deny meets an `ENOENT` rather than a read),
 * but the matcher and `confinePath` must canonicalize the same way or the
 * check subject and the filesystem target drift apart — which is exactly the
 * class of bug the `..` handling above exists to prevent.
 *
 * Applied to rule patterns as well as subjects, so the two stay symmetric.
 * A component that is nothing *but* dots/spaces is left alone rather than
 * emptied — it cannot name a real file, and erasing it would silently splice
 * two unrelated path segments together.
 */
function trimComponent(segment: string): string {
  const trimmed = segment.replace(/[. ]+$/, "");
  return trimmed.length > 0 ? trimmed : segment;
}

/**
 * Strips Win32 extended-length and device prefixes (`\\?\`, `\\.\`).
 *
 * `\\?\C:\Users\me\.ssh\id_rsa` opens the same file as `C:\Users\me\.ssh\id_rsa`.
 * Left in place the prefix defeated a path deny — it landed on `ask` rather
 * than `allow`, so the failure was in the safe direction, but only by accident
 * of the allow rule also missing.
 */
function stripDevicePrefix(input: string): string {
  // Only the drive-letter form is unwrapped, and the result keeps its bare
  // `C:/…` shape so the drive-folding below still recognises it — prefixing a
  // slash here yields `/c:/…`, which matches neither the drive nor the msys
  // pattern and silently lands outside every rule.
  //
  // The UNC form (`\\?\UNC\server\share`) is deliberately left alone: it names
  // a host, not a drive, so there is no correct fold, and an unrecognised path
  // falls through to `ask` — a deny in every non-interactive context.
  const m = /^\/\/[?.]\/(?=[A-Za-z]:)/.exec(input);
  return m ? input.slice(m[0].length) : input;
}

/**
 * Puts a path into one canonical spelling so a rule and a call can be compared
 * at all. Backslashes become `/`; runs of separators collapse (which is what
 * turns Claude Code's absolute-path marker in `Read(//c//**)` into `/c/**`);
 * `.`/`..` segments collapse; and a leading drive is folded to the lowercase
 * `/c` form so the Windows spelling `C:/Users/x` and the msys spelling
 * `/c/Users/x` are the same path.
 *
 * **On Windows the whole path is case-folded**, because NTFS is
 * case-insensitive: `C:/Users/Me/.SSH/id_rsa` and `C:/Users/me/.ssh/id_rsa`
 * are the *same file*, so a rule that distinguishes them is not expressing a
 * permission, it is expressing a typo. Not folding made `deny` under-match —
 * the fail-open direction — while `allow` still matched via a broad rule,
 * turning a protected path into a full `allow`. Elsewhere the filesystem is
 * case-sensitive and two spellings really are two files, so folding there
 * would over-match on the `allow` side; hence the platform check.
 */
function normalizePath(input: string): string {
  const slashed = collapseDotSegments(
    stripDevicePrefix(input.replace(/\\/g, "/")).replace(/\/{2,}/g, "/"),
  );
  const cased = PATHS_ARE_CASE_INSENSITIVE ? slashed.toLowerCase() : slashed;
  const drive = /^([A-Za-z]):(?=\/|$)/.exec(cased);
  if (drive) return `/${(drive[1] as string).toLowerCase()}${cased.slice(2)}`;
  const msys = /^\/([A-Za-z])(?=\/|$)/.exec(cased);
  if (msys) return `/${(msys[1] as string).toLowerCase()}${cased.slice(2)}`;
  return cased;
}

/** Windows and macOS default to case-insensitive filesystems; Linux does not. */
const PATHS_ARE_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/**
 * Strips PowerShell's call operator from the head of a command clause.
 *
 * `&` is not a program — it is syntax the shell removes, so `& rm -rf x` runs
 * exactly `rm -rf x`. Treating the operator as part of the command meant a
 * clause no longer *started* with `rm`, and `deny: Bash(rm *)` sailed past it.
 * That is a zero-cost prefix anything can prepend to defeat any command deny
 * rule, on the shell braid actually spawns on Windows.
 *
 * Applied to rule patterns as well as to clauses, so a rule deliberately
 * written `Bash(& "C:\Tools\app.exe":*)` still matches its own invocation.
 */
function stripCallOperator(clause: string): string {
  let out = clause.trimStart();
  while (out.startsWith("&")) out = out.slice(1).trimStart();
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pattern compilation
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Sentinels standing in for wildcards while a pattern is normalized as text.
 * They are control characters that cannot occur in a hand-written rule, so
 * after tokenizing, "is this `*` a wildcard or a literal the user escaped?" is
 * answerable by looking at a single character.
 */
const GLOBSTAR = "\u0000";
const STAR = "\u0001";

/** Regex metacharacters that must be escaped when emitting a literal run. */
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

function escapeLiteral(text: string): string {
  return text.replace(REGEX_SPECIAL, "\\$&");
}

/**
 * True when a pattern contains a Windows-style path, in which case every `\`
 * is a path separator rather than an escape.
 *
 * Without this test, treating `\` as an escape silently guts Windows-spelled
 * rules: `Bash(C:\Windows\System32\*)` tokenizes to `C:WindowsSystem32*` and
 * matches nothing. That failure is *silent* and, on a deny rule, fails OPEN —
 * so the ambiguity between "escape" and "separator" is resolved in favor of
 * the interpretation that cannot silently disarm a deny.
 */
const WINDOWS_PATHY = /[A-Za-z]:\\|\\\\/;

/** Applies `\` escapes and replaces wildcards with sentinels. */
function tokenize(pattern: string): string {
  const escapesActive = !WINDOWS_PATHY.test(pattern);
  // In a Windows path both spellings mean the same separator: authors write
  // `C:\Windows\*` by hand and `C:\\Windows\\*` when escaping for JSON. Once
  // escapes are off, collapse runs so the two compile identically.
  if (!escapesActive) pattern = pattern.replace(/\\{2,}/g, "\\");
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === undefined) continue;
    if (c === "\\" && escapesActive) {
      const next = pattern[i + 1];
      if (next !== undefined) {
        out += next;
        i += 1;
        continue;
      }
      out += "\\"; // trailing lone backslash: literal
      continue;
    }
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        out += GLOBSTAR;
        i += 1;
        continue;
      }
      out += STAR;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * Applies `\` escapes only — used for the literal prefix of a `prefix:*` rule.
 *
 * Skips escape processing for Windows-style paths for the same reason
 * `tokenize` does: in `Bash(& "C:\Tools\app.exe":*)` every `\` is a separator,
 * and consuming them as escapes leaves the unmatchable `C:Toolsapp.exe`.
 */
function unescapeLiteral(pattern: string): string {
  if (WINDOWS_PATHY.test(pattern)) return pattern.replace(/\\{2,}/g, "\\");
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === undefined) continue;
    if (c === "\\" && i + 1 < pattern.length) {
      out += pattern[i + 1] as string;
      i += 1;
      continue;
    }
    out += c;
  }
  return out;
}

/**
 * Emits a literal run.
 *
 * For a command subject, a run of whitespace in the pattern becomes `\s+`.
 * A literal single space would otherwise let a tab defeat the rule:
 * `Bash(rm *)` compiled to `^rm\ .*$` denies `rm -rf x` but not `rm\t-rf x`,
 * which is a one-keystroke bypass of a deny rule.
 */
function emitLiteral(literal: string, kind: SubjectKind): string {
  if (kind !== "command") return escapeLiteral(literal);
  return literal
    .split(/[ \t]+/)
    .map(escapeLiteral)
    .join("\\s+");
}

function tokenizedToRegExp(tokenized: string, kind: SubjectKind): RegExp {
  // `*` is segment-local only for paths; in a command line, a URL or a JSON
  // blob there are no segments to stay inside of.
  const starSource = kind === "path" ? "[^/]*" : ".*";
  let out = "";
  let literal = "";
  for (const ch of tokenized) {
    if (ch === GLOBSTAR || ch === STAR) {
      out += emitLiteral(literal, kind);
      literal = "";
      out += ch === GLOBSTAR ? ".*" : starSource;
      continue;
    }
    literal += ch;
  }
  out += emitLiteral(literal, kind);
  return new RegExp(`^${out}$`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Shell command decomposition
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Splits a command line into the commands it will actually run.
 *
 * Separators are `&&`, `||`, `|`, `;`, newline, and a bare `&`, honoring
 * single and double quotes.
 *
 * A bare `&` is a separator EXCEPT in PowerShell call-operator position — the
 * first non-whitespace character of a clause, as in `& "C:\...\app.exe"` —
 * where it introduces the command rather than terminating one. Anywhere else
 * it backgrounds: `/bin/bash -c` is what the shell tool spawns off Windows
 * (tools/shell.ts), so `gh repo list & <anything>` runs BOTH commands. Treating
 * it as a non-separator let an allow rule vouch for a clause it had never
 * matched — precisely the failure clause-splitting exists to prevent.
 */
function splitCommand(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;

  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;

    if (quote !== undefined) {
      current += c;
      if (c === "\\" && quote === '"' && i + 1 < command.length) {
        current += command[i + 1] as string;
        i += 1;
        continue;
      }
      if (c === quote) quote = undefined;
      continue;
    }

    if (c === '"' || c === "'") {
      quote = c;
      current += c;
      continue;
    }
    if (c === "\\" && i + 1 < command.length) {
      current += c + (command[i + 1] as string);
      i += 1;
      continue;
    }
    if (c === "\n" || c === ";") {
      parts.push(current);
      current = "";
      continue;
    }
    if (c === "&" || c === "|") {
      if (command[i + 1] === c) {
        i += 1;
        parts.push(current);
        current = "";
        continue;
      }
      if (c === "&" && current.trim().length === 0) {
        // PowerShell call operator: `& "C:\path\app.exe"` — introduces the
        // command, does not terminate one.
        current += c;
        continue;
      }
      parts.push(current);
      current = "";
      continue;
    }
    current += c;
  }
  parts.push(current);

  // `stripCallOperator` runs per clause, not on the whole line, so `a & & b`
  // and `& rm …` are both reduced to the command that actually executes.
  return parts.map((p) => stripCallOperator(p.trim())).filter((p) => p.length > 0);
}

/**
 * True when the line contains command substitution — `$(...)`, a backtick, or
 * bash process substitution `<(...)` / `>(...)` — outside single quotes.
 *
 * The substituted text runs as its own command and is not visible to any rule,
 * so an allow rule must not vouch for a line containing one. Process
 * substitution is included because `/bin/bash -c` is what the shell tool
 * spawns off Windows: `gh repo view <(anything)` executes `anything`, and
 * omitting it let an allow rule cover a command it never saw.
 */
function hasCommandSubstitution(command: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") {
        i += 1;
        continue;
      }
      if (c === '"') {
        quote = undefined;
        continue;
      }
    } else {
      if (c === "'" || c === '"') {
        quote = c;
        continue;
      }
      if (c === "\\") {
        i += 1;
        continue;
      }
    }
    if (c === "`") return true;
    if (c === "$" && command[i + 1] === "(") return true;
    if ((c === "<" || c === ">") && command[i + 1] === "(") return true;
    // PowerShell array-subexpression `@(...)`. It executes its contents just
    // like `$(...)`, and braid spawns powershell.exe on Windows — so leaving it
    // out let `git log @(<anything>)` be vouched for by `Bash(git *)`.
    if (c === "@" && command[i + 1] === "(") return true;
  }
  return false;
}

/** Characters whose presence in a pattern means the author wrote the operators on purpose. */
const OPERATOR_CHARS = /[&|;\n]/;

// ─────────────────────────────────────────────────────────────────────────────
// Matchers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Which direction a rule is being asked to match in.
 *
 * `permit` is used for `allow` (the rule is being asked to vouch for the call,
 * so it must cover all of it); `restrict` is used for `deny` and `ask` (the
 * rule is being asked whether any part of the call is caught).
 */
type MatchMode = "permit" | "restrict";

type Predicate = (value: string) => boolean;

interface Matcher {
  test(value: string, mode: MatchMode): boolean;
}

function prefixPredicate(prefix: string, kind: SubjectKind): Predicate {
  // A prefix is a whole word (or a whole path segment): `gh repo` must not
  // match `gh repository`, and `src` must not match `srcgen/a.ts`.
  const boundary = kind === "command" ? /\s/ : kind === "path" ? /\// : undefined;
  const openEnded =
    boundary === undefined ||
    (kind === "command" ? /\s$/.test(prefix) : prefix.endsWith("/")) ||
    prefix.length === 0;

  return (value: string): boolean => {
    if (!value.startsWith(prefix)) return false;
    if (value.length === prefix.length) return true;
    if (openEnded) return true;
    return (boundary as RegExp).test(value.charAt(prefix.length));
  };
}

function domainPredicate(host: string): Predicate {
  const wanted = host.trim().toLowerCase();
  return (value: string): boolean => {
    try {
      return new URL(value).hostname.toLowerCase() === wanted;
    } catch {
      return false;
    }
  };
}

/** A matcher for a non-command subject: the predicate sees the whole subject. */
function plainMatcher(predicate: Predicate): Matcher {
  return { test: (value) => predicate(value) };
}

/** A matcher for a command subject: clause-aware, and direction-sensitive. */
function commandLineMatcher(predicate: Predicate, splittable: boolean): Matcher {
  return {
    test(value: string, mode: MatchMode): boolean {
      // Strip here too: a pattern that itself contains an operator is matched
      // whole, and that path would otherwise still see the raw `& ` prefix
      // while the pattern had already had it removed.
      if (!splittable) return predicate(stripCallOperator(value));
      const clauses = splitCommand(value);
      if (clauses.length === 0) return false;
      if (mode === "restrict") return clauses.some(predicate);
      if (hasCommandSubstitution(value)) return false;
      return clauses.every(predicate);
    },
  };
}

/** Compiles one rule pattern for one subject kind. */
function compilePattern(pattern: string, kind: SubjectKind, homeDir: string | undefined): Matcher {
  if (kind === "url" && pattern.startsWith("domain:")) {
    return plainMatcher(domainPredicate(pattern.slice("domain:".length)));
  }

  // Clauses have their call operator stripped before matching, so a pattern
  // that carries one must be stripped identically or it can never match.
  const source = kind === "command" ? stripCallOperator(pattern) : pattern;

  // Computed from the STRIPPED source: a leading `&` is syntax, not an
  // operator the author wrote to describe a chain, so it must not switch the
  // pattern into whole-line (unsplittable) matching.
  const splittable = kind === "command" && !OPERATOR_CHARS.test(source);

  if (source.endsWith(":*")) {
    let prefix = unescapeLiteral(source.slice(0, -2));
    if (kind === "path") prefix = normalizePath(expandHome(prefix, homeDir));
    else if (kind === "command") prefix = prefix.replace(/\s+$/, "");
    const predicate = prefixPredicate(prefix, kind);
    return kind === "command" ? commandLineMatcher(predicate, splittable) : plainMatcher(predicate);
  }

  let tokenized = tokenize(source);
  if (kind === "path") tokenized = normalizePath(expandHome(tokenized, homeDir));
  const regex = tokenizedToRegExp(tokenized, kind);
  const predicate: Predicate = (value) => regex.test(value);
  return kind === "command" ? commandLineMatcher(predicate, splittable) : plainMatcher(predicate);
}

/** Resolves a leading `~` in a path pattern, Claude Code style. */
function expandHome(pattern: string, homeDir: string | undefined): string {
  if (homeDir === undefined) return pattern;
  if (pattern === "~") return homeDir;
  if (pattern.startsWith("~/") || pattern.startsWith("~\\")) {
    return `${homeDir}/${pattern.slice(2)}`;
  }
  return pattern;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rule parsing
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedRule {
  /** Original rule text, surfaced in `PermissionDecision.rule` for logging. */
  raw: string;
  toolName: string;
  /** Undefined when the rule is bare (no parens) — matches any input. */
  pattern: string | undefined;
  /** Lazily compiled per subject kind; there are only four, so this is bounded. */
  compiled: Map<SubjectKind, Matcher>;
  homeDir: string | undefined;
}

/** Splits "Tool(pattern)" into ("Tool", "pattern"); "Tool" alone yields no pattern. */
const RULE_SHAPE = /^([^()]+?)(?:\((.*)\))?$/;

function parseRule(raw: string, homeDir: string | undefined): ParsedRule {
  const trimmed = raw.trim();
  const match = RULE_SHAPE.exec(trimmed);
  if (!match) {
    return { raw, toolName: trimmed, pattern: undefined, compiled: new Map(), homeDir };
  }
  return {
    raw,
    toolName: (match[1] ?? trimmed).trim(),
    pattern: match[2],
    compiled: new Map(),
    homeDir,
  };
}

function matcherFor(rule: ParsedRule, kind: SubjectKind): Matcher {
  const cached = rule.compiled.get(kind);
  if (cached) return cached;
  const built = compilePattern(rule.pattern as string, kind, rule.homeDir);
  rule.compiled.set(kind, built);
  return built;
}

function ruleMatches(rule: ParsedRule, toolName: string, subject: Subject, mode: MatchMode): boolean {
  if (rule.toolName !== toolName) return false;
  if (rule.pattern === undefined) return true;
  return matcherFor(rule, subject.kind).test(subject.value, mode);
}

// ─────────────────────────────────────────────────────────────────────────────
// Evaluator
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedRuleSet {
  allow: ParsedRule[];
  deny: ParsedRule[];
  ask: ParsedRule[];
}

function parseRuleSet(rules: PermissionRuleSet, homeDir: string | undefined): ParsedRuleSet {
  return {
    allow: rules.allow.map((r) => parseRule(r, homeDir)),
    deny: rules.deny.map((r) => parseRule(r, homeDir)),
    ask: rules.ask.map((r) => parseRule(r, homeDir)),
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

    const subject = subjectFor(toolName, input);

    for (const rule of this.rules.deny) {
      if (ruleMatches(rule, toolName, subject, "restrict")) return { verdict: "deny", rule: rule.raw };
    }
    for (const rule of this.rules.ask) {
      if (ruleMatches(rule, toolName, subject, "restrict")) return { verdict: "ask", rule: rule.raw };
    }
    for (const rule of this.rules.allow) {
      if (ruleMatches(rule, toolName, subject, "permit")) return { verdict: "allow", rule: rule.raw };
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
export function createEvaluator(
  rules: PermissionRuleSet,
  options: EvaluatorOptions = {},
): PermissionEvaluator {
  const homeDir = options.homeDir === undefined ? undefined : normalizePath(options.homeDir);
  return new Evaluator(parseRuleSet(rules, homeDir), undefined);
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

/**
 * `~/.claude/settings.local.json` — the user-level personal layer.
 *
 * This is where Claude Code persists an "always allow" answered at the prompt
 * with user scope, so on a real machine it is usually the file with the MOST
 * rules in it. Omitting it does not degrade gracefully: it makes the user's
 * entire standing permission config invisible while every other layer keeps
 * working, which looks exactly like a rule-syntax bug and hides behind one.
 */
export function userLocalSettingsPath(homeDir: string): string {
  return join(homeDir, ".claude", "settings.local.json");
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
 * Loads and merges permission rules from the four Claude Code settings
 * locations, in Claude Code's own precedence order (later wins):
 * `~/.claude/settings.json`, `~/.claude/settings.local.json`,
 * `<project>/.claude/settings.json`, `<project>/.claude/settings.local.json`.
 *
 * Project layers outrank user layers, and within each scope the `.local` file
 * — personal and not checked in — outranks the shared one.
 */
export async function loadPermissions(cwd: string, homeDir: string): Promise<PermissionEvaluator> {
  const sources = await Promise.all([
    readRuleSet(userSettingsPath(homeDir)),
    readRuleSet(userLocalSettingsPath(homeDir)),
    readRuleSet(projectSettingsPath(cwd)),
    readRuleSet(projectLocalSettingsPath(cwd)),
  ]);
  return createEvaluator(mergeRuleSets(sources), { homeDir });
}
