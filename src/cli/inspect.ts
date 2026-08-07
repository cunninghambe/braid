/**
 * `braid inspect <sessionId>` — a session viewer (SPEC T2).
 *
 * Reads the three data sources a session touches — its transcript
 * (session/store.ts), the permission audit log (usage/audit.ts), and the
 * usage ledger (usage/ledger.ts) — and assembles one timeline: a header, the
 * per-turn user/assistant text and tool calls with each call's audit
 * verdict/rule/source/approval, the delegation edges (Delegate calls and the
 * child sessions they spawned), and session totals. Missing audit/ledger
 * files are tolerated (their sections are simply empty), matching how the
 * tolerant readers in usage/audit.ts and usage/ledger.ts already degrade.
 *
 * Assembly (`assembleInspection`) and rendering (`renderInspection`) are kept
 * separate and pure, so both are unit-testable without the CLI; `runInspect`
 * below is only arg plumbing and stdout, mirroring cli/audit.ts.
 */

import { homedir } from "node:os";

import { readTranscript, listSessions, type SessionHeaderRecord } from "../session/store.js";
import { readAudit, type AuditApproval, type AuditRecord, type AuditSource, type AuditVerdict } from "../usage/audit.js";
import { summarize } from "../usage/ledger.js";
import type { StopReason, UserInput } from "../types.js";
import type { ParsedArgs } from "./args.js";

// ─────────────────────────────────────────────────────────────────────────────
// Assembled shapes
// ─────────────────────────────────────────────────────────────────────────────

/** The parts of an audit record that make sense attached to a tool call. */
export interface AuditJoin {
  verdict: AuditVerdict;
  rule?: string;
  source: AuditSource;
  approval?: AuditApproval;
}

export interface InspectToolCall {
  /** Tool-call id from the transcript — matches a spawned child's `spawnedBy` for Delegate. */
  id: string;
  name: string;
  /** The concrete subject decided on, the same thing the audit log would show. */
  subject: string;
  /** The audit verdict joined for this call; undefined when none matched. */
  audit?: AuditJoin;
}

export interface InspectDelegation {
  /** Tool-call id in this session that spawned the child (the child's `spawnedBy`). */
  callId: string;
  /** Present when a child session links back to this call. */
  childSessionId?: string;
  label?: string;
  model?: string;
  prompt?: string;
  audit?: AuditJoin;
  /** 1-based index of the turn whose Delegate call this is; undefined when the
   *  call never appeared in this transcript (a child whose parent transcript
   *  was truncated or never recorded the call). */
  turn?: number;
}

export interface InspectTurn {
  index: number;
  prompt: string;
  assistant: string;
  toolCalls: InspectToolCall[];
  stopReason?: StopReason;
}

export interface Inspection {
  sessionId: string;
  header: SessionHeaderRecord | undefined;
  /** One entry per turn, oldest first. */
  turns: InspectTurn[];
  /** Delegation edges, in turn order (turn-less ones last). */
  delegations: InspectDelegation[];
  totals: {
    turns: number;
    toolCallCounts: { allow: number; ask: number; deny: number; unmatched: number };
    tokensIn: number;
    tokensOut: number;
    tokensCached: number;
    costUsd: number | undefined;
    hasSubscriptionUsage: boolean;
  };
}

export type InspectResult = { ok: true; inspection: Inspection } | { ok: false; message: string };

// ─────────────────────────────────────────────────────────────────────────────
// Assembly — transcript + audit + ledger into one Inspection
// ─────────────────────────────────────────────────────────────────────────────

/** Text is truncated before display; a full transcript can carry enormous prompts. */
const MAX_SEGMENT = 200;

function truncate(text: string, max: number = MAX_SEGMENT): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function promptText(input: UserInput): string {
  if ("text" in input) return input.text;
  return input.blocks.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");
}

