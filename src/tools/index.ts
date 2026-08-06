/**
 * Shared tool runtime — composes the built-in handlers and wraps them with
 * the permission gate every call must pass through (§6.4/§6.5 of SPEC.md).
 */
import type {
  ApprovalDecision,
  ApprovalRequest,
  PermissionDecision,
  ToolContext,
  ToolHandler,
  ToolResult,
} from "../types.js";
import { createHash } from "node:crypto";
import { readTool, confinePath } from "./read.js";
import { writeTool } from "./write.js";
import { editTool } from "./edit.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { shellTool } from "./shell.js";
import { skillTool } from "./skill.js";

export { readTool, confinePath } from "./read.js";
export { writeTool } from "./write.js";
export { editTool } from "./edit.js";
export { globTool } from "./glob.js";
export { grepTool } from "./grep.js";
export { shellTool } from "./shell.js";
export { skillTool, createSkillTool } from "./skill.js";

export const builtinTools: ToolHandler[] = [readTool, writeTool, editTool, globTool, grepTool, shellTool, skillTool];

export type ToolExecutor = (name: string, input: unknown) => Promise<ToolResult>;

// ─────────────────────────────────────────────────────────────────────────────
// Approval scopes — what "allow for the rest of this session" actually covers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The unit an `ask` approval can be remembered at.
 *
 * Deliberately NOT the tool, and deliberately NOT the matched rule: one "yes,
 * run that" for `Bash` must not silently become "run any shell command for the
 * rest of the session", and approving `git status` under a rule written
 * `Bash(git *)` must not hand over every other `git` subcommand either. The
 * scope is the concrete subject that was actually shown to the human — the
 * exact command line, the exact path, the exact URL — so a remembered grant
 * can never cover a call the approver did not read.
 *
 * `key` is for comparison, `label` for display. The key carries the subject
 * kind so `Read` of a file named like a command can never collide with a
 * shell approval.
 */
export interface ApprovalScope {
  key: string;
  label: string;
}

/** Tools whose permission subject is a shell command line. Mirrors the evaluator's set. */
const COMMAND_TOOLS: ReadonlySet<string> = new Set(["Bash", "Shell", "PowerShell", "Pwsh"]);

/** Input fields that name a filesystem path, in priority order. Mirrors the evaluator's list. */
const PATH_FIELDS = ["file_path", "path", "notebook_path"] as const;

/** Longest subject rendered inside a scope label before it is elided. */
const MAX_LABEL_SUBJECT = 120;

function elide(value: string, max = MAX_LABEL_SUBJECT): string {
  // Newlines are escaped rather than dropped: a label is one line, but the
  // human must still be able to tell a two-command script from a one-liner.
  const oneLine = value.replace(/\r?\n/g, "\\n");
  return oneLine.length <= max ? oneLine : `${oneLine.slice(0, max)}…`;
}

/**
 * Stable JSON: object keys sorted, so two structurally identical inputs
 * produce the same key regardless of property order.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Path subjects compare with a single slash flavour, matching the evaluator's normalization. */
function normalizeSubjectPath(value: string): string {
  return value.replace(/\\/g, "/");
}

/**
 * Derive the approval scope for one concrete call.
 *
 * `decision` is accepted (and its rule surfaced in the label) so the human sees
 * the rule that stopped the call, but the rule never widens the scope — see
 * `ApprovalScope`.
 */
export function approvalScopeFor(
  toolName: string,
  input: unknown,
  _decision?: PermissionDecision,
  cwd?: string,
): ApprovalScope {
  const obj = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : undefined;

  // Every key is anchored to the working directory it was approved in.
  //
  // `Bash`'s `cd` mutates `ctx.cwd` for the rest of the session, so an
  // unanchored grant for a relative path or a command follows the session
  // wherever it later moves: approving `Write(notes.txt)` at the project root
  // silently covered `sub/notes.txt` after a `cd sub`. The human approved a
  // file, not a filename.
  const at = cwd ? ` @ ${normalizeSubjectPath(cwd)}` : "";

  if (obj && COMMAND_TOOLS.has(toolName)) {
    const command = obj["command"];
    if (typeof command === "string") {
      return { key: `${toolName} command ${command}${at}`, label: `${toolName}(${elide(command)})` };
    }
  }
  if (obj) {
    for (const field of PATH_FIELDS) {
      const value = obj[field];
      if (typeof value !== "string") continue;
      const path = normalizeSubjectPath(value);

      // A write's payload is part of what was approved.
      //
      // Keying on the path alone meant one approved `Write` to a path licensed
      // every later write to that path, with any content, for the rest of the
      // session — the human saw a specific payload and unknowingly granted
      // "this file is yours now". Content is hashed rather than embedded so the
      // key stays bounded, and the two mutating tools are enumerated rather
      // than inferred so a future tool cannot silently fall into the loose case.
      const payload =
        toolName === "Write"
          ? obj["content"]
          : toolName === "Edit"
            ? [obj["old_string"], obj["new_string"], obj["replace_all"]]
            : undefined;
      const suffix = payload === undefined ? "" : ` payload ${shortHash(canonicalJson(payload))}`;
      return { key: `${toolName} path ${path}${suffix}${at}`, label: `${toolName}(${elide(path)})` };
    }
  }

  const json = canonicalJson(input);
  return { key: `${toolName} input ${json}${at}`, label: `${toolName}(${elide(json)})` };
}

