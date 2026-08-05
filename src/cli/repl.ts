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

import { createInterface } from "node:readline/promises";

import type {
  PermissionEvaluator,
  ResolvedModel,
  SessionRef,
  SkillMeta,
  StopReason,
  TurnUsage,
} from "../types.js";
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
}

const HELP_TEXT = `Slash commands:
  /help            Show this help
  /exit, /quit     Leave the REPL
  /usage           Per-model usage table for this session
  /skills          List discovered skills
  /model           Show the current coordinator model
  /resume          List recent sessions for this project

Ctrl-C during a reply interrupts that turn and returns to the prompt.
Ctrl-C at an empty prompt, or Ctrl-D, exits.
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

/** Mirrors cmdRun's non-`end_turn` handling: name what happened rather than silently reprompting. */
function describeStopReason(reason: StopReason): string | undefined {
  switch (reason) {
    case "end_turn":
      return undefined;
    case "max_tokens":
      return "stopped: hit the model's max output tokens for this turn.";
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

function formatStatusLine(
  model: ResolvedModel,
  totals: TurnUsage,
  sawCost: boolean,
  budget: SessionBudget | undefined,
): string {
  const cached = totals.tokensCached > 0 ? ` · ${totals.tokensCached} cached` : "";
  const cost = sawCost ? `$${(totals.costUsd ?? 0).toFixed(4)}` : "subscription";
  const budgetLine = formatBudgetLine(budgetSnapshotFromBudget(budget));
  return `[${model.alias} · ${totals.tokensIn} in / ${totals.tokensOut} out${cached} · ${cost} · ${budgetLine}]`;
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
// Slash commands
// ─────────────────────────────────────────────────────────────────────────────

type SlashResult = "continue" | "exit";

async function handleSlashCommand(line: string, options: ReplOptions): Promise<SlashResult> {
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
        sessionId: options.sessionId,
        groupBy: "model",
        homeDir: options.home,
      });
      process.stdout.write(formatUsageTable(result) + "\n");
      return "continue";
    }

    case "/skills":
      process.stdout.write(formatSkillsList(options.skills));
      return "continue";

    case "/model":
      process.stdout.write(formatModelLine(options.model) + "\n");
      return "continue";

    case "/resume": {
      const entries = await listSessions(options.projectHash, options.home);
      process.stdout.write(formatResumeList(entries, options.sessionId));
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
  const { harness, model, permissions, cwd, sessionId, projectHash, home, budget, label, resumeFrom } = options;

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

  const engine = harness.engines.get(model.engine);
  const session = await engine.startSession({
    model,
    system: options.system,
    tools: harness.tools.map((t) => t.definition),
    permissions,
    cwd,
    depth: 0,
    budget,
    label,
    resumeFrom,
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });

  let turnActive = false;
  let exiting = false;

  const onSigint = (): void => {
    if (turnActive) {
      process.stdout.write("\n^C — interrupting…\n");
      void session.interrupt();
      return;
    }
    exiting = true;
    process.stdout.write("\n");
    rl.close();
  };
  rl.on("SIGINT", onSigint);

  process.stdout.write(
    `braid — ${formatModelLine(model)}\n` +
      `cwd: ${cwd}\n` +
      `session: ${sessionId}${resumeFrom ? " (resumed)" : ""}\n` +
      `Type /help for commands, Ctrl-C to interrupt a reply, Ctrl-D to exit.\n\n`,
  );

  try {
    rl.prompt();
    for await (const rawLine of rl) {
      const line = rawLine.trim();

      if (line.length === 0) {
        rl.prompt();
        continue;
      }

      if (line.startsWith("/")) {
        const result = await handleSlashCommand(line, options);
        if (result === "exit") {
          exiting = true;
          break;
        }
        rl.prompt();
        continue;
      }

      turnActive = true;
      process.stdout.write("\n");

      const userInput = { type: "text" as const, text: line };
      await appendTurnStart(projectHash, sessionId, userInput, home);

      let stop: StopReason | "" = "";
      let sawCost = false;
      const totals: TurnUsage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, costUsd: 0 };

      try {
        for await (const ev of session.send(userInput)) {
          await appendEvent(projectHash, sessionId, ev, home);

          switch (ev.type) {
            case "text_delta":
              process.stdout.write(ev.text);
              break;
            case "thinking_delta":
              process.stderr.write(`\x1b[2m${ev.text}\x1b[0m`);
              break;
            case "tool_call":
              process.stderr.write(`\n· ${ev.name}\n`);
              break;
            case "notice":
              process.stderr.write(`braid: ${ev.message}\n`);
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
              process.stderr.write(`\nbraid: ${ev.error.code}: ${ev.error.message}\n`);
              break;
            case "done":
              stop = ev.stopReason;
              break;
          }
        }
      } finally {
        turnActive = false;
        await appendTurnEnd(projectHash, sessionId, (stop || "error") as StopReason, home);
      }

      await appendUsage(
        {
          ts: new Date().toISOString(),
          sessionId,
          label,
          engine: model.engine,
          model: model.id,
          tokensIn: totals.tokensIn,
          tokensOut: totals.tokensOut,
          tokensCached: totals.tokensCached,
          ...(sawCost ? { costUsd: totals.costUsd } : {}),
        },
        home,
      );

      process.stdout.write("\n");
      if (stop) {
        const why = describeStopReason(stop);
        if (why) process.stderr.write(`${why}\n`);
      }
      process.stderr.write(`${formatStatusLine(model, totals, sawCost, budget)}\n`);

      if (exiting) break;
      rl.prompt();
    }
  } finally {
    rl.off("SIGINT", onSigint);
    rl.close();
    await session.dispose();
  }

  return 0;
}
