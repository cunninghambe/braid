/**
 * Interactive REPL (SPEC.md §6.11) — M4 scaffolding, not the final UX.
 *
 * Drives the exact same pipeline `cmdRun` uses for a headless turn (session
 * from `engine.startSession`, the same transcript writers from
 * session/store.ts, the same usage-ledger append) but keeps ONE
 * `AgentSession` alive across every line the user types. That single detail —
 * reusing the session rather than starting a fresh one per line — is what
 * preserves conversation history and the provider's prompt cache; a REPL that
 * silently rebuilt the session per turn would still "work" but would quietly
 * destroy cache hits and forget everything said earlier.
 *
 * Kept deliberately small: `node:readline/promises`, no TUI framework, a
 * handful of local slash commands. Nothing here is meant to be the final
 * interactive UX (see SPEC §6.11's "Ink or plain readline for v0" note) — it
 * exists so the harness has a real, working multi-turn entry point.
 */

import { randomUUID } from "node:crypto";
import { createInterface, type Interface } from "node:readline/promises";

import type {
  AgentSession,
  ApprovalDecision,
  ApprovalFn,
  ApprovalRequest,
  PermissionEvaluator,
  ResolvedModel,
  SessionRef,
  SkillMeta,
  StopReason,
  TurnUsage,
} from "../types.js";
import { approvalScopeFor, type ApprovalScope } from "../tools/index.js";
import type { Harness } from "./wire.js";
import {
  appendEvent,
  appendTurnEnd,
  appendTurnStart,
  listSessions,
  writeSessionHeader,
  type SessionListEntry,
} from "../session/store.js";
import { appendUsage, formatUsageTable, summarize } from "../usage/ledger.js";
import type { SessionBudget } from "../usage/budget.js";
import type { DelegateBroker, ParentSession } from "../delegate/index.js";

export interface ReplOptions {
  harness: Harness;
  model: ResolvedModel;
  /** Fully assembled system context — identical to what a headless run would build. */
  system: string;
  permissions: PermissionEvaluator;
  cwd: string;
  sessionId: string;
  projectHash: string;
  /** Home directory, for transcript and usage-ledger paths. */
  home: string;
  /** Skills discovered for this session, for the `/skills` command. */
  skills: SkillMeta[];
  budget?: SessionBudget;
  /** Named-agent label, if running as one (mirrors `args.agent` in headless mode). */
  label?: string;
  /** Set when this REPL is resuming a prior session rather than starting fresh:
   *  suppresses the header write (already on disk) and is forwarded to the
   *  engine so it can rehydrate (Anthropic) or at least share the transcript id. */
  resumeFrom?: SessionRef;
  /**
   * Stream the REPL reads lines from. Defaults to `process.stdin`; injectable
   * so tests can drive the loop from a pipe without touching the process's
   * real stdin.
   */
  input?: NodeJS.ReadableStream;
  /**
   * Open a session for a model and — after a `/model <alias>` switch — a
   * resume ref pointing at the previous session's transcript. Defaults to the
   * harness engine's `startSession`; injectable so tests can drive the loop
   * with a scripted session instead of a live provider. Called once for the
   * initial session and again after every switch.
   */
  startSession?: (model: ResolvedModel, resumeFrom?: SessionRef) => Promise<AgentSession>;
  /**
   * Builds this session's delegation broker, once its `ref` exists.
   *
   * A factory rather than a broker because `parent.ref` is only known after
   * `startSession` returns. Omitted in tests that never delegate; when it is
   * absent the `Delegate` tool reports itself unavailable, which is the same
   * behaviour a leaf child gets.
   */
  makeBroker?: (parent: ParentSession) => DelegateBroker;
}

/**
 * The live REPL session — the part a `/model <alias>` switch replaces
 * wholesale rather than mutating in place.
 *
 * Switching engines mid-session means a new session (the README says so
 * plainly), and the honest minimal shape of that is: dispose the current
 * engine session, mint a new transcript id, and start a fresh engine session
 * on the requested model with the previous session as its `resumeFrom` — the
 * exact mechanism `braid resume` uses to carry a conversation forward. Only
 * the readline/reader survives a switch; everything below is fresh.
 */
export interface ReplSession {
  /** The engine session; disposed when a `/model` switch replaces it. */
  session: AgentSession;
  /** The fitted broker for this session, when the caller supplied a factory. */
  broker: DelegateBroker | undefined;
  model: ResolvedModel;
  /** Transcript id — what this session's turns are filed under. */
  sessionId: string;
  /** Points at the previous session's transcript, or undefined for the first. */
  resumeFrom: SessionRef | undefined;
}

const HELP_TEXT = `Slash commands:
  /help            Show this help
  /exit, /quit     Leave the REPL
  /usage           Per-model usage table for this session
  /skills          List discovered skills
  /model           Show current model; /model <alias> switches (new session)
  /resume          List recent sessions for this project
  /last            Expand the full output of the most recent tool result

Ctrl-C during a reply interrupts that turn and returns to the prompt.
Ctrl-C at an empty prompt, or Ctrl-D, exits.

When a tool call needs approval the reply pauses and asks:
  y  run it once      n  refuse it      a  run it and stop asking for that
                                           exact command/path this session
Anything else (including Ctrl-C, which also ends the turn) counts as no.
`;

// ─────────────────────────────────────────────────────────────────────────────
// Formatting helpers
// ─────────────────────────────────────────────────────────────────────────────

function formatModelLine(model: ResolvedModel): string {
  const ctx = model.contextLength !== undefined ? `${Math.round(model.contextLength / 1000)}K ctx` : "ctx unknown";
  const price =
    model.engine === "anthropic"
      ? "subscription (flat)"
      : model.pricing
        ? `$${(model.pricing.promptUsd * 1e6).toFixed(2)}/$${(model.pricing.completionUsd * 1e6).toFixed(2)} per M`
        : "pricing unknown";
  return `${model.alias} (${model.engine}: ${model.id}) — ${ctx} · ${price}`;
}