/** Short, collision-resistant digest — keeps an approval key bounded. */
function shortHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/**
 * Approvals a human chose to remember, for one session, in memory only.
 *
 * Session-scoped by construction: the owner (`ToolContextStore`) keeps one of
 * these per session id and drops it when the session is forgotten. Nothing here
 * is ever written to disk — braid shares `~/.claude/settings.json` with Claude
 * Code, and a harness that quietly appended allow rules to a config the user
 * also uses elsewhere would be turning a one-off "yes" into a permanent,
 * cross-tool grant they never asked for.
 *
 * Keyed per session, so a delegated child cannot inherit — or observe — what
 * its parent's operator approved.
 */
export class ApprovalMemory {
  private readonly granted = new Map<string, string>();

  has(scope: ApprovalScope): boolean {
    return this.granted.has(scope.key);
  }

  remember(scope: ApprovalScope): void {
    this.granted.set(scope.key, scope.label);
  }

  /** Human-readable labels of everything remembered, for display. */
  list(): string[] {
    return [...this.granted.values()];
  }

  get size(): number {
    return this.granted.size;
  }

  clear(): void {
    this.granted.clear();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The gate
// ─────────────────────────────────────────────────────────────────────────────

function denialFor(name: string, decision: PermissionDecision, outcome: { reason?: string }): ToolResult {
  const subject = decision.rule ?? name;
  const reason = outcome.reason?.trim();
  return {
    output:
      `Permission denied: ${subject} required interactive approval and the user declined` +
      `${reason ? ` (${reason})` : ""}.`,
    isError: true,
  };
}

/**
 * Builds the per-session call surface: every invocation is checked against
 * ctx.permissions before the handler runs.
 *
 * - "deny"  → short-circuits with an isError result naming the matched rule;
 *             the handler never runs, and no human is ever consulted. A deny is
 *             a decision, not a question: routing it to an approval prompt
 *             would let anyone at the keyboard overturn a rule the user wrote
 *             down precisely so it could not be overturned in the moment.
 * - "ask"   → asks `ctx.requestApproval` when the session has one (the REPL
 *             supplies it, §6.5). A grant runs the handler; a refusal returns
 *             a denial-shaped isError so the model can re-plan. When there is
 *             no approver — headless run, delegated child, daemon — the verdict
 *             degrades to a deny that says approval was unavailable.
 * - "allow" → the handler runs normally.
 *
 * `memory` carries approvals the human asked to remember for this session; a
 * hit short-circuits the prompt (but nothing else — the evaluator still runs,
 * so a later `deny` rule still wins).
 */
export function createToolExecutor(
  handlers: ToolHandler[],
  ctx: ToolContext,
  memory?: ApprovalMemory,
): ToolExecutor {
  const byName = new Map<string, ToolHandler>(handlers.map((h) => [h.definition.name, h]));

  return async (name: string, input: unknown): Promise<ToolResult> => {
    const handler = byName.get(name);
    if (!handler) {
      return { output: `Unknown tool: ${name}`, isError: true };
    }

    const decision = ctx.permissions.check(name, input);
    if (decision.verdict === "deny") {
      return { output: `Permission denied: ${decision.rule ?? name}`, isError: true };
    }
    if (decision.verdict === "ask") {
      const requestApproval = ctx.requestApproval;
      // `ctx.cwd` is read here, at approval time, so the scope records the
      // directory the call would actually run in — not the one the session
      // started in.
      const scope = approvalScopeFor(name, input, decision, ctx.cwd);

      if (!memory?.has(scope)) {
        if (!requestApproval) {
          return {
            output:
              `Permission denied: ${decision.rule ?? name} requires interactive approval, ` +
              `which is unavailable in this non-interactive run.`,
            isError: true,
          };
        }

        const request: ApprovalRequest = { toolName: name, input, decision };
        let outcome: ApprovalDecision;
        try {
          outcome = await requestApproval(request);
        } catch (e) {
          // A broken approver must fail closed: the tool has not been approved.
          return denialFor(name, decision, {
            reason: `approval prompt failed: ${e instanceof Error ? e.message : String(e)}`,
          });
        }

        if (!outcome.granted) return denialFor(name, decision, outcome);
        if (outcome.remember === "session") memory?.remember(scope);
      }
    }

    return handler.run(input, ctx);
  };
}
