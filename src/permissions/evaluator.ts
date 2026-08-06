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
  /**
   * Which shell's word rules command subjects are canonicalized with.
   * Defaults to `powershell` on Windows, `bash` elsewhere — the shell braid
   * actually spawns. Injectable so tests on any host can exercise both.
   */
  shellDialect?: ShellDialect;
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
  //
  // Wildcards are `[\s\S]`, not `.`: a newline is a legal filename character
  // on real filesystems (ext4), and `.*` silently stops at one — a file named
  // `evil\nsecret` walked straight past `Read(/tmp/**)`. A negated class like
  // `[^/]` already crosses newlines; only the `.`-based forms had the hole.
  const starSource = kind === "path" ? "[^/]*" : "[\\s\\S]*";
  let out = "";
  let literal = "";
  for (const ch of tokenized) {
    if (ch === GLOBSTAR || ch === STAR) {
      out += emitLiteral(literal, kind);
      literal = "";
      out += ch === GLOBSTAR ? "[\\s\\S]*" : starSource;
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
    if (c === "(" || c === ")") {
      // `$(`, `<(`, `>(` and `@(` open a substitution — not a split point; the
      // substitution guard and hidden-command extraction handle their bodies.
      // Any other unquoted paren is shell grouping (bash runs `( rm … )` in a
      // subshell; PowerShell groups with them), and grouping must not hide a
      // command from per-clause matching.
      if (c === "(" && ["$", "<", ">", "@"].includes(command[i - 1] ?? "")) {
        current += c;
        continue;
      }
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
      // Redirection operators contain these characters without being command
      // separators: `&>file`, `&>>file`, `2>&1`, `>&file`, `>|file`. Splitting
      // on them invented phantom clauses (`git status 2>&1` became
      // `git status 2` + `>1`), which broke allow rules on everyday commands.
      const lastNonSpace = current.replace(/\s+$/, "").slice(-1);
      if (command[i + 1] === ">" || lastNonSpace === ">") {
        current += c;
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
// Shell-word canonicalization
//
// The eight fail-open bugs documented above were all spelling bugs: one string
// where the matcher and the shell disagreed about what it MEANT. The class
// behind them is bigger than any spelling: the shell performs quote removal,
// ANSI-C decoding, brace expansion and keyword processing between the text and
// the command it resolves, and a matcher comparing the raw text is answering
// about a program that never runs. `"rm" -rf x`, `r\m x`, `$'\x72\x6d' x`,
// `(rm x)`, `{ rm x; }`, `if true; then rm x; fi`, `! rm x`, `time rm x`,
// `command rm x`, `env rm x` and `{rm,-rf} x` ALL execute rm while no clause
// starts with `rm` — verified against a live bash with a spy binary.
//
// So rules do not match the raw line. Both subject clauses and rule patterns
// are first reduced to a canonical form — the words the shell will actually
// resolve — and matching happens between canonical forms (with the raw clause
// kept as an additional restrict-side candidate, since over-matching a deny is
// the safe direction).
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Which shell's word rules a command subject is interpreted with. braid spawns
 * bash everywhere except Windows (powershell.exe); tests inject the other.
 */
export type ShellDialect = "bash" | "powershell";

/** The result of reducing one clause to the words the shell will resolve. */
interface CanonicalClause {
  /** Canonical words rejoined with single spaces; "" when the clause executes nothing. */
  canonical: string;
  /**
   * Additional canonical forms when a finite glob class in the command word
   * (`r[m]`) expands to more than one spelling. Permit must match ALL of them;
   * restrict may match ANY.
   */
  alts?: string[];
  /**
   * True when the clause contains something the modeler cannot soundly decode
   * (unbalanced quotes, an unexpandable command word, substitution in command
   * position). Unmodeled clauses must never be vouched for by an allow rule.
   */
  unmodeled: boolean;
}

interface Wordize {
  words: string[];
  /** A quote was never closed — the clause cannot be soundly decoded. */
  unmodeled: boolean;
}

/**
 * Decodes an ANSI-C `$'...'` literal starting at `start` (just past the
 * opening quote). bash performs this decoding BEFORE command resolution, so
 * `$'\x72\x6d' -rf x` executes `rm` while the raw text starts with `$`.
 * Returns the decoded text and the index of the closing quote, or undefined
 * when the quote is never closed.
 */
function decodeAnsiC(s: string, start: number): { text: string; end: number } | undefined {
  const SIMPLE: Record<string, string> = {
    a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n",
    r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
  };
  const codePoint = (cp: number, fallback: string): string =>
    cp <= 0x10ffff ? String.fromCodePoint(cp) : fallback;
  let out = "";
  for (let i = start; i < s.length; i++) {
    const c = s[i] as string;
    if (c === "'") return { text: out, end: i };
    if (c !== "\\" || i + 1 >= s.length) {
      out += c;
      continue;
    }
    const n = s[i + 1] as string;
    if (SIMPLE[n] !== undefined) {
      out += SIMPLE[n];
      i += 1;
      continue;
    }
    if (n === "x" || n === "u" || n === "U") {
      const max = n === "x" ? 2 : n === "u" ? 4 : 8;
      const m = new RegExp(`^[0-9a-fA-F]{1,${max}}`).exec(s.slice(i + 2));
      if (m) {
        out += codePoint(parseInt(m[0], 16), n);
        i += 1 + m[0].length;
        continue;
      }
      out += n;
      i += 1;
      continue;
    }
    if (/[0-7]/.test(n)) {
      const m = /^[0-7]{1,3}/.exec(s.slice(i + 1)) as RegExpExecArray;
      out += String.fromCharCode(parseInt(m[0], 8) & 0xff);
      i += m[0].length;
      continue;
    }
    if (n === "c" && i + 2 < s.length) {
      out += String.fromCharCode((s[i + 2] as string).toUpperCase().charCodeAt(0) & 0x1f);
      i += 2;
      continue;
    }
    out += n; // unknown escape: bash drops the backslash for most
    i += 1;
  }
  return undefined;
}

/**
 * Splits a clause into the words the shell resolves, applying the dialect's
 * quoting and escaping rules (quote removal, backslash/backtick escapes,
 * `$'...'` ANSI-C decoding). Substitution syntax is left verbatim inside the
 * word that carries it — the caller treats a command word containing it as
 * unmodeled, and extractHiddenCommands handles the bodies.
 */
function wordizeClause(clause: string, dialect: ShellDialect): Wordize {
  const words: string[] = [];
  let word = "";
  let hasWord = false;
  let quote: '"' | "'" | undefined;
  let unmodeled = false;

  const pushWord = (): void => {
    if (hasWord) {
      words.push(word);
      word = "";
      hasWord = false;
    }
  };

  for (let i = 0; i < clause.length; i++) {
    const c = clause[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else word += c;
      continue;
    }
    if (quote === '"') {
      if (dialect === "bash" && c === "\\" && i + 1 < clause.length) {
        const n = clause[i + 1] as string;
        // In bash double quotes, backslash escapes only $ ` " \ and newline.
        if (n === "$" || n === "`" || n === '"' || n === "\\") {
          word += n;
          i += 1;
        } else if (n !== "\n") word += c;
        else i += 1; // line continuation
        continue;
      }
      if (dialect === "powershell" && c === "`" && i + 1 < clause.length) {
        word += clause[i + 1] as string;
        i += 1;
        continue;
      }
      if (c === '"') quote = undefined;
      else word += c;
      continue;
    }
    if (c === " " || c === "\t") {
      pushWord();
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      hasWord = true;
      continue;
    }
    if (dialect === "bash" && c === "\\" && i + 1 < clause.length) {
      const n = clause[i + 1] as string;
      if (n !== "\n") word += n; // backslash-newline is a line continuation
      i += 1;
      hasWord = true;
      continue;
    }
    if (dialect === "powershell" && c === "`" && i + 1 < clause.length) {
      // PowerShell's escape is the backtick, not the backslash: `r`m runs rm.
      word += clause[i + 1] as string;
      i += 1;
      hasWord = true;
      continue;
    }
    if (dialect === "bash" && c === "$" && clause[i + 1] === "'") {
      const decoded = decodeAnsiC(clause, i + 2);
      if (decoded === undefined) {
        unmodeled = true;
        break;
      }
      word += decoded.text;
      i = decoded.end;
      hasWord = true;
      continue;
    }
    word += c;
    hasWord = true;
  }
  if (quote !== undefined) unmodeled = true;
  pushWord();
  return { words, unmodeled };
}

/**
 * Expands `{a,b}` brace lists in one word, recursively (bash performs brace
 * expansion before command resolution, so `{rm,-rf} /tmp/x` executes
 * `rm -rf /tmp/x`). Words without a well-formed list are kept literal — bash
 * also leaves those alone (`foo{` is a legal literal argument). `budget`
 * bounds total expansion against `{a,b}{c,d}…` blowup; exhausted budget keeps
 * the remainder literal, which the command-word check then flags.
 */
function expandBraceWord(word: string, budget: { n: number }): string[] {
  const open = word.indexOf("{");
  if (open === -1 || budget.n <= 0) return [word];
  let depth = 0;
  let close = -1;
  for (let i = open; i < word.length; i++) {
    if (word[i] === "{") depth += 1;
    else if (word[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [word]; // literal in bash too
  const inner = word.slice(open + 1, close);
  const parts: string[] = [];
  let d = 0;
  let last = 0;
  let hasComma = false;
  for (let i = 0; i <= inner.length; i++) {
    const c = inner[i];
    if (c === "{") d += 1;
    else if (c === "}") d -= 1;
    if ((c === "," && d === 0) || i === inner.length) {
      if (c === "," && d === 0) hasComma = true;
      parts.push(inner.slice(last, i));
      last = i + 1;
    }
  }
  if (!hasComma) return [word]; // {a} and ranges stay literal here; see caller
  budget.n -= 1;
  const prefix = word.slice(0, open);
  const suffix = word.slice(close + 1);
  const out: string[] = [];
  for (const part of parts) {
    out.push(...expandBraceWord(prefix + part + suffix, budget));
  }
  return out;
}

/** Shell keywords and builtins that wrap a command without being one. */
const BASH_FLOW_KEYWORDS: ReadonlySet<string> = new Set([
  "if", "then", "elif", "else", "fi", "while", "until", "do", "done",
  "for", "in", "case", "esac", "select",
]);
const POWERSHELL_FLOW_KEYWORDS: ReadonlySet<string> = new Set([
  "if", "elseif", "else", "while", "for", "foreach", "switch", "begin", "process", "end",
]);
const TRANSPARENT_WORDS: ReadonlySet<string> = new Set([
  "!", "time", "coproc", "function", "command", "exec", "builtin", "noglob",
  "{", "}", "(", ")",
]);
const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Removes the words at a clause's head that SYNTAX, not the command, owns:
 * control-flow keywords (`if true; then rm x; fi` splits into clauses headed
 * by `then`, which anchored matching could not see past), negation and timing
 * keywords, the `command`/`exec`/`builtin` builtins, `env` with its own
 * options and assignments, plain `VAR=value` prefixes, and grouping braces
 * left by clause splitting. `sudo` and other external wrapper binaries are
 * deliberately NOT peeled — see the pinned parity test.
 */
function peelHeadWords(words: string[], dialect: ShellDialect): string[] {
  const flow = dialect === "bash" ? BASH_FLOW_KEYWORDS : POWERSHELL_FLOW_KEYWORDS;
  let ws = words;
  for (;;) {
    const head = ws[0];
    if (head === undefined) return ws;
    if (TRANSPARENT_WORDS.has(head) || flow.has(head) || ASSIGNMENT_WORD.test(head)) {
      ws = ws.slice(1);
      continue;
    }
    if (head === "env") {
      let j = 1;
      while (j < ws.length) {
        const x = ws[j] as string;
        if (x === "--" || x.startsWith("-") || ASSIGNMENT_WORD.test(x)) j += 1;
        else break;
      }
      // Peel env only when a command actually follows its own arguments.
      if (j < ws.length) {
        ws = ws.slice(j);
        continue;
      }
    }
    return ws;
  }
}

/** Shells whose `-c`/`-Command`/`-enc` arguments smuggle an entire command line. */
const NESTED_SHELLS: ReadonlySet<string> = new Set([
  "sh", "bash", "dash", "zsh", "ksh", "fish", "powershell", "pwsh",
]);

/** A command word still containing these was not decoded — it cannot be matched soundly. */
const UNRESOLVED_COMMAND_WORD = /\$\(|`|<\(|>\(|@\(|{|}/;

/**
 * Expands finite glob character classes in a command word: bash glob-expands
 * the command word before execution, and `/bin/r[m] -rf x` runs `/bin/rm`
 * while the raw text never spells `rm`. `[abc]` and ranges `[a-z]` enumerate
 * finite alternatives — no filesystem needed. `*`, `?` and negated classes
 * depend on directory contents, which the matcher cannot soundly model:
 * those return undefined and the clause is treated as unmodeled.
 */
function expandCommandWordGlob(word: string, budget: { n: number }): string[] | undefined {
  if (/[*?]/.test(word)) return undefined;
  const m = /\[([^\]]*)\]/.exec(word);
  if (!m) return [word];
  const inner = m[1] as string;
  if (inner.startsWith("^") || inner.startsWith("!")) return undefined; // negated: unbounded
  const chars: string[] = [];
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i] as string;
    if (i + 2 < inner.length && inner[i + 1] === "-") {
      const lo = c.charCodeAt(0);
      const hi = (inner[i + 2] as string).charCodeAt(0);
      if (hi < lo || hi - lo > 64) return undefined;
      for (let cp = lo; cp <= hi; cp++) chars.push(String.fromCharCode(cp));
      i += 2;
    } else {
      chars.push(c);
    }
  }
  const before = word.slice(0, m.index);
  const after = word.slice(m.index + m[0].length);
  const out: string[] = [];
  for (const ch of chars) {
    if (budget.n <= 0) return undefined;
    budget.n -= 1;
    const rest = expandCommandWordGlob(before + ch + after, budget);
    if (rest === undefined) return undefined;
    out.push(...rest);
  }
  return out;
}

/**
 * Reduces one clause to the words the shell resolves (A1). See the section
 * header for why matching happens on this and not on raw text.
 */
function canonicalizeClause(
  clause: string,
  dialect: ShellDialect,
  homeDir: string | undefined,
): CanonicalClause {
  const w = wordizeClause(clause, dialect);
  if (w.unmodeled) return { canonical: clause, unmodeled: true };

  let words = w.words;
  if (dialect === "bash") {
    const budget = { n: 128 };
    words = words.flatMap((word) => expandBraceWord(word, budget));
  }

  const peeled = peelHeadWords(words, dialect);
  const head = peeled[0];
  if (head !== undefined && UNRESOLVED_COMMAND_WORD.test(head)) {
    // The command name is computed at runtime (substitution, an unexpandable
    // brace/range form): no rule can soundly match what it cannot read.
    return { canonical: peeled.join(" "), unmodeled: true };
  }

  // Glob classes in the command word: finite ones enumerate, anything else is
  // unmodeled.
  let wordLists = [peeled];
  if (head !== undefined && /[[?*]/.test(head)) {
    const expanded = expandCommandWordGlob(head, { n: 16 });
    if (expanded === undefined || expanded.length > 16) {
      return { canonical: peeled.join(" "), unmodeled: true };
    }
    wordLists = expanded.map((h) => [h, ...peeled.slice(1)]);
  }

  const normalizeWord = (word: string): string => {
    // bash expands ~ and $HOME before the command runs, and the kernel
    // collapses `/./` in the path it opens; an arg-targeted rule written
    // against the resolved path must see the resolved spelling.
    let out = word;
    if (homeDir !== undefined) {
      if (out === "~") out = homeDir;
      else if (out.startsWith("~/")) out = `${homeDir}/${out.slice(2)}`;
      else if (out === "$HOME" || out === "${HOME}") out = homeDir;
      else if (out.startsWith("$HOME/")) out = `${homeDir}/${out.slice("$HOME/".length)}`;
      else if (out.startsWith("${HOME}/")) out = `${homeDir}/${out.slice("${HOME}/".length)}`;
    }
    if (out.startsWith("/")) out = collapseDotSegments(out);
    return out;
  };

  const forms = wordLists.map((ws) => ws.map(normalizeWord).join(" "));
  const result: CanonicalClause = { canonical: forms[0] ?? "", unmodeled: false };
  if (forms.length > 1) result.alts = forms;
  return result;
}

/**
 * Rule patterns are matched against the canonical (quote-removed) subject, so
 * unquoted quote characters are removed from the pattern too — a rule written
 * the way the command is typed (`Bash(& "C:\Tools\app.exe":*)`, quotes and
 * all) means the same thing on both sides. ONLY quotes are removed: every
 * other byte, escapes included, is left for the pattern's own escape handling
 * (`tokenize`/`unescapeLiteral`) downstream.
 */
function dequotePatternSource(source: string, dialect: ShellDialect): string {
  let out = "";
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    if (quote !== undefined) {
      if (c === quote) {
        quote = undefined;
        continue;
      }
      out += c;
      if (dialect === "bash" && c === "\\" && quote === '"' && i + 1 < source.length) {
        out += source[i + 1] as string;
        i += 1;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    out += c;
    if (dialect === "bash" && c === "\\" && i + 1 < source.length) {
      out += source[i + 1] as string;
      i += 1;
    }
    if (dialect === "powershell" && c === "`" && i + 1 < source.length) {
      out += source[i + 1] as string;
      i += 1;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Hidden commands — what a line executes that no clause shows
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Returns the bodies of substitutions in a command line — `$(...)`, bash
 * backticks, `<(...)`, `>(...)`, PowerShell `@(...)` — outside single quotes.
 * Deny rules match against these: `echo $(rm -rf x)` runs rm even though no
 * clause starts with it, and a deny that only sees top-level clauses never
 * fires. (Allow rules were already barred from vouching for such lines by
 * hasCommandSubstitution; this is the restrict-side half of the fix.)
 */
function extractSubstitutions(line: string, dialect: ShellDialect): string[] {
  const bodies: string[] = [];
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (dialect === "bash" && c === "\\") {
        i += 1;
        continue;
      }
      if (dialect === "powershell" && c === "`") {
        i += 1;
        continue;
      }
      if (c === '"') {
        quote = undefined;
        continue;
      }
      // Inside double quotes substitution is LIVE — fall through and look.
    } else {
      if (c === "'" || c === '"') {
        quote = c;
        continue;
      }
      if (dialect === "bash" && c === "\\") {
        i += 1;
        continue;
      }
      if (dialect === "powershell" && c === "`") {
        i += 1;
        continue;
      }
    }
    if (c === "`" && dialect === "bash") {
      let body = "";
      let j = i + 1;
      for (; j < line.length; j++) {
        if (line[j] === "\\" && j + 1 < line.length) {
          body += (line[j] as string) + (line[j + 1] as string);
          j += 1;
          continue;
        }
        if (line[j] === "`") break;
        body += line[j];
      }
      bodies.push(body);
      i = j;
      continue;
    }
    if ((c === "$" || c === "<" || c === ">" || c === "@") && line[i + 1] === "(") {
      let depth = 1;
      let body = "";
      let j = i + 2;
      for (; j < line.length; j++) {
        const d = line[j] as string;
        if (d === "(") depth += 1;
        else if (d === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
        body += d;
      }
      bodies.push(body);
      i = j;
      continue;
    }
  }
  return bodies;
}

/** Recursion bound for hidden-command extraction — past this, the outer text still matched raw. */
const MAX_HIDDEN_DEPTH = 8;

/**
 * Every command a line runs that top-level clause splitting cannot see:
 * substitution bodies, the string argument of `eval`, the `-c`/`-Command`
 * argument of a nested shell, and a nested shell's base64 `-enc` payload
 * (UTF-16LE — deterministic to decode, so a deny rule CAN see inside).
 * Recursive, depth-capped.
 */
function extractHiddenCommands(
  line: string,
  dialect: ShellDialect,
  homeDir: string | undefined,
  depth = 0,
): string[] {
  if (depth >= MAX_HIDDEN_DEPTH) return [];
  const found: string[] = [];
  const enqueue = (cmd: string): void => {
    if (cmd.trim().length === 0) return;
    found.push(cmd);
    found.push(...extractHiddenCommands(cmd, dialect, homeDir, depth + 1));
  };

  for (const body of extractSubstitutions(line, dialect)) enqueue(body);

  for (const clause of splitCommand(line)) {
    const w = wordizeClause(clause, dialect);
    if (w.unmodeled) continue;
    const words = peelHeadWords(w.words, dialect);
    const [head, ...args] = words;
    if (head === undefined) continue;
    if (head === "eval" && args.length > 0) enqueue(args.join(" "));
    if (NESTED_SHELLS.has(head)) {
      for (let i = 0; i < args.length; i++) {
        const a = args[i] as string;
        if ((a === "-c" || a === "-Command") && i + 1 < args.length) {
          enqueue(args[i + 1] as string);
        }
        if ((a === "-enc" || a === "-EncodedCommand") && i + 1 < args.length) {
          try {
            enqueue(Buffer.from(args[i + 1] as string, "base64").toString("utf16le"));
          } catch {
            // Undecodable payload: the outer clause still matched raw.
          }
        }
      }
    }
  }
  return found;
}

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
  // A trailing dot is a fully-qualified DNS name for the SAME host —
  // `evil.example.` resolves to `evil.example` — but Node's URL keeps the
  // dot, so a textual compare saw two different hosts and the deny missed.
  const stripDot = (h: string): string => h.replace(/\.$/, "");
  const wanted = stripDot(host.trim().toLowerCase());
  return (value: string): boolean => {
    try {
      return stripDot(new URL(value).hostname.toLowerCase()) === wanted;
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
function commandLineMatcher(
  predicate: Predicate,
  splittable: boolean,
  dialect: ShellDialect,
  homeDir: string | undefined,
): Matcher {
  return {
    test(value: string, mode: MatchMode): boolean {
      // Strip here too: a pattern that itself contains an operator is matched
      // whole, and that path would otherwise still see the raw `& ` prefix
      // while the pattern had already had it removed.
      if (!splittable) return predicate(stripCallOperator(value));
      const clauses = splitCommand(value);
      if (clauses.length === 0) return false;
      if (mode === "restrict") {
        // Deny/ask see the line every way the shell might run it: the raw
        // clauses, their canonical (decoded) forms, and every hidden command
        // extracted from substitution bodies and eval/nested-shell arguments.
        // Over-matching is the safe direction on this side.
        const candidates = [...clauses];
        const pushCanonical = (cc: CanonicalClause, raw: string): void => {
          for (const form of [cc.canonical, ...(cc.alts ?? [])]) {
            if (form.length > 0 && form !== raw) candidates.push(form);
          }
        };
        for (const clause of clauses) {
          pushCanonical(canonicalizeClause(clause, dialect, homeDir), clause);
        }
        for (const hidden of extractHiddenCommands(value, dialect, homeDir)) {
          for (const hc of splitCommand(hidden)) {
            candidates.push(hc);
            pushCanonical(canonicalizeClause(hc, dialect, homeDir), hc);
          }
        }
        return candidates.some(predicate);
      }
      if (hasCommandSubstitution(value)) return false;
      // Permit: an allow rule vouches for the canonical form of every clause
      // that executes something — and for nothing it cannot decode (unbalanced
      // quoting, runtime-computed command words). Nested-shell and eval
      // payloads ARE vouchable when a rule matches them (a user allowing
      // `powershell:*` has already decided to trust the wrapper); their
      // contents are still extracted for the deny side above.
      let sawExecutable = false;
      for (const clause of clauses) {
        const cc = canonicalizeClause(clause, dialect, homeDir);
        if (cc.unmodeled) return false;
        if (cc.canonical.length === 0) continue;
        sawExecutable = true;
        // Every spelling the command word can expand to must be covered —
        // vouching for one expansion of r[m] vouches for all of them.
        for (const form of [cc.canonical, ...(cc.alts ?? [])]) {
          if (!predicate(form)) return false;
        }
      }
      return sawExecutable;
    },
  };
}

/** Compiles one rule pattern for one subject kind. */
function compilePattern(
  pattern: string,
  kind: SubjectKind,
  homeDir: string | undefined,
  dialect: ShellDialect,
): Matcher {
  if (kind === "url" && pattern.startsWith("domain:")) {
    return plainMatcher(domainPredicate(pattern.slice("domain:".length)));
  }

  // Clauses have their call operator stripped before matching, so a pattern
  // that carries one must be stripped identically or it can never match.
  let source = kind === "command" ? stripCallOperator(pattern) : pattern;

  // Computed from the STRIPPED source: a leading `&` is syntax, not an
  // operator the author wrote to describe a chain, so it must not switch the
  // pattern into whole-line (unsplittable) matching.
  const splittable = kind === "command" && !OPERATOR_CHARS.test(source);

  // Command rules match the canonical (decoded) subject, so the pattern is
  // decoded with the same word rules — a rule written the way the command is
  // typed, quotes and all, means the same thing on both sides.
  if (kind === "command" && splittable) source = dequotePatternSource(source, dialect);

  if (source.endsWith(":*")) {
    let prefix = unescapeLiteral(source.slice(0, -2));
    if (kind === "path") prefix = normalizePath(expandHome(prefix, homeDir));
    else if (kind === "command") prefix = prefix.replace(/\s+$/, "");
    const predicate = prefixPredicate(prefix, kind);
    return kind === "command"
      ? commandLineMatcher(predicate, splittable, dialect, homeDir)
      : plainMatcher(predicate);
  }

  let tokenized = tokenize(source);
  if (kind === "path") tokenized = normalizePath(expandHome(tokenized, homeDir));
  const regex = tokenizedToRegExp(tokenized, kind);
  const predicate: Predicate = (value) => regex.test(value);
  return kind === "command"
    ? commandLineMatcher(predicate, splittable, dialect, homeDir)
    : plainMatcher(predicate);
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
  dialect: ShellDialect;
}

/** Splits "Tool(pattern)" into ("Tool", "pattern"); "Tool" alone yields no pattern. */
const RULE_SHAPE = /^([^()]+?)(?:\((.*)\))?$/;

function parseRule(raw: string, homeDir: string | undefined, dialect: ShellDialect): ParsedRule {
  const trimmed = raw.trim();
  const match = RULE_SHAPE.exec(trimmed);
  if (!match) {
    return { raw, toolName: trimmed, pattern: undefined, compiled: new Map(), homeDir, dialect };
  }
  return {
    raw,
    toolName: (match[1] ?? trimmed).trim(),
    pattern: match[2],
    compiled: new Map(),
    homeDir,
    dialect,
  };
}

function matcherFor(rule: ParsedRule, kind: SubjectKind): Matcher {
  const cached = rule.compiled.get(kind);
  if (cached) return cached;
  const built = compilePattern(rule.pattern as string, kind, rule.homeDir, rule.dialect);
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

function parseRuleSet(
  rules: PermissionRuleSet,
  homeDir: string | undefined,
  dialect: ShellDialect,
): ParsedRuleSet {
  return {
    allow: rules.allow.map((r) => parseRule(r, homeDir, dialect)),
    deny: rules.deny.map((r) => parseRule(r, homeDir, dialect)),
    ask: rules.ask.map((r) => parseRule(r, homeDir, dialect)),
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
  const dialect = options.shellDialect ?? (process.platform === "win32" ? "powershell" : "bash");
  return new Evaluator(parseRuleSet(rules, homeDir, dialect), undefined);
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