function formatSkillsList(skills: SkillMeta[]): string {
  if (skills.length === 0) return "No skills are discoverable from this session's search path.\n";
  const bySource = new Map<string, number>();
  for (const s of skills) bySource.set(s.source, (bySource.get(s.source) ?? 0) + 1);
  const counts = [...bySource].map(([k, v]) => `${v} ${k}`).join(", ");
  const lines = [`${skills.length} skills (${counts})`, ""];
  for (const s of skills) {
    lines.push(`  ${s.name}`);
    lines.push(`      ${s.description.replace(/\s+/g, " ").slice(0, 140)}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Mirrors cmdRun's non-`end_turn` handling: name what happened rather than
 * silently reprompting. Exhaustive over `StopReason` on purpose — a member
 * with no case here reads to the human as a turn that simply stopped for no
 * reason, which is the single most confusing thing this line can do, so every
 * member the union gains must gain a sentence here too.
 */
export function describeStopReason(reason: StopReason): string | undefined {
  switch (reason) {
    case "end_turn":
      return undefined;
    case "max_tokens":
      return "stopped: hit the model's max output tokens for this turn.";
    case "max_turns":
      return "stopped: hit the configured turn cap for this session.";
    case "interrupted":
      return "stopped: interrupted.";
    case "budget_exhausted":
      return "stopped: session budget exhausted.";
    case "refusal":
      return "stopped: the model declined this request.";
    case "error":
      return "stopped: an error ended the turn (see above).";
  }
}

/**
 * The dimmed status line printed after every turn. Three shapes:
 *
 *   `[fable · 812 in / 64 out · subscription]`
 *   `[flash · 100 in / 50 out · $0.0042 · $0.43/$5.00 session · $2.10/$20.00 today]`
 *   `[flash · 100 in / 50 out · $0.0042]`
 *
 * The two segments are independent, and each has to be able to be absent:
 *
 *  - The **budget segment renders only when a budget snapshot exists.** A REPL
 *    captures its `SessionBudget` once at startup, from the model it opened
 *    on, so a session started on an Anthropic model and then moved to a
 *    metered one with `/model` runs metered turns with no budget object at
 *    all. Rendering `formatBudgetLine(undefined)` unconditionally printed
 *    `subscription` for those turns — directly contradicting the dollar figure
 *    sitting next to it in the same line.
 *  - The word **`subscription` appears only when no cost was seen AND no
 *    budget exists**, i.e. only for a turn that really was flat-rate. It is
 *    then the whole of the money portion of the line, so it prints exactly
 *    once; the earlier code printed it twice (once as the cost segment, once
 *    as the budget segment), which reads as a bug — two segments claiming to
 *    carry different information but saying the same word.
 *
 * On a genuinely metered turn with a budget both segments stay: they carry
 * different information — what THIS turn cost vs. how much of the cap remains.
 */
export function formatStatusLine(
  model: ResolvedModel,
  totals: TurnUsage,
  sawCost: boolean,
  budget: SessionBudget | undefined,
): string {
  const cached = totals.tokensCached > 0 ? ` · ${totals.tokensCached} cached` : "";
  const cost = sawCost ? ` · $${(totals.costUsd ?? 0).toFixed(4)}` : "";
  const snapshot = budgetSnapshotFromBudget(budget);
  const budgetPart = snapshot
    ? ` · ${formatBudgetLine(snapshot)}`
    : sawCost
      ? ""
      : ` · ${formatBudgetLine(undefined)}`;
  return `[${model.alias} · ${totals.tokensIn} in / ${totals.tokensOut} out${cached}${cost}${budgetPart}]`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Budget status line — pure formatting, shared with the headless footer in run.ts
// ─────────────────────────────────────────────────────────────────────────────

export interface BudgetSnapshot {
  sessionSpentUsd: number;
  sessionLimitUsd: number;
  todaySpentUsd: number;
  todayLimitUsd: number;
}

/** `budget.limitUsd`/`budget.dayLimitUsd` are `Infinity` for a subscription
 *  budget (which never exists in practice — subscription sessions carry no
 *  `SessionBudget` at all — but formatting stays defensive regardless). */
function formatCap(limitUsd: number): string {
  return Number.isFinite(limitUsd) ? `$${limitUsd.toFixed(2)}` : "∞";
}

/**
 * Renders the metered-spend status line, e.g.
 * `$0.43/$5.00 session · $2.10/$20.00 today`. `undefined` (no budget — a
 * subscription/Anthropic turn) renders as `subscription`, never a dollar
 * figure, per SPEC's metered/subscription split.
 */
export function formatBudgetLine(snapshot: BudgetSnapshot | undefined): string {
  if (!snapshot) return "subscription";
  return (
    `$${snapshot.sessionSpentUsd.toFixed(2)}/${formatCap(snapshot.sessionLimitUsd)} session · ` +
    `$${snapshot.todaySpentUsd.toFixed(2)}/${formatCap(snapshot.todayLimitUsd)} today`
  );
}

/**
 * Snapshot a live `SessionBudget` for display. Reads the budget's own running
 * totals (`spentUsd`/`spentTodayUsd`) rather than re-querying the usage
 * ledger, so calling this every turn costs nothing beyond a few field reads.
 */
export function budgetSnapshotFromBudget(budget: SessionBudget | undefined): BudgetSnapshot | undefined {
  if (!budget) return undefined;
  return {
    sessionSpentUsd: budget.spentUsd(),
    sessionLimitUsd: budget.limitUsd,
    todaySpentUsd: budget.spentTodayUsd(),
    todayLimitUsd: budget.dayLimitUsd,
  };
}

function formatResumeList(entries: SessionListEntry[], currentSessionId: string): string {
  if (entries.length === 0) return "No sessions recorded for this project yet.\n";
  const lines = [`${entries.length} session(s) for this project (most recent first):`, ""];
  for (const e of entries.slice(0, 20)) {
    const marker = e.sessionId === currentSessionId ? "* " : "  ";
    const when = e.startedAt ? new Date(e.startedAt).toLocaleString() : "unknown time";
    const model = (e.model ?? "?").padEnd(28);
    lines.push(`${marker}${e.sessionId}  ${model} ${when}${e.label ? ` · ${e.label}` : ""}`);
  }
  lines.push("");
  lines.push("Resume one with: braid resume <id>  (* = this REPL's own session)");
  return lines.join("\n") + "\n";
}

// ─────────────────────────────────────────────────────────────────────────────
// Markdown rendering (SPEC S1) — a minimal, hand-rolled renderer
// ─────────────────────────────────────────────────────────────────────────────

/**
 * SGR (ANSI) styles used by the renderer. Specific *off* codes (22, 23, 24,
 * 27, 49) rather than a blanket `0m` so nested spans — bold text inside a
 * header, a link inside a list item — reset only the style they opened and
 * leave their neighbours' styling intact.
 */
const MD_BOLD = "\x1b[1m";
const MD_ITALIC = "\x1b[3m";
const MD_UNDERLINE = "\x1b[4m";
const MD_DIM = "\x1b[2m";
const MD_CODE_BG = "\x1b[48;5;236m";
/** Dim/bold reset (SGR 22) — one code turns both off. */
const MD_RESET_EM = "\x1b[22m";
const MD_RESET_UNDERLINE = "\x1b[24m";
const MD_RESET_BG = "\x1b[49m";

/** Foreground colors for the REPL chrome: user input and tool calls are cyan,
 *  harness notices yellow, errors red — so the three voices in a session (the
 *  human, the model, braid itself) stop reading identically in scrollback. */
const FG_CYAN = "\x1b[36m";
const FG_YELLOW = "\x1b[33m";
const FG_RED = "\x1b[31m";
const FG_RESET = "\x1b[39m";

/**
 * A complete line of heading: one to six `#`, then whitespace, then text.
 * `#` alone is deliberately not a heading — it is either a fence-adjacent
 * noise or a stray character, and either way passes through literally.
 */
const MD_HEADING = /^#{1,6}\s+(.*)$/;
/** `---`, `***`, `___` — three or more, alone on the line. */
const MD_HR = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
/** `> ` blockquote. */
const MD_QUOTE = /^>\s?(.*)$/;
/** `- ` / `* ` / `+ ` bullets (whitespace required so `*x*` stays emphasis). */
const MD_UNORDERED = /^(\s*)([-*+])\s+(.*)$/;
/** `1. ` / `1) ` ordered items. */
const MD_ORDERED = /^(\s*)(\d+)[.)]\s+(.*)$/;
/** A fence line: some run of backticks or tildes, optionally a language tag. */
const MD_FENCE = /^\s*(?:```+|~~~+)\s*[\w+-]*\s*$/;

/** Inline spans, in alternation order: code and links before bold and emphasis
 *  so `**` or `*` inside a span is never re-parsed. Single `*` with no text
 *  (a stray marker) matches nothing and stays literal. */
const MD_INLINE = /(`[^`\n]+`)|(\[[^\[\]\n]+\]\([^()\s\n]+\))|(\*\*[^*\n]+\*\*)|(\*[^*\n]+\*)/g;

/** Wrap a span; plain when `ansi` is off, styled otherwise. */
function mdSpan(open: string, close: string, inner: string, ansi: boolean): string {
  return ansi ? `${open}${inner}${close}` : inner;
}

/** Render inline spans (code, links, bold, emphasis) within one textual line. */
function renderMarkdownInline(text: string, ansi: boolean): string {
  let out = "";
  let cursor = 0;
  for (const match of text.matchAll(MD_INLINE)) {
    const at = match.index ?? 0;
    out += text.slice(cursor, at);
    const [whole, code, link, bold, italic] = match;
    if (code !== undefined) {
      out += mdSpan(MD_CODE_BG, MD_RESET_BG, code.slice(1, -1), ansi);
    } else if (link !== undefined) {
      const split = link.indexOf("](");
      const label = link.slice(1, split);
      const url = link.slice(split + 2, -1);
      // `[url](url)` renders the bare url; anything else as `label (url)` —
      // the url is the actionable bit and must survive, even unstyled.
      out += label === url ? url : `${mdSpan(MD_UNDERLINE, MD_RESET_UNDERLINE, label, ansi)} (${url})`;
    } else if (bold !== undefined) {
      out += mdSpan(MD_BOLD, MD_RESET_EM, bold.slice(2, -2), ansi);
    } else {
      // Only reached when no earlier alternative matched, so `italic` is the
      // matched group — TS cannot see that through the array destructure.
      out += mdSpan(MD_ITALIC, MD_RESET_EM, italic!.slice(1, -1), ansi);
    }
    cursor = at + whole.length;
  }
  return out + text.slice(cursor);
}

export interface RenderMarkdownOptions {
  /** Emit ANSI styles. Defaults to `process.stdout.isTTY`, so a piped stdout
   *  (renderMarkdown called for display on a non-terminal) yields plain text. */
  ansi?: boolean;
  /** Character width of rendered horizontal rules. Default 40. */
  ruleWidth?: number;
}

/**
 * Render the supported markdown subset a coding model actually emits. Line
 * oriented and stateful only across a single fence run, so pathological input
 * — an unclosed fence, a twenty-thousand-character line, forty nested markers —
 * degrades to "emit the raw line" instead of crashing or mangling content:
 * the fence is simply treated as closed at the end of the input, and every
 * unrecognized line is passed through untouched.
 *
 * Supported: `#`-headings (bold+underline), `**bold**`, `*italic*`,
 * `` `inline code` `` (grey background), ``` fenced code blocks (dimmed),
 * `-`/`1.` lists (marker kept), `> ` quotes (dimmed), `[t](url)` → `t (url)`,
 * and `---`/`***`/`___` horizontal rules. Everything else passes through
 * literally. With `ansi: false` every construct collapses to plain text (the
 * markers themselves are dropped, so `**x**` → `x`), which is also the safest
 * "strip to plain text" form for a non-terminal.
 */
export function renderMarkdown(text: string, options: RenderMarkdownOptions = {}): string {
  const ansi = options.ansi ?? Boolean(process.stdout.isTTY);
  const ruleChar = "─".repeat(Math.max(4, Math.min(120, options.ruleWidth ?? 40)));
  const out: string[] = [];
  let inFence = false;

  for (const line of text.split(/\r?\n/)) {
    if (inFence) {
      if (MD_FENCE.test(line)) {
        inFence = false;
        continue;
      }
      // Fence body: dimmed verbatim, never inline-parsed — no syntax highlighting.
      out.push(mdSpan(MD_DIM, MD_RESET_EM, line, ansi));
      continue;
    }
    if (MD_FENCE.test(line)) {
      inFence = true;
      continue;
    }

    const heading = MD_HEADING.exec(line);
    if (heading) {
      // Headings are the one multi-style construct: bold *and* underline, so a
      // short h2 is still obviously a heading next to plain body text.
      const styled = `\x1b[1m\x1b[4m${renderMarkdownInline(heading[1]!, ansi)}\x1b[0m`;
      out.push(ansi ? styled : renderMarkdownInline(heading[1]!, false));
      continue;
    }
    if (MD_HR.test(line)) {
      out.push(ansi ? `\x1b[2m${ruleChar}\x1b[0m` : ruleChar);
      continue;
    }
    const quote = MD_QUOTE.exec(line);
    if (quote) {
      out.push(mdSpan(MD_DIM, MD_RESET_EM, `> ${renderMarkdownInline(quote[1]!, ansi)}`, ansi));
      continue;
    }
    const bullet = MD_UNORDERED.exec(line);
    if (bullet) {
      out.push(`${bullet[1]}${bullet[2]} ${renderMarkdownInline(bullet[3]!, ansi)}`);
      continue;
    }
    const ordered = MD_ORDERED.exec(line);
    if (ordered) {
      out.push(`${ordered[1]}${ordered[2]}. ${renderMarkdownInline(ordered[3]!, ansi)}`);
      continue;
    }
    // Blank lines and anything unrecognized: verbatim.
    out.push(renderMarkdownInline(line, ansi));
  }

  return out.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Tool-call display (SPEC §6.11: "tool-call lines with collapsed results")
// ─────────────────────────────────────────────────────────────────────────────

/** Per-argument budget in a tool-call line. */
const TOOL_ARG_MAX_CHARS = 80;
/** Cap on the joined argument list, so a Write with a 4KB body stays one line. */
const TOOL_ARGS_MAX_CHARS = 200;
/** Preview budget for the collapsed first line of a tool result. */
const TOOL_RESULT_MAX_CHARS = 160;

/**
 * Compact one-line summary of a tool call's arguments — `key: value` pairs,
 * each truncated per `renderApprovalValue` (which never emits a newline: long
 * and multi-line strings collapse to a quoted excerpt plus their real size).
 */
function formatToolArgs(input: unknown): string {
  if (input === undefined || input === null) return "";
  if (typeof input !== "object") return renderApprovalValue(input, TOOL_ARG_MAX_CHARS);
  const joined = Object.entries(input as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${renderApprovalValue(v, TOOL_ARG_MAX_CHARS)}`)
    .join(", ");
  return joined.length <= TOOL_ARGS_MAX_CHARS ? joined : `${joined.slice(0, TOOL_ARGS_MAX_CHARS)}…`;
}

/**
 * The line announcing a tool call: `● Bash(command: echo hi)`. The old display
 * was `· Bash` — the name alone, which made every call look the same and left
 * the human guessing what the model was actually doing. The arguments are the
 * information; the marker and bold name are what make the line scannable as
 * "the model did something" rather than model prose.
 */
export function formatToolCallLine(name: string, input: unknown, ansi: boolean): string {
  const args = formatToolArgs(input);
  if (!ansi) return `● ${name}(${args})`;
  return `${FG_CYAN}●${FG_RESET} ${MD_BOLD}${name}${MD_RESET_EM}(${args})`;
}

/**
 * The collapsed result line under a tool call: first non-empty line of output
 * plus a count of what was folded away, e.g. `  ⎿ src/cli/repl.ts (+41 more
 * lines)`. Dimmed — it is context, not content; red with an `error:` prefix
 * when the tool failed, because a failed call the model routes around is
 * exactly the kind of thing a human wants to notice in scrollback.
 *
 * `name` disambiguates a result that does NOT sit directly under its own call
 * line. Anthropic emits every `tool_call` of one assistant message before any
 * of their results, so a parallel batch renders as N call lines followed by N
 * `⎿` lines — and with the indentation implying "this belongs to the line
 * above", every result but one is attached to the wrong call. Naming the tool
 * (`  ⎿ Read: first line (+2 more lines)`) is the minimum that makes the
 * pairing recoverable without a cursor-addressable TUI. Omitted — the serial
 * case, where the call line IS directly above — the output is byte-identical
 * to what it has always been, because there the name would be noise repeating
 * the line above it.
 */
export function formatToolResultLine(
  output: string,
  isError: boolean,
  ansi: boolean,
  name?: string,
): string {
  const lines = output.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const first = lines[0]?.trim() ?? "";
  const preview = first.length > TOOL_RESULT_MAX_CHARS ? `${first.slice(0, TOOL_RESULT_MAX_CHARS)}…` : first;
  const rest = lines.length - 1;
  const summary =
    preview.length === 0
      ? "(no output)"
      : rest > 0
        ? `${preview} (+${rest} more line${rest === 1 ? "" : "s"})`
        : preview;
  const label = name !== undefined && name.length > 0 ? `${name}: ` : "";
  const body = `  ⎿ ${label}${isError ? "error: " : ""}${summary}`;
  if (!ansi) return body;
  return isError ? `${FG_RED}${body}${FG_RESET}` : `${MD_DIM}${body}${MD_RESET_EM}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Thinking display — extended-thinking deltas as a labelled, dimmed run
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Marker for the header that opens a run of model thinking. `✱` rather than
 * the `●` of a tool call: thinking is not an action the harness took, and the
 * two must not read alike three screens down in scrollback.
 */
const THINKING_HEADER_TEXT = "✱ thinking";

/**
 * The one-line header printed at the start of each contiguous run of
 * `thinking_delta`s. Without it a run of dimmed prose is indistinguishable
 * from a dimmed code fence or a dimmed blockquote — all three render as grey
 * text, and the human has no way to tell "the model is reasoning" from "the
 * model quoted something". Dim on a TTY only: chrome on a piped stderr must
 * stay byte-clean, so the label survives as plain text there.
 */
export function formatThinkingHeader(ansi: boolean): string {
  return ansi ? `${MD_DIM}${THINKING_HEADER_TEXT}${MD_RESET_EM}` : THINKING_HEADER_TEXT;
}

/**
 * One streamed chunk of thinking. Each chunk is wrapped in its own dim/reset
 * pair rather than opening dim once for the whole run, so any write that
 * interleaves — an error, a notice, the process dying mid-run — cannot leave
 * the terminal stuck in dim. Empty chunks render as nothing at all, so a
 * provider that emits a zero-length delta does not litter the stream with a
 * bare escape pair.
 */
export function formatThinkingText(text: string, ansi: boolean): string {
  if (text.length === 0) return "";
  return ansi ? `${MD_DIM}${text}${MD_RESET_EM}` : text;
}

// ─────────────────────────────────────────────────────────────────────────────
// Heartbeat — proof of life during the silent stretches of a turn
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Marker for the heartbeat frame. A third glyph, distinct from the `●` of a
 * tool call and the `✱` of a thinking header: those two are records of
 * something that happened and stay in scrollback, while the heartbeat is a
 * transient that erases itself and must never be mistaken for either.
 */
const HEARTBEAT_MARKER = "✻";

/** Redraw cadence. Roughly a second — fast enough to read as a live clock,
 *  slow enough that a turn is not a stream of terminal writes. */
const HEARTBEAT_INTERVAL_MS = 1000;

/**
 * Carriage return + "erase entire line" (CSI 2K): puts the cursor back at
 * column 0 and blanks the row. Both halves matter — `\r` alone would leave the
 * tail of a longer previous frame (`✻ 1m 05s` overwritten by `✻ 9s`) sitting
 * on screen as garbage. This is the ONLY sequence the heartbeat emits besides
 * the frame itself, and it is what makes "redraw in place" and "get out of the
 * way of a real write" the same operation.
 */
const HEARTBEAT_ERASE = "\r\x1b[2K";

/**
 * The heartbeat's text for an elapsed duration: `✻ 0s`, `✻ 12s`, and from a
 * minute on `✻ 1m 05s`.
 *
 * Seconds are zero-padded in the minutes form and not before it, so the field
 * stops changing width once it is long enough to matter — a frame that
 * shuffled between `✻ 1m 5s` and `✻ 1m 12s` would jitter under a fixed-width
 * cursor. Minutes are not rolled up into hours: a turn measured in hours is a
 * pathology the human should see stated plainly as `✻ 184m 12s`, not softened.
 * Non-finite and negative inputs clamp to zero rather than rendering `NaN` —
 * a clock that has gone wrong must not be what breaks the display.
 */
export function formatHeartbeatFrame(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  const total = Math.max(0, Math.floor(safeMs / 1000));
  if (total < 60) return `${HEARTBEAT_MARKER} ${total}s`;
  return `${HEARTBEAT_MARKER} ${Math.floor(total / 60)}m ${String(total % 60).padStart(2, "0")}s`;
}

/**
 * What a timer handle has to offer the heartbeat. Node's `setInterval` returns
 * a `Timeout`, which satisfies this structurally; a test double supplies the
 * same shape without a real timer. `unref` is optional because a double has no
 * event loop to detach from.
 */
export interface HeartbeatHandle {
  unref?: () => void;
}

/**
 * Whether the heartbeat may run at all, given what each standard stream is
 * attached to.
 *
 * BOTH streams have to be terminals, even though every byte the heartbeat
 * writes goes to stderr. `\r` and CSI 2K are cursor control, not text:
 *
 *  - stderr piped (`braid 2> log`) is the obvious half — the frames themselves
 *    would land in the file as `\r\x1b[2K✻ 1s` noise. This is the case the
 *    original `stdout.isTTY`-only gate got wrong: it armed the heartbeat off
 *    the wrong stream entirely and filled the log.
 *  - stdout piped is the subtler half. The heartbeat's whole contract is that
 *    it owns the last line of the terminal and gets out of the way of the next
 *    real write; when assistant text is going somewhere else, the frames are
 *    erasing and redrawing over lines the heartbeat does not actually
 *    coordinate with, so "the frame owns its line" stops being true.
 *
 * Kept as a pure function so the composed gate is testable without a terminal
 * and cannot drift from the reasoning above.
 */
export function heartbeatEnabled(stdoutIsTty: boolean, stderrIsTty: boolean): boolean {
  return stdoutIsTty && stderrIsTty;
}

export interface HeartbeatOptions {
  /** The single gate on the whole feature — see `createHeartbeat`. */
  tty: boolean;
  /** Sink for frames and erases. Defaults to stderr (chrome, not content). */
  write?: (chunk: string) => void;
  /** Clock. Injectable so unit tests can assert exact frame text. */
  now?: () => number;
  intervalMs?: number;
  setIntervalImpl?: (fn: () => void, ms: number) => HeartbeatHandle;
  clearIntervalImpl?: (handle: HeartbeatHandle) => void;
  /**
   * Veto, consulted at every redraw: false means "the terminal's last line is
   * not mine right now". A frame is not drawn, and any frame already on screen
   * is erased, so the caller's line is left alone until it says otherwise.
   *
   * Needed because two things own the last line without the heartbeat ever
   * being told, and a redraw destroys both — the erase blanks the row, and
   * whatever was on it is simply gone:
   *
   *  - **A writer that stopped mid-line.** Thinking deltas stream raw and
   *    almost never end on a newline, so between two deltas the cursor is
   *    sitting in the middle of a line of reasoning that a redraw would wipe.
   *  - **Type-ahead.** readline echoes keystrokes as the user types them even
   *    when no prompt is outstanding, so a human who starts typing their next
   *    message mid-turn has visible text on that row — and readline's buffer
   *    still holds it, so Enter submits input they can no longer see.
   *
   * Absent, every redraw draws: a heartbeat with no competing writers has
   * nothing to defer to.
   */
  shouldDraw?: () => boolean;
}

/**
 * The turn-lifetime heartbeat. `start` at the top of a turn, `stop` at the
 * bottom, `pause`/`resume` around anything that reads from the terminal, and
 * `clear` before literally every other write.
 */
export interface Heartbeat {
  /** Begin a turn: reset the elapsed clock and arm the redraw interval. */
  start(): void;
  /** Erase the frame currently on screen, if any. Idempotent and cheap. */
  clear(): void;
  /** Stop redrawing and erase, keeping the turn's elapsed clock running. */
  pause(): void;
  /** Undo a `pause` — no-op unless a turn is still active. */
  resume(): void;
  /** End the turn: disarm the interval and erase. */
  stop(): void;
}

/**
 * A one-line "this turn is still alive" indicator for a terminal.
 *
 * Exists because the REPL is silent for long stretches by design: assistant
 * text is buffered until a segment boundary (see `flushTextSegment`) and a
 * tool call produces nothing at all until it returns, so a working turn and a
 * hung one look identical. The frame is the difference.
 *
 * Three constraints shape the whole design:
 *
 *  - **TTY only.** `\r` and CSI 2K are cursor control, not text; on a pipe
 *    they are corruption of a stream something else is parsing. Off a TTY
 *    `start` returns without arming anything, so not one frame, carriage
 *    return, or erase sequence can ever be emitted — the gate is here rather
 *    than at each write site so there is exactly one place to get it right.
 *  - **The frame owns its line, and only until someone else needs it.** Every
 *    real write during a turn calls `clear()` first (through `startRepl`'s
 *    `writeOut`/`writeErr` wrappers), so output never lands appended to a
 *    stale `✻ 12s`. Single-threaded JS makes this sufficient: the interval
 *    callback cannot fire between a `clear()` and the write that follows it.
 *    It is NOT sufficient for a line the heartbeat never wrote and no wrapper
 *    ever saw — a writer parked mid-line, or the user's own type-ahead echo —
 *    which is what `shouldDraw` exists to defend.
 *  - **The process must still be able to exit.** The interval is `unref`'d on
 *    arm and cleared on stop/pause, so a heartbeat can never be the reason
 *    Node stays alive or a test hangs.
 *
 * No frame is drawn at `start` — the first one lands a full interval in. A
 * turn that finishes in 200ms therefore prints nothing at all, which is the
 * point: the heartbeat is for silence long enough to be worrying, not for
 * every turn.
 */
export function createHeartbeat(options: HeartbeatOptions): Heartbeat {
  const write = options.write ?? ((chunk: string) => void process.stderr.write(chunk));
  const now = options.now ?? (() => Date.now());
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  const setIntervalImpl =
    options.setIntervalImpl ??
    ((fn: () => void, ms: number): HeartbeatHandle => setInterval(fn, ms) as unknown as HeartbeatHandle);
  const clearIntervalImpl =
    options.clearIntervalImpl ??
    ((handle: HeartbeatHandle): void => clearInterval(handle as unknown as NodeJS.Timeout));

  /** The armed interval, or undefined when paused/stopped. */
  let handle: HeartbeatHandle | undefined;
  /** True between `start` and `stop`, across any number of pauses. */
  let active = false;
  /** True only while a frame is actually on screen — what makes `clear`
   *  idempotent and keeps it from emitting an erase into a clean line. */
  let drawn = false;
  let startedAt = 0;

  const draw = (): void => {
    // Vetoed: yield the line rather than skip silently. A frame already on
    // screen when the veto goes true (the user starts typing mid-turn) must
    // come off, or it sits there stale until the turn ends.
    if (options.shouldDraw && !options.shouldDraw()) {
      erase();
      return;
    }
    write(`${HEARTBEAT_ERASE}${MD_DIM}${formatHeartbeatFrame(now() - startedAt)}${MD_RESET_EM}`);
    drawn = true;
  };

  const erase = (): void => {
    if (!drawn) return;
    drawn = false;
    write(HEARTBEAT_ERASE);
  };

  const arm = (): void => {
    if (handle) return;
    handle = setIntervalImpl(draw, intervalMs);
    // Belt and braces: a cleared interval already lets the process exit, but
    // an unref'd one cannot hold it open even if a clear is ever missed.
    handle.unref?.();
  };

  const disarm = (): void => {
    if (!handle) return;
    clearIntervalImpl(handle);
    handle = undefined;
  };

  return {
    start(): void {
      if (!options.tty) return;
      startedAt = now();
      active = true;
      arm();
    },
    clear: erase,
    pause(): void {
      if (!active) return;
      disarm();
      erase();
    },
    resume(): void {
      if (!active) return;
      arm();
    },
    stop(): void {
      active = false;
      disarm();
      erase();
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Last tool result (`/last`) — full, untruncated expansion of the collapsed line
// ─────────────────────────────────────────────────────────────────────────────

/**
 * State `/last` expands: the most recent `tool_result` event of the session.
 * Tracked session-wide, not per-turn — the `⎿` line the human wants to see in
 * full rarely gets revisited in the same turn it printed on, and "the last
 * one, whenever it happened" is the useful notion, not "the last one this
 * turn". A `/model` switch does not clear it either: switching engines starts
 * a fresh engine session, but the human's "what did that tool actually
 * print" question spans the switch, and nothing about picking a new model
 * invalidates a still-true answer.
 */
export interface LastToolResult {
  name: string;
  output: string;
  isError: boolean;
}

/**
 * The header `/last` prints above the raw output, e.g. `⎿ Bash result — 42
 * lines, error` or `⎿ Bash result — 3 lines`. Reuses the `⎿` marker of the
 * collapsed line so the two visibly correspond, but names the SIZE rather
 * than a preview — the preview is exactly what `/last` exists to get past.
 * Dim on a TTY, like the collapsed line; the body that follows is never
 * dimmed, truncated, or markdown-rendered, because it must be exactly what
 * the tool returned.
 */
export function formatLastResultHeader(result: LastToolResult, ansi: boolean): string {
  const lines = result.output.split(/\r?\n/).length;
  const size = `${lines} line${lines === 1 ? "" : "s"}${result.isError ? ", error" : ""}`;
  const header = `⎿ ${result.name} result — ${size}`;
  return ansi ? `${MD_DIM}${header}${MD_RESET_EM}` : header;
}

// ─────────────────────────────────────────────────────────────────────────────
// Line input — ONE reader, shared by the main prompt and by approval questions
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A single serialized consumer of the readline instance's lines.
 *
 * An approval question is asked from *inside* a streaming turn, i.e. from
 * inside the `for await` over `session.send()`. Two things must therefore be
 * true at once: the question reads from the same terminal the prompt does, and
 * no line ever goes missing between them. Two mechanisms that look like they
 * would work do not:
 *
 *   - `rl.question()` alongside `for await (const line of rl)`. The async
 *     iterator installs a buffering `'line'` listener that keeps draining the
 *     stream while the turn runs, so a piped answer is swallowed by the
 *     iterator's buffer and the question waits forever.
 *   - `rl.question()` for everything, iterator dropped. readline resumes the
 *     input stream immediately and emits `'line'` eagerly; any line that
 *     arrives while no question is outstanding — which is the whole duration of
 *     a turn — is emitted to nobody and lost. Verified: piping "a\nb\nc" into a
 *     question loop that awaits between reads yields "a" and then EOF.
 *
 * So there is exactly one consumer, the iterator, drained into a small buffer
 * that both readers take from. `waitForLine`/`take` are split so that a reader
 * which loses a race (Ctrl-C during an approval) leaves the line in the buffer
 * for the next reader instead of consuming and discarding it.
 */
export interface LineReader {
  /** Resolves once a line is buffered or input has ended. */
  waitForLine(): Promise<void>;
  /** Synchronously take a buffered line; null when input has ended. */
  take(): string | null;
  /** waitForLine + take. Only safe where the caller cannot be cancelled. */
  read(): Promise<string | null>;
}

export function createLineReader(rl: Interface): LineReader {
  const lines = rl[Symbol.asyncIterator]();
  const buffer: string[] = [];
  let pending: Promise<void> | undefined;
  let ended = false;

  const pump = (): Promise<void> => {
    if (!pending) {
      pending = lines.next().then(
        (result) => {
          pending = undefined;
          if (result.done) ended = true;
          else buffer.push(result.value);
        },
        () => {
          pending = undefined;
          ended = true;
        },
      );
    }
    return pending;
  };

  const reader: LineReader = {
    async waitForLine(): Promise<void> {
      while (buffer.length === 0 && !ended) await pump();
    },
    take(): string | null {
      return buffer.length > 0 ? (buffer.shift() as string) : null;
    },
    async read(): Promise<string | null> {
      await reader.waitForLine();
      return reader.take();
    },
  };
  return reader;
}

// ─────────────────────────────────────────────────────────────────────────────
// Interactive approval (SPEC §6.5) — rendering and answer parsing
// ─────────────────────────────────────────────────────────────────────────────

/** Per-field budget in an approval summary. A 4KB Write must not scroll the prompt away. */
const APPROVAL_MAX_VALUE_CHARS = 200;
/** Fields shown before the rest are counted rather than printed. */
const APPROVAL_MAX_FIELDS = 8;

/**
 * Render one argument value for the prompt: short single-line values verbatim
 * (a command line must be readable exactly as it will run), everything else
 * truncated to a quoted excerpt plus its real size, so the human can tell a
 * one-line file from a four-kilobyte one without seeing all of it.
 */
export function renderApprovalValue(value: unknown, maxChars: number = APPROVAL_MAX_VALUE_CHARS): string {
  if (typeof value === "string") {
    if (value.length <= maxChars && !/[\r\n]/.test(value)) return value;
    const lines = value.split(/\r?\n/).length;
    const size = `${value.length} chars${lines > 1 ? `, ${lines} lines` : ""}`;
    return `${JSON.stringify(value.slice(0, maxChars))}… (${size})`;
  }
  if (value === null || typeof value !== "object") return String(value);
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
  return json.length <= maxChars ? json : `${json.slice(0, maxChars)}… (${json.length} chars)`;
}

/** One `name: value` line per argument, truncated per `renderApprovalValue`. */
export function summarizeApprovalInput(
  input: unknown,
  maxChars: number = APPROVAL_MAX_VALUE_CHARS,
  maxFields: number = APPROVAL_MAX_FIELDS,
): string[] {
  if (input === null || typeof input !== "object") {
    return [`input: ${renderApprovalValue(input, maxChars)}`];
  }
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) return ["(no arguments)"];
  const shown = entries.slice(0, maxFields).map(([k, v]) => `${k}: ${renderApprovalValue(v, maxChars)}`);
  if (entries.length > maxFields) shown.push(`… and ${entries.length - maxFields} more argument(s)`);
  return shown;
}

/**
 * The prompt itself. It names the tool, summarizes the arguments, states which
 * rule produced the `ask`, and — because `a` is the answer people reach for
 * without reading — spells out the exact scope `a` would remember.
 */
export function formatApprovalPrompt(request: ApprovalRequest, scope: ApprovalScope): string {
  const rule = request.decision.rule
    ? `rule: ${request.decision.rule}`
    : "rule: none matched — braid asks by default";
  const reason = request.decision.reason ? `\n  reason: ${request.decision.reason}` : "";
  const args = summarizeApprovalInput(request.input)
    .map((l) => `  ${l}`)
    .join("\n");
  return (
    `\nbraid needs approval to run ${request.toolName}\n` +
    `${args}\n` +
    `  ${rule}${reason}\n` +
    `  [y] run once   [n] refuse   [a] run and remember ${scope.label} for this session\n` +
    `approve? `
  );
}

export type ApprovalAnswer = "yes" | "no" | "always";

/** y/yes and a/always are the only affirmatives. Everything else, EOF included, is no. */
export function parseApprovalAnswer(line: string | null): ApprovalAnswer {
  const answer = (line ?? "").trim().toLowerCase();
  if (answer === "y" || answer === "yes") return "yes";
  if (answer === "a" || answer === "always") return "always";
  return "no";
}

export interface ResolveApprovalOptions {
  request: ApprovalRequest;
  scope: ApprovalScope;
  reader: LineReader;
  /** Registers the Ctrl-C canceller for the duration of the read, if any. */
  setCancel: (fn: (() => void) | undefined) => void;
}

/**
 * Answer one approval question against the human on the shared stdin.
 *
 * One consumer of stdin, and approval answers never come from a non-TTY
 * stream. The reader drains piped input eagerly (see `createLineReader`), so
 * reading an answer here while stdin is piped would swallow the line the next
 * turn was waiting for: the queued command would be parsed as a "y/n/a" and
 * silently never run as a turn. On a non-TTY stream, then, the approval fails
 * closed with a visible reason and consumes nothing — mirroring the headless
 * "approval unavailable" deny — so every queued line still runs. `setCancel`
 * lets `startRepl`'s SIGINT handler interrupt an outstanding prompt.
 */
export async function resolveApproval(options: ResolveApprovalOptions): Promise<ApprovalDecision> {
  const { request, scope, reader, setCancel } = options;

  if (!process.stdin.isTTY) {
    process.stdout.write(
      `braid: needs approval to run ${request.toolName}, but stdin is not a TTY — ` +
        "interactive approval is unavailable in a non-interactive run. No queued input was consumed.\n",
    );
    return { granted: false, reason: "denied: approval requires an interactive (TTY) stdin" };
  }

  process.stdout.write(formatApprovalPrompt(request, scope));

  let cancelled = false;
  const cancelledSignal = new Promise<void>((resolve) => {
    setCancel(() => {
      cancelled = true;
      resolve();
    });
  });

  try {
    // Whichever settles first wins; a line that arrives after a Ctrl-C stays
    // in the reader's buffer and is picked up by the main prompt.
    await Promise.race([reader.waitForLine(), cancelledSignal]);
  } finally {
    setCancel(undefined);
  }

  if (cancelled) return { granted: false, reason: "cancelled with Ctrl-C" };

  switch (parseApprovalAnswer(reader.take())) {
    case "always":
      process.stdout.write(`braid: approved — remembering ${scope.label} for the rest of this session.\n`);
      return { granted: true, remember: "session" };
    case "yes":
      process.stdout.write("braid: approved (this call only).\n");
      return { granted: true };
    default:
      process.stdout.write("braid: refused.\n");
      return { granted: false, reason: "the user declined at the approval prompt" };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Slash commands
// ─────────────────────────────────────────────────────────────────────────────

type SlashResult = "continue" | "exit";

/** What the slash commands need from the running REPL beyond `ReplOptions`. */
interface SlashRuntime {
  /**
   * The session currently open. Read through a function because `/model`
   * disposes it and installs a fresh one mid-loop, and a stale captured value
   * would point a later command at a session that no longer exists.
   */
  live: () => ReplSession;
  /** `/model <alias>`: end the current session and start a new one on it. */
  switchCoordinator: (selector: string) => Promise<boolean>;
  /** Captured once for the whole REPL — see `startRepl`'s `tty` for why. */
  tty: boolean;
  /** `/last`: the most recent `tool_result` of the session, if any has run yet. */
  lastToolResult: () => LastToolResult | undefined;
}

async function handleSlashCommand(
  line: string,
  options: ReplOptions,
  runtime: SlashRuntime,
): Promise<SlashResult> {
  const parts = line.trim().split(/\s+/);
  const cmd = parts[0] ?? "";

  switch (cmd) {
    case "/exit":
    case "/quit":
      return "exit";

    case "/help":
      process.stdout.write(HELP_TEXT);
      return "continue";

    case "/usage": {
      const result = await summarize({
        scope: "session",
        sessionId: runtime.live().sessionId,
        groupBy: "model",
        homeDir: options.home,
      });
      process.stdout.write(formatUsageTable(result) + "\n");
      return "continue";
    }

    case "/skills":
      process.stdout.write(formatSkillsList(options.skills));
      return "continue";

    case "/model": {
      // No argument: keep the old display-only behaviour. An alias: hand off
      // to the switcher, which ends the session, starts a fresh one, and
      // prints a one-line notice — all the way `resume` announces itself.
      const selector = parts.slice(1).join(" ").trim();
      if (selector.length === 0) {
        process.stdout.write(formatModelLine(runtime.live().model) + "\n");
        return "continue";
      }
      await runtime.switchCoordinator(selector);
      return "continue";
    }

    case "/resume": {
      const entries = await listSessions(options.projectHash, options.home);
      process.stdout.write(formatResumeList(entries, runtime.live().sessionId));
      return "continue";
    }

    case "/last": {
      const result = runtime.lastToolResult();
      if (!result) {
        process.stdout.write("braid: no tool result recorded yet in this session.\n");
        return "continue";
      }
      // Header then the FULL raw body — untruncated, un-markdown-rendered,
      // exactly what the collapsed `⎿` line folded away.
      process.stdout.write(`${formatLastResultHeader(result, runtime.tty)}\n${result.output}\n`);
      return "continue";
    }

    default:
      process.stderr.write(`braid: unknown command "${cmd}". Type /help for a list of commands.\n`);
      return "continue";
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// REPL
// ─────────────────────────────────────────────────────────────────────────────

export async function startRepl(options: ReplOptions): Promise<number> {
  const { harness, permissions, cwd, projectHash, home, budget, label } = options;

  // Captured once for the whole session: an opened REPL either is or is not
  // interactive, and flipping mid-session would corrupt the stream contract.
  const tty = Boolean(process.stdout.isTTY);

  // Bold cyan on a terminal so the input line is visually the human's, not one
  // more line of model output. readline computes display width with VT codes
  // stripped (Node ≥ 12), so the styled prompt does not break line editing.
  const rl = createInterface({
    input: options.input ?? process.stdin,
    output: process.stdout,
    prompt: tty ? `${MD_BOLD}${FG_CYAN}>${FG_RESET}${MD_RESET_EM} ` : "> ",
  });
  const reader = createLineReader(rl);

  /**
   * Proof of life for the silent stretches of a turn (see `createHeartbeat`).
   * Inert in every method when not enabled, so nothing below needs to
   * re-check before touching it. The writer is a closure rather than a
   * captured `process.stderr.write` so it resolves at call time — the same
   * reason every other write in this file goes through `process.stderr`
   * directly.
   *
   * Its gate is `heartbeatEnabled`, not the `tty` flag the rest of the chrome
   * uses: the heartbeat writes cursor control to stderr while coordinating
   * with content on stdout, so either stream being a pipe disqualifies it,
   * where the styling decisions below only ever concern stdout.
   */
  const heartbeat = createHeartbeat({
    tty: heartbeatEnabled(tty, Boolean(process.stderr.isTTY)),
    write: (chunk) => void process.stderr.write(chunk),
    // Declared before `inThinkingRun` is; only ever called from the redraw
    // interval, which cannot fire before the turn loop below has run.
    shouldDraw: () => rl.line.length === 0 && !inThinkingRun,
  });

  /**
   * The single choke point that keeps the heartbeat's invariant true: erase
   * the frame, then write. EVERY write in this function goes through one of
   * these two — segment flushes, tool lines, thinking, notices, errors,
   * interrupt messages, the status footer — because the invariant is not
   * "most writes clear first" but "all of them do", and a wrapper is the only
   * form of that which survives someone adding a new `case` to the event
   * switch. Off a TTY (or with no frame on screen) `clear()` writes nothing,
   * so piped output is byte-identical to what it was before the heartbeat
   * existed.
   */
  const writeOut = (chunk: string): void => {
    heartbeat.clear();
    process.stdout.write(chunk);
  };
  const writeErr = (chunk: string): void => {
    heartbeat.clear();
    process.stderr.write(chunk);
  };

  /**
   * Re-style the line the user just submitted. readline has already echoed it
   * unstyled — indistinguishable in scrollback from the model's reply — so on
   * a TTY the cursor steps back over the echoed row(s) and reprints the line
   * dim cyan behind its `> ` marker. Row count accounts for wrapping at the
   * current terminal width; off a TTY this is a no-op (nothing was echoed to
   * a screen, and cursor movement in a pipe would corrupt the stream).
   */
  const restyleUserLine = (rawLine: string): void => {
    if (!tty) return;
    const columns = process.stdout.columns ?? 80;
    const rows = Math.max(1, Math.ceil((rawLine.length + 2) / columns));
    writeOut(`\x1b[${rows}A\x1b[0J${MD_DIM}${FG_CYAN}> ${rawLine}\x1b[0m\n`);
  };

  let turnActive = false;
  let exiting = false;
  /** Set only while an approval question is outstanding, so Ctrl-C can end it. */
  let cancelApproval: (() => void) | undefined;
  /**
   * The live session. `undefined` only until the initial `openSession`
   * resolves; a `/model` switch disposes the previous one and installs the
   * next, so anything that needs the current session reads it fresh.
   */
  let live: ReplSession | undefined;
  /** Incomplete assistant text, held unrendered until a segment boundary. */
  let pendingText = "";
  /**
   * Whether a contiguous run of `thinking_delta`s is currently open, and
   * whether the thinking written so far left the cursor at the start of a
   * line. Thinking arrives as an unbounded number of deltas that rarely end
   * on a newline, so the run — not the delta — is the unit that gets a header
   * and a closing newline; see `endThinkingRun`.
   */
  let inThinkingRun = false;
  let thinkingAtLineStart = true;
  /**
   * The id of the tool call whose `●` line is currently the last one printed
   * and has not yet had a result rendered under it — i.e. the one a bare `⎿`
   * line would be read as belonging to. `undefined` once a result has claimed
   * it. Parallel calls arrive as a batch of `tool_call`s followed by a batch
   * of `tool_result`s, so this is what tells a result whether it can rely on
   * position or has to name its tool; see `formatToolResultLine`.
   */
  let announcedToolCallId: string | undefined;
  /**
   * The most recent `tool_result` of the session, for `/last`. Survives
   * across turns and across a `/model` switch — see `LastToolResult`'s doc
   * comment for why neither event clears it. `undefined` until the first
   * tool call of the session resolves.
   */
  let lastToolResult: LastToolResult | undefined;

  /**
   * The interactive half of SPEC §6.5's `ask`. This is the only reason an
   * `ask` is not a deny here: there is a human on the other end of `rl`.
   *
   * Runs *during* a turn — the engine is blocked inside a tool call waiting on
   * this promise. Delegates to `resolveApproval`, which reads through the same
   * single `reader` the prompt uses and never reads from a non-TTY stdin.
   *
   * The heartbeat is paused for the whole question rather than merely cleared
   * before it. `clear()` is enough for a write, which completes before the
   * next frame can be scheduled; a question is different — it lasts as long as
   * the human takes to answer, and a redraw landing mid-answer would erase the
   * y/n/a they were halfway through typing on the shared readline. Resumed in
   * a `finally` so a cancelled or throwing prompt cannot leave the rest of the
   * turn without its indicator.
   */
  const requestApproval: ApprovalFn = async (request) => {
    heartbeat.pause();
    try {
      return await resolveApproval({
        request,
        scope: approvalScopeFor(request.toolName, request.input, request.decision),
        reader,
        setCancel: (fn) => {
          cancelApproval = fn;
        },
      });
    } finally {
      heartbeat.resume();
    }
  };

  /**
   * Register the approver — and the broker, if there is one — under the
   * session's CURRENT id. Called again as a turn runs because the Anthropic
   * engine rewrites `session.ref.sessionId` when the CLI reports the id it
   * actually used, and tool contexts are keyed by whatever id the engine
   * stamps on its invocations. Takes the session explicitly so a `/model`
   * switch can re-arm the same closures around a fresh one.
   */
  const syncSession = (session: ReplSession): void => {
    harness.contexts.attachApproval(session.session.ref.sessionId, requestApproval);
    if (session.broker) {
      harness.contexts.attachDelegate(session.session.ref.sessionId, session.broker.delegate);
    }
  };

  /**
   * The engine session for a model and (optional) resume ref. The default
   * constructs it the way `startRepl` always has; `options.startSession`
   * replaces it wholesale so tests can drive the loop without a live engine.
   */
  const startSessionFor = async (
    model: ResolvedModel,
    resumeFrom: SessionRef | undefined,
  ): Promise<AgentSession> => {
    if (options.startSession) return options.startSession(model, resumeFrom);
    const engine = harness.engines.get(model.engine);
    return engine.startSession({
      model,
      system: options.system,
      tools: harness.tools.map((t) => t.definition),
      permissions,
      cwd,
      depth: 0,
      budget,
      label,
      resumeFrom,
      // Forwards to `requestApproval`, declared above. The engine needs an
      // approver for the tools it gates ITSELF — the Claude CLI's native Bash,
      // Read, Edit and friends never reach the shared tool runtime, so
      // `ToolContext.requestApproval` never sees them. Without this the prompt
      // was unreachable on any Anthropic coordinator, which is the default one.
      // The indirection exists only because the approver closes over
      // `reader`, which does not exist until this call returns; it is never
      // invoked before then.
      requestApproval: (request) => requestApproval(request),
    });
  };

  /**
   * Open a session: write its transcript header (unless it is a resume — the
   * header is already the first line of the resumed transcript), start the
   * engine session, fit a broker once the `ref` exists, and arm the approver
   * and broker under the session's id. Shared by the initial session and
   * every `/model` switch so the two cannot drift apart.
   */
  const openSession = async (
    model: ResolvedModel,
    sessionId: string,
    resumeFrom: SessionRef | undefined,
  ): Promise<ReplSession> => {
    // On resume the header already exists (it was the first line ever written
    // to this transcript) — writing it again would duplicate it and violate
    // "must be the first record in a transcript".
    if (!resumeFrom) {
      await writeSessionHeader({
        sessionId,
        projectHash,
        model: model.id,
        cwd,
        startedAt: new Date().toISOString(),
        label,
        homeDir: home,
      });
    }

    const session = await startSessionFor(model, resumeFrom);

    const broker = options.makeBroker?.({
      ref: session.ref,
      model,
      depth: 0,
      tools: harness.tools.map((t) => t.definition),
      permissions,
      ...(label !== undefined ? { label } : {}),
    });

    const opened: ReplSession = { session, broker, model, sessionId, resumeFrom };
    syncSession(opened);
    return opened;
  };

  /**
   * The interactive half of `/model <alias>`: end the current session and
   * start a fresh one on the requested model, carrying the conversation
   * forward the way `resume` does — the continuation is the previous session,
   * resumed under a new id. Never attempted in place: switching engines
   * mid-session means a new session, and this is that session. Returns false
   * (after printing the valid aliases) when the model cannot be resolved.
   */
  const switchCoordinator = async (selector: string): Promise<boolean> => {
    const current = live;
    if (!current) {
      writeErr("braid: no session to switch.\n");
      return false;
    }
    let nextModel: ResolvedModel;
    try {
      nextModel = harness.models.resolve(selector);
    } catch {
      const aliases = harness.models.list().map((m) => m.alias).sort().join(", ");
      writeErr(`braid: unknown model "${selector}". Available models: ${aliases}\n`);
      return false;
    }

    const previousId = current.sessionId;
    const nextId = randomUUID();
    const next = await openSession(nextModel, nextId, { sessionId: previousId, projectHash });
    // The previous session is over: dispose it now so nothing outlives the
    // switch, then publish the new one — everything below reads `live` fresh.
    await current.session.dispose();
    live = next;

    // One line, the way `resume` announces itself: name the new session and
    // the model that now drives it.
    writeOut(`\nbraid — new session ${nextId} on ${nextModel.alias}, continued from ${previousId}\n\n`);
    return true;
  };

  const onSigint = (): void => {
    if (cancelApproval) {
      // Answer the pending question with a refusal first: without this the
      // engine stays parked on a promise nobody will ever resolve and the
      // interrupt has nothing to interrupt.
      const cancel = cancelApproval;
      cancelApproval = undefined;
      writeOut("\n^C — approval cancelled; interrupting…\n");
      cancel();
      void live?.session.interrupt();
      return;
    }
    if (turnActive) {
      writeOut("\n^C — interrupting…\n");
      void live?.session.interrupt();
      return;
    }
    exiting = true;
    writeOut("\n");
    rl.close();
  };
  rl.on("SIGINT", onSigint);

  const slashRuntime: SlashRuntime = {
    live: () => live as ReplSession,
    switchCoordinator,
    tty,
    lastToolResult: () => lastToolResult,
  };

  /**
   * Emit the accumulated assistant text segment and reset the buffer. This is
   * where the markdown design lands (SPEC S1): what a terminal user sees is
   * FORMATTED, whole segments — not a half-parsed stream.
   *
   * The alternative — streaming every `text_delta` raw and re-rendering the
   * segment in place at turn end — needs a cursor-addressable TUI that plain
   * readline does not have; the only in-place-ish option would print every
   * turn's text twice (raw stream, then the formatted reprint), which is far
   * more surprising than a brief nothing. So on a TTY the text_delta handler
   * buffers instead of writing, and this flush runs at the two boundaries
   * where a markdown segment is actually complete: just before a tool call is
   * announced (progress stays visible between calls) and at turn end.
   * Non-TTY stdout never buffers — text streams raw, byte for byte, so piped
   * output stays exactly as the model emitted it and scripts keep parsing it.
   */
  const flushTextSegment = (): void => {
    if (pendingText.length === 0) return;
    const rendered = tty ? renderMarkdown(pendingText, { ansi: true }) : pendingText;
    pendingText = "";
    writeOut(rendered);
  };

  /**
   * Close an open run of thinking, if there is one.
   *
   * Thinking streams as raw deltas with no framing of their own: a run ends
   * wherever the provider stops sending them, which is almost never on a
   * newline. So whatever writes next — a tool-call line, a notice, an error,
   * the flushed assistant segment — would otherwise start halfway along the
   * last line of dim reasoning. Called before ANY other event's output (and
   * again at turn end, for a stream that stops mid-run) so the next writer
   * always begins on a clean line.
   */
  const endThinkingRun = (): void => {
    if (!inThinkingRun) return;
    inThinkingRun = false;
    if (!thinkingAtLineStart) writeErr("\n");
  };

  try {
    live = await openSession(options.model, options.sessionId, options.resumeFrom);

    writeOut(
      `braid — ${formatModelLine(live.model)}\n` +
        `cwd: ${cwd}\n` +
        `session: ${live.sessionId}${live.resumeFrom ? " (resumed)" : ""}\n` +
        `Type /help for commands, Ctrl-C to interrupt a reply, Ctrl-D to exit.\n\n`,
    );

    rl.prompt();
    for (;;) {
      const rawLine = await reader.read();
      if (rawLine === null) break;
      const line = rawLine.trim();

      if (line.length === 0) {
        rl.prompt();
        continue;
      }

      restyleUserLine(rawLine);

      if (line.startsWith("/")) {
        const result = await handleSlashCommand(line, options, slashRuntime);
        if (result === "exit") {
          exiting = true;
          break;
        }
        rl.prompt();
        continue;
      }

      // A fresh capture: a slash command on a previous iteration may have
      // replaced `live`, and everything in a turn is relative to the session
      // that actually serves it.
      const session = live!;
      turnActive = true;
      // Armed for the whole turn, before the first byte of it is written: the
      // silence this covers can start immediately (a turn whose first event is
      // a slow tool call), not just after some output has appeared.
      heartbeat.start();
      syncSession(session);
      writeOut("\n");

      const userInput = { type: "text" as const, text: line };
      await appendTurnStart(projectHash, session.sessionId, userInput, home);

      let stop: StopReason | "" = "";
      let sawCost = false;
      const totals: TurnUsage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, costUsd: 0 };

      try {
        for await (const ev of session.session.send(userInput)) {
          await appendEvent(projectHash, session.sessionId, ev, home);

          // Any event that is not more thinking ends the current thinking run,
          // and does so BEFORE that event writes anything of its own. `usage`
          // is excluded alongside `thinking_delta` because it writes nothing
          // at all: providers interleave token accounting into a run of
          // reasoning, and ending the run there would close it off and open a
          // second `✱ thinking` header over what is, on screen, one unbroken
          // paragraph. The rule is "anything that WRITES ends the run", and
          // `usage` is the one event type that never does.
          if (ev.type !== "thinking_delta" && ev.type !== "usage") endThinkingRun();

          switch (ev.type) {
            case "text_delta":
              // TTY: buffer for flushTextSegment at the next boundary, so the
              // segment renders whole and formatted. Non-TTY: stream raw now —
              // piped output must stay byte-identical to the model's emission.
              if (tty) pendingText += ev.text;
              else writeOut(ev.text);
              break;
            case "thinking_delta":
              if (!inThinkingRun) {
                // Assistant text is buffered until a segment boundary on a TTY
                // while thinking writes immediately, so without this flush
                // thinking the model emitted AFTER some text would appear
                // BEFORE that text on screen — on-screen order has to match
                // emission order. Same reason the `tool_call` case flushes.
                flushTextSegment();
                inThinkingRun = true;
                thinkingAtLineStart = true;
                // Leading newline for the same reason the `tool_call` line
                // carries one: `renderMarkdown` emits no trailing newline, so
                // the segment just flushed above left the cursor at the end of
                // its last line and an unprefixed header would fuse onto it —
                // `Here is my plan.✱ thinking`.
                writeErr(`\n${formatThinkingHeader(tty)}\n`);
              }
              writeErr(formatThinkingText(ev.text, tty));
              if (ev.text.length > 0) thinkingAtLineStart = ev.text.endsWith("\n");
              break;
            case "tool_call":
              // Emitted before the tool actually runs, so this is the last
              // moment the approver can be re-registered under an id the
              // engine may have settled mid-turn.
              syncSession(session);
              flushTextSegment();
              announcedToolCallId = ev.id;
              writeErr(`\n${formatToolCallLine(ev.name, ev.input, tty)}\n`);
              break;
            case "tool_result": {
              // Buffered assistant text emitted before this result has to
              // reach the screen first, or the chrome renders ABOVE the prose
              // it came after. Same reason `tool_call` flushes.
              flushTextSegment();
              lastToolResult = { name: ev.name, output: ev.output, isError: ev.isError };
              // Named unless this result answers the call line directly above
              // it — see `formatToolResultLine`. The id is consumed either
              // way: one call line can only be "the line above" for one
              // result, so a parallel batch names every line after the first.
              const unclaimed = announcedToolCallId;
              announcedToolCallId = undefined;
              writeErr(`${formatToolResultLine(ev.output, ev.isError, tty, ev.id === unclaimed ? undefined : ev.name)}\n`);
              break;
            }
            case "notice":
              flushTextSegment();
              writeErr(tty ? `${FG_YELLOW}braid: ${ev.message}${FG_RESET}\n` : `braid: ${ev.message}\n`);
              break;
            case "usage":
              totals.tokensIn += ev.usage.tokensIn;
              totals.tokensOut += ev.usage.tokensOut;
              totals.tokensCached += ev.usage.tokensCached;
              if (ev.usage.costUsd !== undefined) {
                sawCost = true;
                totals.costUsd = (totals.costUsd ?? 0) + ev.usage.costUsd;
              }
              break;
            case "error":
              flushTextSegment();
              writeErr(
                tty
                  ? `\n${FG_RED}braid: ${ev.error.code}: ${ev.error.message}${FG_RESET}\n`
                  : `\nbraid: ${ev.error.code}: ${ev.error.message}\n`,
              );
              break;
            case "done":
              stop = ev.stopReason;
              break;
          }
        }
      } finally {
        turnActive = false;
        // The turn is over however it ended — normally, interrupted, or by a
        // throw — so the indicator goes first, before anything below writes
        // the trailing newline and the footer. Ordered ahead of
        // `endThinkingRun` only because there is no reason to leave a live
        // interval armed across the writes that close the turn out.
        heartbeat.stop();
        // A turn that ends mid-run — interrupted, or a stream that threw
        // before its `done` — still owes the closing newline.
        endThinkingRun();
        // Turn end: the final segment is complete — render whatever is
        // buffered before the trailing newline and status line close out the
        // turn. Inside the `finally`, not after the try, because a `send()`
        // that throws mid-turn propagates straight past any statement that
        // follows the block: the human would lose every byte of assistant
        // text the model had already produced, which is exactly the text that
        // explains what the failed turn was doing.
        flushTextSegment();
        await appendTurnEnd(projectHash, session.sessionId, (stop || "error") as StopReason, home);
      }

      await appendUsage(
        {
          ts: new Date().toISOString(),
          sessionId: session.sessionId,
          label,
          engine: session.model.engine,
          model: session.model.id,
          tokensIn: totals.tokensIn,
          tokensOut: totals.tokensOut,
          tokensCached: totals.tokensCached,
          ...(sawCost ? { costUsd: totals.costUsd } : {}),
        },
        home,
      );

      writeOut("\n");
      if (stop) {
        const why = describeStopReason(stop);
        if (why) writeErr(tty ? `${FG_YELLOW}${why}${FG_RESET}\n` : `${why}\n`);
      }
      // Dimmed: the footer is bookkeeping, and bookkeeping should recede next
      // to the reply it follows.
      const status = formatStatusLine(session.model, totals, sawCost, budget);
      writeErr(tty ? `${MD_DIM}${status}${MD_RESET_EM}\n` : `${status}\n`);

      if (exiting) break;
      rl.prompt();
    }
  } finally {
    // Covers the paths the per-turn `finally` cannot: a throw from
    // `openSession` before any turn ran, or any future early exit. Stopping an
    // already-stopped heartbeat writes nothing.
    heartbeat.stop();
    rl.off("SIGINT", onSigint);
    rl.close();
    await live?.session.dispose();
  }

  return 0;
}