/** The subject a caller would recognize for a tool call — what the audit log records. */
function toolCallSubject(name: string, input: unknown): string {
  if (input !== null && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if (typeof obj.command === "string") return obj.command;
    if (typeof obj.file_path === "string") return obj.file_path;
    if (typeof obj.path === "string") return obj.path;
    if (typeof obj.url === "string") return obj.url;
    if (typeof obj.prompt === "string") return obj.prompt;
  }
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

function toAuditJoin(record: AuditRecord): AuditJoin {
  return { verdict: record.verdict, rule: record.rule, source: record.source, approval: record.approval };
}

/** Child-session headers for this session, keyed by their `spawnedBy` tool-call id.
 *  The child's header is where the delegation edge lives (`parentSessionId` +
 *  `spawnedBy`), so we read it to link a Delegate call to its actual child. */
async function childHeadersByCall(
  sessionId: string,
  homeDir: string,
): Promise<Map<string, { sessionId: string; label?: string; model?: string }>> {
  const sessions = await listSessions(undefined, homeDir);
  const out = new Map<string, { sessionId: string; label?: string; model?: string }>();
  for (const entry of sessions) {
    if (entry.parentSessionId !== sessionId) continue;
    const records = await readTranscript(entry.sessionId, homeDir);
    const header = records[0];
    if (header === undefined || header.kind !== "header") continue;
    if (header.spawnedBy === undefined) continue;
    out.set(header.spawnedBy, { sessionId: header.sessionId, label: header.label, model: header.model });
  }
  return out;
}

async function knownSessionsHint(homeDir: string): Promise<string> {
  const known = await listSessions(undefined, homeDir);
  return known.length > 0
    ? ` Known sessions:\n${[...new Set(known.map((k) => k.sessionId))].sort().join("\n")}`
    : "";
}

function unknownSessionMessage(sessionId: string, homeDir: string): Promise<string> {
  return knownSessionsHint(homeDir).then((hint) => `no session found with id "${sessionId}".${hint}`);
}

/**
 * Assemble a session's full inspection from its transcript, audit log, and
 * ledger. Never throws: an unknown (or truncated, headerless) id comes back as
 * `{ok: false}` with a message listing the known ids, mirroring how `resume`
 * reports one. `homeDir` is injected for tests.
 */
export async function assembleInspection(sessionId: string, homeDir: string = homedir()): Promise<InspectResult> {
  const transcript = await readTranscript(sessionId, homeDir);
  const header = transcript[0];
  if (header === undefined || header.kind !== "header") {
    return { ok: false, message: await unknownSessionMessage(sessionId, homeDir) };
  }

  const auditRecords = (await readAudit({}, homeDir)).filter((r) => r.session === sessionId);
  const auditQueues = new Map<string, AuditRecord[]>();
  for (const record of auditRecords) {
    const queue = auditQueues.get(record.tool) ?? [];
    queue.push(record);
    auditQueues.set(record.tool, queue);
  }
  // Audit lines are append-only in call order, and a session's transcript
  // events are in the same order, so an in-order per-tool match is the right
  // join for repeated calls of the same tool.
  const nextAudit = (tool: string): AuditRecord | undefined => auditQueues.get(tool)?.shift();

  const turns: InspectTurn[] = [];
  const delegations: InspectDelegation[] = [];
  let current: InspectTurn | undefined;

  for (const record of transcript) {
    if (record.kind === "header") continue;
    if (record.kind === "turn_start") {
      turns.push({ index: turns.length + 1, prompt: promptText(record.input), assistant: "", toolCalls: [] });
      current = turns[turns.length - 1];
      continue;
    }
    if (record.kind === "turn_end") {
      if (current) current.stopReason = record.stopReason;
      continue;
    }
    if (current === undefined) continue;
    const event = record.event;
    switch (event.type) {
      case "text_delta":
        current.assistant += event.text;
        break;
      case "tool_call": {
        const audit = nextAudit(event.name);
        current.toolCalls.push({
          id: event.id,
          name: event.name,
          subject: toolCallSubject(event.name, event.input),
          ...(audit ? { audit: toAuditJoin(audit) } : {}),
        });
        if (event.name === "Delegate") {
          const input =
            event.input !== null && typeof event.input === "object"
              ? (event.input as Record<string, unknown>)
              : undefined;
          delegations.push({
            callId: event.id,
            turn: current.index,
            ...(typeof input?.prompt === "string" ? { prompt: input.prompt } : {}),
            ...(typeof input?.model === "string" ? { model: input.model } : {}),
            ...(typeof input?.label === "string" ? { label: input.label } : {}),
            ...(audit ? { audit: toAuditJoin(audit) } : {}),
          });
        }
        break;
      }
      case "tool_result":
      case "thinking_delta":
      case "usage":
      case "notice":
      case "done":
      case "error":
        // No effect on the timeline: results are implied by the calls they follow.
        break;
    }
  }

  // Attach the child-session side of each delegation edge, and surface any
  // child whose spawn call never made it into this transcript (truncated).
  const children = await childHeadersByCall(sessionId, homeDir);
  for (const [callId, child] of children) {
    const existing = delegations.find((d) => d.callId === callId);
    if (existing) {
      existing.childSessionId = child.sessionId;
      if (existing.label === undefined) existing.label = child.label;
      if (existing.model === undefined) existing.model = child.model;
    } else {
      delegations.push({ callId, childSessionId: child.sessionId, label: child.label, model: child.model });
    }
  }

  const toolCallCounts = { allow: 0, ask: 0, deny: 0, unmatched: 0 };
  for (const turn of turns) {
    for (const call of turn.toolCalls) {
      const verdict = call.audit?.verdict;
      if (verdict === "allow") toolCallCounts.allow += 1;
      else if (verdict === "ask") toolCallCounts.ask += 1;
      else if (verdict === "deny") toolCallCounts.deny += 1;
      else toolCallCounts.unmatched += 1;
    }
  }

  const usage = await summarize({ scope: "session", groupBy: "model", sessionId, homeDir });

  return {
    ok: true,
    inspection: {
      sessionId,
      header,
      turns,
      delegations: delegations.sort((a, b) => (a.turn ?? Number.MAX_SAFE_INTEGER) - (b.turn ?? Number.MAX_SAFE_INTEGER)),
      totals: {
        turns: turns.length,
        toolCallCounts,
        tokensIn: usage.total.tokensIn,
        tokensOut: usage.total.tokensOut,
        tokensCached: usage.total.tokensCached,
        costUsd: usage.total.costUsd,
        hasSubscriptionUsage: usage.total.hasSubscriptionUsage,
      },
    },
  };
}

/** A shallow copy limited to the last N turns (for `--last N`). Totals stay
 *  whole-session: the footer always describes everything the session did. */
export function sliceTurns(inspection: Inspection, last: number | undefined): Inspection {
  if (last === undefined) return inspection;
  return { ...inspection, turns: inspection.turns.slice(-last) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering — plain text, width-agnostic, no color
// ─────────────────────────────────────────────────────────────────────────────

function auditMeta(audit: AuditJoin | undefined): string {
  if (audit === undefined) return "";
  const parts = [audit.rule, `source: ${audit.source}`];
  if (audit.approval) parts.push(`approval: ${audit.approval}`);
  const joined = parts.filter((p) => p && p.length > 0).join(", ");
  return joined.length > 0 ? ` (${joined})` : "";
}

export function renderInspection(inspection: Inspection): string {
  const header = inspection.header;
  const lines: string[] = [];

  if (header) {
    lines.push(`session ${inspection.sessionId}`);
    lines.push(`model: ${header.model}`);
    if (header.label) lines.push(`label: ${header.label}`);
    lines.push(`project: ${header.cwd}`);
    lines.push(`started: ${header.startedAt}`);
    if (header.parentSessionId) {
      lines.push(`parent: ${header.parentSessionId}${header.spawnedBy ? ` (spawnedBy: ${header.spawnedBy})` : ""}`);
    }
  } else {
    lines.push(`session ${inspection.sessionId}`);
  }
  lines.push("");

  for (const turn of inspection.turns) {
    lines.push(`turn ${turn.index}: ${truncate(turn.prompt)}`);
    if (turn.assistant.length > 0) lines.push(`  -> ${truncate(turn.assistant)}`);
    for (const tool of turn.toolCalls) {
      lines.push(
        `  tool: ${tool.name} ${JSON.stringify(truncate(tool.subject))} [${tool.audit ? tool.audit.verdict : "unmatched"}]${auditMeta(tool.audit)}`,
      );
    }
    for (const delegation of inspection.delegations) {
      if (delegation.turn !== turn.index) continue;
      const child = delegation.childSessionId ? `child: ${delegation.childSessionId}` : "child: (none)";
      const details = [];
      if (delegation.label) details.push(`label: ${delegation.label}`);
      if (delegation.model) details.push(`model: ${delegation.model}`);
      if (delegation.prompt) details.push(`prompt: ${truncate(delegation.prompt)}`);
      const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
      lines.push(
        `  delegate: ${child}${suffix} [${delegation.audit ? delegation.audit.verdict : "unmatched"}]${auditMeta(delegation.audit)}`,
      );
    }
    lines.push("");
  }

  const counts = inspection.totals.toolCallCounts;
  const totalCalls = counts.allow + counts.ask + counts.deny + counts.unmatched;
  const cached = inspection.totals.tokensCached > 0 ? ` (${inspection.totals.tokensCached} cached)` : "";
  const cost =
    inspection.totals.costUsd !== undefined
      ? `$${inspection.totals.costUsd.toFixed(4)}`
      : inspection.totals.hasSubscriptionUsage
        ? "(subscription)"
        : "$0.00";

  lines.push("totals");
  lines.push(`  turns: ${inspection.totals.turns}`);
  lines.push(
    `  tool calls: ${totalCalls} (allow ${counts.allow}, ask ${counts.ask}, deny ${counts.deny}, unmatched ${counts.unmatched})`,
  );
  lines.push(`  delegated: ${inspection.delegations.length}`);
  lines.push(`  tokens: ${inspection.totals.tokensIn} in / ${inspection.totals.tokensOut} out${cached}`);
  lines.push(`  cost: ${cost}`);
  return lines.join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI shell — arg plumbing and stdout only
// ─────────────────────────────────────────────────────────────────────────────

export async function runInspect(args: ParsedArgs, homeDir: string = homedir()): Promise<number> {
  if (args.inspectId === undefined) {
    const hint = await knownSessionsHint(homeDir);
    process.stderr.write(`braid: inspect needs a session id: braid inspect <id>.${hint}\n`);
    return 1;
  }

  const result = await assembleInspection(args.inspectId, homeDir);
  if (!result.ok) {
    process.stderr.write(`braid: ${result.message}\n`);
    return 1;
  }

  const inspection = sliceTurns(result.inspection, args.inspectLast);
  if (args.outputFormat === "json") {
    process.stdout.write(JSON.stringify(inspection, null, 2) + "\n");
  } else {
    process.stdout.write(renderInspection(inspection) + "\n");
  }
  return 0;
}
