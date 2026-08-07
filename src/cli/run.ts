/**
 * Run pipeline.
 *
 * Wires the harness together and executes a command. Everything here is
 * composition and presentation — no business logic lives in the CLI.
 */

import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

import type { ParsedArgs } from "./args.js";
import { buildHarness, selectCoordinator, type Harness } from "./wire.js";
import { createOpenRouterEngine } from "../engines/index.js";
import {
  startRepl,
  formatBudgetLine,
  budgetSnapshotFromBudget,
  formatToolCallLine,
  formatToolResultLine,
} from "./repl.js";
import { loadPermissions, createEvaluator } from "../permissions/evaluator.js";
import type { PermissionEvaluator } from "../types.js";
import { discoverSkills } from "../context/skills.js";
import { discoverAgents } from "../context/agents.js";
import { loadClaudeMdChain, loadMemoryIndex, buildEnvInfo } from "../context/knowledge.js";
import { assembleContext } from "../context/assemble.js";
import { createBroker, type DelegateBroker, type ParentSession } from "../delegate/index.js";
import { appendUsage, summarize, formatUsageTable } from "../usage/ledger.js";
import { createSessionBudget } from "../usage/budget.js";
import type { ModelRegistry } from "../models/registry.js";
import {
  computeProjectHash,
  writeSessionHeader,
  appendTurnStart,
  appendTurnEnd,
  appendEvent,
  listSessions,
  readTranscript,
  rebuildMessages,
  type SessionHeaderRecord,
  type SessionListEntry,
} from "../session/store.js";
import type {
  AgentEvent,
  ApprovalFn,
  CostBudget,
  ResolvedModel,
  SessionOpts,
  SessionRef,
  StopReason,
  ToolDefinition,
  TurnUsage,
} from "../types.js";

function warn(warnings: string[]): void {
  for (const w of warnings) process.stderr.write(`braid: ${w}\n`);
}

/** Memory index lives alongside the user's Claude memory, not in braid's own state. */
function memoryDir(homeDir: string): string {
  return `${homeDir}/.claude/memory`;
}

/**
 * Apply CLI permission overrides on top of the settings-file evaluator.
 *
 * Precedence is deliberate: a `deny` rule in settings.json still wins over
 * `--allow` — and even over `--dangerously-allow-all` — because a persisted
 * deny is a standing decision and a CLI flag is a convenience for the run in
 * front of you, not a license to overwrite a rule the user wrote down on
 * purpose. The allow-all flag's escape hatch drops `allow`/`ask` friction; it
 * does not disarm `deny`.
 */
/**
 * The `--dangerously-allow-all` evaluator, at one level of narrowing.
 *
 * `granted === undefined` means "nothing dropped yet"; otherwise it is the set
 * this level may use. Each `intersect` intersects with what it already holds,
 * so the guarantee — a grant can only shrink — holds at any depth rather than
 * only on the first hop.
 *
 * `base` is the settings-file evaluator the flag overrides. It is consulted
 * first at every depth: a `deny` verdict there — including one that comes from
 * `grantedTools` narrowing inside base, which `base.intersect` carries forward
 * through the chain below — is a standing decision and wins over the flag's
 * own allow. Since base is threaded through each `intersect`, a deny written
 * down (or a sub-agent narrowing imposed) at any level keeps firing on every
 * check beneath it. Only an allow/ask verdict from base falls through to the
 * flag.
 */
function allowAllEvaluator(
  base: PermissionEvaluator,
  granted: ReadonlySet<string> | undefined,
  allowed: string[] | undefined,
): PermissionEvaluator {
  const next =
    allowed === undefined
      ? granted
      : granted === undefined
        ? new Set(allowed)
        : new Set(allowed.filter((t) => granted.has(t)));

  return {
    check: (tool: string, input: unknown) => {
      const fromBase = base.check(tool, input);
      if (fromBase.verdict === "deny") return fromBase; // a persisted deny is a decision, not friction
      if (next === undefined || next.has(tool)) {
        return { verdict: "allow", rule: "--dangerously-allow-all" };
      }
      return { verdict: "deny", reason: `tool "${tool}" not granted to this sub-agent` };
    },
    intersect: (further: string[] | undefined) =>
      allowAllEvaluator(base.intersect(further), next, further),
  };
}

export function applyCliPermissions(base: PermissionEvaluator, args: ParsedArgs): PermissionEvaluator {
  if (args.allowAll) {
    return {
      check: (tool: string, input: unknown) => {
        const fromBase = base.check(tool, input);
        if (fromBase.verdict === "deny") return fromBase; // a persisted deny is a decision, not friction
        return { verdict: "allow", rule: "--dangerously-allow-all" };
      },
      // Even in allow-all mode, a child's tool grant must only ever narrow.
      //
      // This has to compose across levels, not just one hop: the earlier
      // version re-derived each nested `intersect` from `base`, discarding the
      // set this level had already narrowed to, so a grandchild could ask for
      // a tool its parent had dropped and get it. Nothing exploited that today
      // only because the broker independently clamps a child's tools to the
      // parent's — but a permission object whose safety depends on a caller
      // remembering to clamp is not one. `allowAllEvaluator` carries the
      // narrowed set forward AND keeps consulting `base` for standing denies
      // at every depth (see its doc comment).
      intersect: (allowed: string[] | undefined) => allowAllEvaluator(base, undefined, allowed),
    };
  }

  if (args.allow.length === 0) return base;

  const extra = createEvaluator({ allow: args.allow, deny: [], ask: [] });
  return {
    check(tool: string, input: unknown) {
      const fromFile = base.check(tool, input);
      if (fromFile.verdict === "deny") return fromFile; // persisted deny wins
      const cli = extra.check(tool, input);
      return cli.verdict === "allow" ? cli : fromFile;
    },
    intersect(allowed: string[] | undefined) {
      return applyCliPermissions(base.intersect(allowed), args);
    },
  };
}

/**
 * Teach the OpenRouter engine to rehydrate a resumed conversation.
 *
 * `buildHarness` builds the OpenRouter engine with only `apiKeyEnv` and the
 * shared tool runtime. That left resume half-finished: `OpenRouterSession`
 * adopted `resumeFrom` as its own `SessionRef` — so `braid -c` appended to the
 * right transcript — but it had no way to read that transcript back, and so
 * started every resumed session from an empty message array. The file on disk
 * was continuous; the model's memory was not.
 *
 * `OpenRouterEngineDeps.loadHistory` is the seam that closes it, and
 * `session/store.ts`'s `rebuildMessages` is the implementation: it replays the
 * JSONL transcript into the same OpenAI-shaped array the engine sends, and
 * repairs any tool call whose result never reached disk (a Ctrl-C mid-tool, a
 * crash, a budget stop) — an assistant `tool_calls` entry with no matching
 * `role: "tool"` reply is a hard 400 from the provider, so that repair is what
 * makes an interrupted session resumable at all.
 *
 * The loader is *injected* rather than imported by the engine so `engines/`
 * keeps its no-sibling-imports rule — exactly why `runTool` is injected too.
 * It is applied by re-registering the engine here rather than by threading a
 * loader through `buildHarness`, which keeps the change inside the CLI.
 *
 * The resumed engine reuses `harness.runTool` — the very function
 * `buildHarness` wired with `{ homeDir, taintGating }` and its per-process
 * taint closure — NOT a fresh `createRunTool`. Building a fresh one was the
 * bug: it dropped the taint options (so `braid:taint-gate` never fired on a
 * resumed session) AND minted a second taint map (so a session that had
 * consumed untrusted content before `-c` came back untainted, silently
 * re-arming its destructive tools). Registering by id replaces the old
 * instance, and engine construction is cheap and side-effect free; the
 * replacement is that engine plus `loadHistory`. If `wire.ts` ever accepts
 * per-engine deps, this belongs there.
 *
 * Costs nothing on a fresh session: the engine only calls `loadHistory` when
 * `opts.resumeFrom` is set, and a failure to load is warned about and swallowed
 * rather than failing the run.
 */
export function enableOpenRouterResume(harness: Harness, home: string): void {
  harness.engines.register(
    createOpenRouterEngine({
      apiKeyEnv: harness.config.openrouter.apiKeyEnv,
      runTool: harness.runTool,
      loadHistory: (sessionId) => rebuildMessages(sessionId, home),
    }),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Session resume (`-c` / `--continue` / `resume <id>`)
// ─────────────────────────────────────────────────────────────────────────────

export type ResumeOutcome =
  | { kind: "none" }
  | { kind: "ok"; ref: SessionRef; header: SessionHeaderRecord }
  | { kind: "error"; message: string };

/**
 * The most recent session `-c` may adopt: a ROOT session, never a delegated
 * child.
 *
 * The broker files a child's transcript in the *parent's* project directory
 * (same cwd, therefore same project hash), stamped with `parentSessionId` and
 * the child's label. Plain recency would therefore let `-c` reopen a sub-agent
 * — adopting its identity, its label, and its `parentSessionId` for a new
 * top-level run, which mislabels every subsequent ledger row and grafts a
 * second root onto someone else's delegation tree. A child is resumable, but
 * only when the user names it explicitly with `braid resume <id>`.
 */
async function mostRecentRootSession(
  cwd: string,
  home: string,
): Promise<{ entry: SessionListEntry | undefined; childrenSkipped: number }> {
  const sessions = await listSessions(computeProjectHash(cwd), home);
  const entry = sessions.find((s) => s.parentSessionId === undefined);
  return { entry, childrenSkipped: sessions.length - (entry ? 1 : 0) };
}

/**
 * Resolve `-c`/`--continue`/`resume <id>` to a concrete session to append to.
 * Pure I/O over the transcript store — never throws; an unknown or missing
 * session comes back as `{kind: "error"}` with a message meant for the user,
 * not a crash.
 */
export async function resolveResume(args: ParsedArgs, home: string): Promise<ResumeOutcome> {
  if (args.resumeWithoutId) {
    // Opening a fresh session here would be the worst of both worlds: the user
    // asked to reopen something, and would get a brand-new id with no warning.
    return {
      kind: "error",
      message:
        '`braid resume` needs a session id: `braid resume <id>`. ' +
        "Use `braid -c` to continue this project's most recent session, or run `/resume` " +
        "inside the REPL to list the session ids recorded for this project.",
    };
  }

  if (args.resumeId) {
    const records = await readTranscript(args.resumeId, home);
    const header = records[0];
    if (!header || header.kind !== "header") {
      return { kind: "error", message: `no session found with id "${args.resumeId}"` };
    }
    const ref: SessionRef = { sessionId: header.sessionId, projectHash: header.projectHash };
    if (header.parentSessionId) ref.parentSessionId = header.parentSessionId;
    return { kind: "ok", ref, header };
  }

  if (args.continueSession) {
    const { entry, childrenSkipped } = await mostRecentRootSession(args.cwd, home);
    if (!entry) {
      return {
        kind: "error",
        message:
          childrenSkipped > 0
            ? `no previous top-level session found for ${args.cwd}. The ${childrenSkipped} transcript(s) ` +
              `recorded here all belong to delegated sub-agents; -c will not adopt one as a new top-level ` +
              `session. Name it explicitly with "braid resume <id>" if that is really what you want.`
            : `no previous session found for ${args.cwd}. Start one first, then use -c to continue it.`,
      };
    }
    const header: SessionHeaderRecord = {
      kind: "header",
      sessionId: entry.sessionId,
      projectHash: entry.projectHash,
      model: entry.model ?? "",
      cwd: entry.cwd ?? args.cwd,
      startedAt: entry.startedAt ?? new Date().toISOString(),
    };
    if (entry.parentSessionId) header.parentSessionId = entry.parentSessionId;
    if (entry.label) header.label = entry.label;
    const ref: SessionRef = { sessionId: entry.sessionId, projectHash: entry.projectHash };
    if (entry.parentSessionId) ref.parentSessionId = entry.parentSessionId;
    return { kind: "ok", ref, header };
  }

  return { kind: "none" };
}

/** Find a registered alias whose resolved id/alias/configuredId matches a
 *  transcript header's stored model string, so a resumed session defaults
 *  back to the same model rather than falling through to the coordinator. */
export function findRegisteredSelector(models: ModelRegistry, headerModelId: string): string | undefined {
  if (!headerModelId) return undefined;
  const match = models
    .list()
    .find((m) => m.id === headerModelId || m.alias === headerModelId || m.configuredId === headerModelId);
  return match?.alias;
}

/**
 * The notice shown when a resumed session's recorded model is no longer in the
 * registry and the run is about to continue on a different one.
 *
 * Silence here is genuinely dangerous: the fallback is the *default
 * coordinator*, which can be a different engine on a different billing model
 * entirely — an OpenRouter session quietly reopening on an Anthropic
 * coordinator, or the reverse. Name both models (and both engines) so the
 * switch is a decision the user made rather than one they discover in the
 * ledger. Returns `undefined` when nothing actually changed.
 */
export function resumeModelSwitchNotice(
  recordedModel: string,
  fallback: ResolvedModel,
): string | undefined {
  const recorded = recordedModel.trim();
  // An older transcript with no recorded model tells us nothing to warn about.
  if (recorded.length === 0) return undefined;
  if (recorded === fallback.id || recorded === fallback.alias || recorded === fallback.configuredId) {
    return undefined;
  }
  return (
    `this session was recorded on model "${recorded}", which is not in the model registry any more. ` +
    `Continuing it on "${fallback.alias}" (${fallback.engine}: ${fallback.id}) instead — a different ` +
    `model, and possibly a different engine and billing model. Pass -m <alias> to choose explicitly, ` +
    `or re-add "${recorded}" to braid.config.jsonc to resume on it.`
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Session identity
// ─────────────────────────────────────────────────────────────────────────────

export interface SessionIdentity {
  /** The id to file everything under. Final once `settle()` has run. */
  readonly sessionId: string;
  /** Freeze the id against the engine's live ref. Returns user-facing warnings. */
  settle(): string[];
}

/**
 * Reconcile the session id braid proposed with the one the engine actually uses.
 *
 * braid proposes an id — a fresh uuid, or the one it is resuming — and hands it
 * to the engine as `SessionOpts.sessionId`. An engine that cannot adopt it is
 * required by that contract to expose the id it really used on `session.ref`
 * before the first turn completes, and the Anthropic engine does exactly that:
 * it reconciles `ref.sessionId` to the id the Claude CLI reports on its
 * `system/init` message, which arrives *during* the first `send()`, not at
 * `startSession()`. `session.ref` is the engine's own live object, so reading
 * `.sessionId` after the first event sees that reconciliation.
 *
 * Getting this wrong is not cosmetic. It is the whole reason resume was broken:
 * braid filed the transcript under its own id, the CLI filed the conversation
 * under the engine's, and `braid resume` then fed the provider an id it had
 * never issued — restoring nothing, silently.
 *
 * On a FRESH session the engine's id wins: it is the one the provider knows, so
 * it is the one a later resume must present. On a RESUMED session braid's id
 * wins: records already exist under it, and chasing a mid-turn fork would split
 * one conversation across two transcript files, the second without a header.
 */
export function trackSessionIdentity(
  proposed: string,
  ref: SessionRef,
  resuming: boolean,
): SessionIdentity {
  let current = resuming ? proposed : ref.sessionId;
  let settled = false;

  return {
    get sessionId(): string {
      return current;
    },
    settle(): string[] {
      if (settled) return [];
      settled = true;
      const live = ref.sessionId;
      if (live === proposed) return [];

      if (resuming) {
        return [
          `the engine reported session id "${live}" while resuming "${proposed}"; braid is still ` +
            `appending to "${proposed}"'s transcript, so resume it again with \`braid resume ${proposed}\`.`,
        ];
      }

      current = live;
      return [
        `the engine did not adopt braid's session id — this session is "${live}", not "${proposed}". ` +
          `The transcript, the usage ledger and every delegation edge use "${live}", so that ` +
          `\`braid resume\` reaches the provider's own record of this conversation.`,
      ];
    },
  };
}

/**
 * Assemble the coordinator's `SessionOpts`.
 *
 * `sessionId` is the load-bearing field. Without it the engine mints an id of
 * its own, the provider files the conversation under that, and braid's
 * transcript header — written under the id braid minted — names a session the
 * provider has never heard of. `SessionOpts.sessionId` exists precisely to
 * close that gap; passing it is what makes the two ids reconcile at all.
 */
export function coordinatorSessionOpts(input: {
  model: ResolvedModel;
  system: string;
  tools: ToolDefinition[];
  permissions: PermissionEvaluator;
  cwd: string;
  sessionId: string;
  budget?: CostBudget;
  label?: string;
  resumeFrom?: SessionRef;
  /**
   * Only the REPL passes this. It reaches tools the ENGINE gates itself (the
   * Claude CLI's native tools), which never pass through the shared runtime
   * and so never see `ToolContext.requestApproval`. Headless runs pass nothing,
   * which is what keeps `ask` a deny there.
   */
  requestApproval?: ApprovalFn;
}): SessionOpts {
  const opts: SessionOpts = {
    model: input.model,
    system: input.system,
    tools: input.tools,
    permissions: input.permissions,
    cwd: input.cwd,
    depth: 0,
    sessionId: input.sessionId,
  };
  if (input.budget) opts.budget = input.budget;
  if (input.label !== undefined) opts.label = input.label;
  if (input.requestApproval) opts.requestApproval = input.requestApproval;
  // A copy, not the caller's object: engines adopt `resumeFrom` as their own
  // `ref` and may reconcile its `sessionId` in place. Handing over braid's own
  // record of what it asked to resume would let that rewrite happen behind our
  // back, and the divergence would become undetectable.
  if (input.resumeFrom) opts.resumeFrom = { ...input.resumeFrom };
  return opts;
}

interface PreparedSession {
  model: ResolvedModel;
  sessionId: string;
  projectHash: string;
  resumeFrom: SessionRef | undefined;
  label: string | undefined;
}

/**
 * Resolve resume state, then the coordinator model, then the session/project
 * ids that everything downstream (transcript, budget, delegation) keys off
 * of. Shared by both the headless and REPL branches of `cmdRun` so `-c` and
 * `resume <id>` behave identically in either mode.
 */
async function prepareSession(
  args: ParsedArgs,
  home: string,
  harness: Harness,
): Promise<{ ok: true; value: PreparedSession } | { ok: false; message: string }> {
  const resume = await resolveResume(args, home);
  if (resume.kind === "error") return { ok: false, message: resume.message };

  let explicitModel = args.model;
  /** Set when the resumed session's model could not be matched in the registry. */
  let unmatchedResumeModel: string | undefined;
  if (!explicitModel && resume.kind === "ok") {
    explicitModel = findRegisteredSelector(harness.models, resume.header.model);
    if (!explicitModel) unmatchedResumeModel = resume.header.model;
  }

  let model: ResolvedModel;
  try {
    model = selectCoordinator(harness.config, harness.models, { explicit: explicitModel, security: args.security });
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }

  // The fallback is only knowable once the coordinator has been selected, so
  // the warning is emitted here rather than at lookup time.
  if (unmatchedResumeModel !== undefined) {
    const notice = resumeModelSwitchNotice(unmatchedResumeModel, model);
    if (notice) warn([notice]);
  }

  const label = args.agent ?? (resume.kind === "ok" ? resume.header.label : undefined);

  if (resume.kind === "ok") {
    return {
      ok: true,
      value: { model, sessionId: resume.ref.sessionId, projectHash: resume.ref.projectHash, resumeFrom: resume.ref, label },
    };
  }

  return {
    ok: true,
    value: {
      model,
      sessionId: randomUUID(),
      projectHash: computeProjectHash(args.cwd),
      resumeFrom: undefined,
      label,
    },
  };
}

export async function dispatch(args: ParsedArgs, version: string): Promise<number> {
  const home = homedir();

  switch (args.command) {
    case "models":
      return cmdModels(args, home);
    case "skills":
      return cmdSkills(args, home);
    case "agents":
      return cmdAgents(args, home);
    case "usage":
      return cmdUsage(args, home);
    default:
      return cmdRun(args, home, version);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Inspection commands
// ─────────────────────────────────────────────────────────────────────────────

async function cmdModels(args: ParsedArgs, home: string): Promise<number> {
  const permissions = await loadPermissions(args.cwd, home);
  const harness = await buildHarness({ cwd: args.cwd, homeDir: home, permissions, withoutMcp: true });
  try {
    warn(harness.warnings);
    const models = harness.models.list();

    if (args.outputFormat === "json") {
      process.stdout.write(JSON.stringify(models, null, 2) + "\n");
      return 0;
    }

    const lines: string[] = [];
    for (const m of models) {
      const drift = m.drifted ? `  (drifted from ${m.configuredId})` : "";
      const ctx = m.contextLength ? `${Math.round(m.contextLength / 1000)}K ctx` : "ctx unknown";
      const price = m.pricing
        ? `$${(m.pricing.promptUsd * 1e6).toFixed(2)}/$${(m.pricing.completionUsd * 1e6).toFixed(2)} per M`
        : "subscription (flat)";
      lines.push(`${m.alias.padEnd(8)} ${m.engine.padEnd(11)} ${m.id}${drift}`);
      lines.push(`         ${ctx} · ${price}${m.role ? ` · role: ${m.role}` : ""}`);
      if (args.cards && m.card) {
        lines.push(`         ${m.card.replace(/\s+/g, " ").slice(0, 400)}`);
      }
      lines.push("");
    }
    process.stdout.write(lines.join("\n"));
    return 0;
  } finally {
    await harness.dispose();
  }
}

async function cmdSkills(args: ParsedArgs, home: string): Promise<number> {
  const { skills, warnings } = await discoverSkills(args.cwd, home);
  warn(warnings);

  if (args.target && args.target !== "list") {
    const found = skills.find((s) => s.name === args.target);
    if (!found) {
      process.stderr.write(`braid: no skill named "${args.target}"\n`);
      return 1;
    }
    const { loadSkillBody } = await import("../context/skills.js");
    process.stdout.write(await loadSkillBody(found));
    return 0;
  }

  if (args.outputFormat === "json") {
    process.stdout.write(JSON.stringify(skills, null, 2) + "\n");
    return 0;
  }

  const bySource = new Map<string, number>();
  for (const s of skills) bySource.set(s.source, (bySource.get(s.source) ?? 0) + 1);
  const counts = [...bySource].map(([k, v]) => `${v} ${k}`).join(", ");
  process.stdout.write(`${skills.length} skills (${counts})\n\n`);
  for (const s of skills) {
    process.stdout.write(`  ${s.name}\n      ${s.description.replace(/\s+/g, " ").slice(0, 140)}\n`);
  }
  return 0;
}

async function cmdAgents(args: ParsedArgs, home: string): Promise<number> {
  const { agents, warnings } = await discoverAgents(args.cwd, home);
  warn(warnings);
  if (args.outputFormat === "json") {
    process.stdout.write(JSON.stringify(agents, null, 2) + "\n");
    return 0;
  }
  if (agents.length === 0) {
    process.stdout.write("No agents found (looked in .claude/agents, ~/.claude/agents, ~/.braid/agents)\n");
    return 0;
  }
  for (const a of agents) {
    process.stdout.write(`  ${a.name.padEnd(20)} ${a.model ?? "inherit"}\n      ${a.description}\n`);
  }
  return 0;
}

async function cmdUsage(args: ParsedArgs, home: string): Promise<number> {
  const result = await summarize({ scope: args.scope, groupBy: args.groupBy, homeDir: home });
  if (args.outputFormat === "json") {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(formatUsageTable(result) + "\n");
  return 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// The run command
// ─────────────────────────────────────────────────────────────────────────────

async function cmdRun(args: ParsedArgs, home: string, version: string): Promise<number> {
  if (!args.prompt) {
    // Interactive REPL: assemble the exact same pieces the headless path
    // below builds (permissions, harness, coordinator model, system context,
    // session ids, budget), then hand off to startRepl for the multi-turn
    // loop. harness.dispose() still runs in this function's own finally.
    const permissions = applyCliPermissions(await loadPermissions(args.cwd, home), args);
    const harness = await buildHarness({ cwd: args.cwd, homeDir: home, permissions });
    enableOpenRouterResume(harness, home);

    try {
      warn(harness.warnings);
      if (args.allowAll) {
        process.stderr.write("braid: --dangerously-allow-all is active; permission checks are skipped except written-down deny rules.\n");
      }

      const prepared = await prepareSession(args, home, harness);
      if (!prepared.ok) {
        process.stderr.write(`braid: ${prepared.message}\n`);
        return 1;
      }
      const { model, sessionId, projectHash, resumeFrom, label } = prepared.value;

      const now = new Date();
      const [{ skills, warnings: skillWarnings }, claudeMd, memory, env] = await Promise.all([
        discoverSkills(args.cwd, home),
        loadClaudeMdChain(args.cwd, home),
        loadMemoryIndex(memoryDir(home)),
        buildEnvInfo(args.cwd, now),
      ]);
      warn(skillWarnings);

      const maxDepth = harness.config.delegation.maxDepth;
      const system = assembleContext({
        cwd: args.cwd,
        homeDir: home,
        now,
        skills,
        models: harness.models.list(),
        depth: 0,
        maxDepth,
        claudeMd: claudeMd.chain,
        memoryIndex: memory.content,
        env,
      });

      const budget =
        model.engine === "openrouter"
          ? createSessionBudget({
              limitUsd: harness.config.openrouter.maxCostPerSessionUsd,
              dayLimitUsd: harness.config.openrouter.maxCostPerDayUsd,
              spentTodayUsd: (await summarize({ scope: "today", groupBy: "model", homeDir: home })).total.costUsd ?? 0,
            })
          : undefined;

      // NOTE: `startRepl` opens its own transcript and builds its own
      // `SessionOpts`, so the session-id reconciliation the headless path below
      // performs (see `trackSessionIdentity`) does not apply to it. The REPL
      // will file its transcript under this id whatever the engine does with
      // it; fixing that belongs in repl.ts, which must pass `sessionId` through
      // to `startSession` and settle the id the same way.
      // The REPL builds its own session, so it gets a factory rather than a
      // broker: `parent.ref` cannot exist until `startSession` returns. Without
      // this a REPL session could not delegate at all — the broker was only
      // ever constructed on the headless path.
      const { agents: replAgents } = await discoverAgents(args.cwd, home);
      const makeBroker = (parent: ParentSession): DelegateBroker =>
        createBroker({
          config: harness.config,
          models: harness.models,
          engines: harness.engines,
          agents: replAgents,
          parent,
          context: {
            cwd: args.cwd,
            homeDir: home,
            now,
            skills,
            claudeMd: claudeMd.chain,
            memoryIndex: memory.content,
            env,
          },
          ...(budget ? { budget } : {}),
          onUsage: (record) => void appendUsage(record, home),
          attachDelegate: (id, delegate) => harness.contexts.attachDelegate(id, delegate),
          // Lest a child's registry entry outlive it: the store is keyed by
          // session id and the broker knows when each child settles.
          forgetDelegate: (id) => harness.contexts.forget(id),
          // The native Claude→Claude route (SPEC §6.7 optimization): lets the
          // broker arm an SDK agents definition on the PARENT Anthropic
          // session, carrying exactly the broker's intersected grant, instead
          // of starting a fresh child session. Only foreground Anthropic→
          // Anthropic delegations with no budget slice or expect-schema take
          // it; everything else uses the broker path unchanged.
          nativeAgents: (sessionId, name, def) => {
            const host = harness.engines.get("anthropic") as unknown as {
              registerNativeAgentForSession?: (id: string, n: string, d: typeof def) => void;
            };
            host.registerNativeAgentForSession?.(sessionId, name, def);
          },
        });

      return await startRepl({
        harness,
        model,
        system,
        permissions,
        cwd: args.cwd,
        sessionId,
        projectHash,
        makeBroker,
        home,
        skills,
        budget,
        label,
        resumeFrom,
      });
    } finally {
      await harness.dispose();
    }
  }

  const permissions = applyCliPermissions(await loadPermissions(args.cwd, home), args);
  const harness = await buildHarness({ cwd: args.cwd, homeDir: home, permissions });
  enableOpenRouterResume(harness, home);

  try {
    warn(harness.warnings);
    if (args.allowAll) {
      process.stderr.write("braid: --dangerously-allow-all is active; permission checks are skipped except written-down deny rules.\n");
    }

    const prepared = await prepareSession(args, home, harness);
    if (!prepared.ok) {
      process.stderr.write(`braid: ${prepared.message}\n`);
      return 1;
    }
    const { model, sessionId, projectHash, resumeFrom, label } = prepared.value;
    const isResuming = resumeFrom !== undefined;

    // Assemble context once. It is the session's byte-stable cache prefix, so
    // `now` is captured here and never re-read mid-session.
    const now = new Date();
    const [{ skills, warnings: skillWarnings }, claudeMd, memory, env] = await Promise.all([
      discoverSkills(args.cwd, home),
      loadClaudeMdChain(args.cwd, home),
      loadMemoryIndex(memoryDir(home)),
      buildEnvInfo(args.cwd, now),
    ]);
    warn(skillWarnings);

    const maxDepth = harness.config.delegation.maxDepth;
    const system = assembleContext({
      cwd: args.cwd,
      homeDir: home,
      now,
      skills,
      models: harness.models.list(),
      depth: 0,
      maxDepth,
      claudeMd: claudeMd.chain,
      memoryIndex: memory.content,
      env,
    });

    const budget =
      model.engine === "openrouter"
        ? createSessionBudget({
            limitUsd: harness.config.openrouter.maxCostPerSessionUsd,
            dayLimitUsd: harness.config.openrouter.maxCostPerDayUsd,
            spentTodayUsd: (await summarize({ scope: "today", groupBy: "model", homeDir: home })).total.costUsd ?? 0,
          })
        : undefined;

    // The session starts BEFORE anything is written to disk. Braid proposes an
    // id (`sessionId`); the engine either adopts it or reports the one it
    // really used on `session.ref` — see `trackSessionIdentity`. Writing the
    // header first is what filed Anthropic transcripts under an id the Claude
    // CLI had never seen.
    const engine = harness.engines.get(model.engine);
    const session = await engine.startSession(
      coordinatorSessionOpts({
        model,
        system,
        tools: harness.tools.map((t) => t.definition),
        permissions,
        cwd: args.cwd,
        sessionId,
        budget,
        label,
        resumeFrom,
      }),
    );

    const identity = trackSessionIdentity(sessionId, session.ref, isResuming);

    // The broker's parent ref carries the id children record as their
    // `parentSessionId`, so it must be the same id the parent's transcript is
    // filed under — otherwise every delegation edge points at a file that does
    // not exist. It is a live object updated when the id settles; the broker
    // reads it when a child spawns, which is strictly later.
    const parentRef: SessionRef = { sessionId: identity.sessionId, projectHash };

    // Attach delegation before the first tool call: the broker needs the
    // session's ref, model, depth, and grant, none of which exist earlier.
    const { agents } = await discoverAgents(args.cwd, home);
    const toolDefs = harness.tools.map((t) => t.definition);
    const broker = createBroker({
      config: harness.config,
      models: harness.models,
      engines: harness.engines,
      agents,
      parent: { ref: parentRef, model, depth: 0, tools: toolDefs, permissions, label },
      context: { cwd: args.cwd, homeDir: home, now, skills, claudeMd: claudeMd.chain, memoryIndex: memory.content, env },
      budget,
      onUsage: (record) => void appendUsage(record, home),
      // Lets the broker register a broker for each child it spawns, so a child
      // can delegate too. Without it `delegation.maxDepth` is capped at 1 in
      // practice regardless of its configured value.
      attachDelegate: (id, delegate) => harness.contexts.attachDelegate(id, delegate),
      // A child's store entry (broker registration, cached cwd, remembered
      // approvals) must not outlive the child; called the moment it settles.
      forgetDelegate: (id) => harness.contexts.forget(id),
      // The native Claude→Claude route (SPEC §6.7 optimization): lets the
      // broker arm an SDK agents definition on the PARENT Anthropic
      // session, carrying exactly the broker's intersected grant, instead
      // of starting a fresh child session. Only foreground Anthropic→
      // Anthropic delegations with no budget slice or expect-schema take
      // it; everything else uses the broker path unchanged.
      nativeAgents: (sessionId, name, def) => {
        const host = harness.engines.get("anthropic") as unknown as {
          registerNativeAgentForSession?: (id: string, n: string, d: typeof def) => void;
        };
        host.registerNativeAgentForSession?.(sessionId, name, def);
      },
    });

    // Attach the broker under the ENGINE's session id, not braid's: tool
    // contexts are keyed by whatever id the engine stamps on its invocations.
    harness.contexts.attachDelegate(session.ref.sessionId, broker.delegate);

    // Interrupt cleanly on Ctrl-C rather than leaving a half-written transcript.
    const onSigint = () => void session.interrupt();
    process.on("SIGINT", onSigint);

    const userInput = { type: "text" as const, text: args.prompt };

    let opened = false;
    /**
     * Open the transcript, once, at the first moment the engine's id can no
     * longer change: the first event of the first turn, by which point the
     * Anthropic engine has already consumed the CLI's `system/init` message.
     * Everything on disk — header, turns, events, ledger, delegation edges —
     * is keyed off what this settles.
     */
    const openTranscript = async (): Promise<void> => {
      if (opened) return;
      opened = true;
      warn(identity.settle());
      parentRef.sessionId = identity.sessionId;
      // Re-attach in case the engine reconciled its own id mid-turn: tool
      // contexts are keyed by the id the engine stamps on invocations.
      harness.contexts.attachDelegate(session.ref.sessionId, broker.delegate);
      // On resume the header is already the first line of this transcript;
      // writing it again would duplicate it.
      if (!isResuming) {
        await writeSessionHeader({
          sessionId: identity.sessionId,
          projectHash,
          model: model.id,
          cwd: args.cwd,
          startedAt: now.toISOString(),
          label,
          homeDir: home,
        });
      }
      await appendTurnStart(projectHash, identity.sessionId, userInput, home);
    };

    let finalText = "";
    let stop = "";
    const totals: TurnUsage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, costUsd: 0 };
    let sawCost = false;
    /** The last `●` line printed with no `⎿` line under it yet — see the
     *  `tool_result` case. */
    let announcedToolCallId: string | undefined;
    const jsonEvents: AgentEvent[] = [];

    try {
      for await (const ev of session.send(userInput)) {
        await openTranscript();
        await appendEvent(projectHash, identity.sessionId, ev, home);
        if (args.outputFormat === "json") jsonEvents.push(ev);

        switch (ev.type) {
          case "text_delta":
            if (args.outputFormat === "text") process.stdout.write(ev.text);
            break;
          case "tool_call":
            // Same rendering the REPL uses — name plus a one-line argument
            // summary, with a collapsed result line below. ANSI only when
            // stderr is a terminal; a piped stderr gets the plain form.
            if (args.outputFormat === "text") {
              announcedToolCallId = ev.id;
              process.stderr.write(`\n${formatToolCallLine(ev.name, ev.input, Boolean(process.stderr.isTTY))}\n`);
            }
            break;
          case "tool_result":
            if (args.outputFormat === "text") {
              // A result names its tool unless its call line is the one
              // directly above — the parallel-batch case, where position lies.
              // Tracked here as well as in the REPL because both paths render
              // the same two lines and a fix to one that skipped the other
              // would leave headless runs mispairing results silently.
              const unclaimed = announcedToolCallId;
              announcedToolCallId = undefined;
              process.stderr.write(
                `${formatToolResultLine(ev.output, ev.isError, Boolean(process.stderr.isTTY), ev.id === unclaimed ? undefined : ev.name)}\n`,
              );
            }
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
            process.stderr.write(`braid: ${ev.error.code}: ${ev.error.message}\n`);
            break;
          case "done":
            finalText = ev.text;
            stop = ev.stopReason;
            break;
        }
      }
    } finally {
      process.off("SIGINT", onSigint);
      // A turn that produced no event at all still gets a transcript: the
      // header and the prompt are the record that this run happened.
      await openTranscript();
      await appendTurnEnd(projectHash, identity.sessionId, (stop || "error") as StopReason, home);
      await session.dispose();
    }

    await appendUsage(
      {
        ts: new Date().toISOString(),
        sessionId: identity.sessionId,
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

    const budgetLine = formatBudgetLine(budgetSnapshotFromBudget(budget));

    if (args.outputFormat === "json") {
      process.stdout.write(
        JSON.stringify(
          {
            version,
            sessionId: identity.sessionId,
            model: model.id,
            engine: model.engine,
            stopReason: stop,
            text: finalText,
            usage: totals,
            budget: budgetLine,
          },
          null,
          2,
        ) + "\n",
      );
    } else {
      if (!finalText.endsWith("\n")) process.stdout.write("\n");
      // On a subscription turn the per-turn cost and the budget line say the
      // same thing ("subscription"); printing both reads as a bug. Metered
      // turns keep both because they carry different information: what this
      // turn cost, and how much of the cap is left.
      const cost = sawCost ? ` · $${(totals.costUsd ?? 0).toFixed(4)}` : "";
      const budgetPart = budgetLine ? ` · ${budgetLine}` : "";
      process.stderr.write(
        `\n[${model.alias} · ${totals.tokensIn} in / ${totals.tokensOut} out` +
          `${totals.tokensCached ? ` · ${totals.tokensCached} cached` : ""}${cost}${budgetPart} · ${stop}]\n`,
      );
    }

    return stop === "end_turn" ? 0 : 1;
  } finally {
    await harness.dispose();
  }
}

/** Exposed for `braid -c`: the most recent ROOT session for this project.
 *  Delegated sub-agents are skipped for the reasons in `mostRecentRootSession`. */
export async function mostRecentSession(cwd: string, home = homedir()) {
  return (await mostRecentRootSession(cwd, home)).entry;
}

export type { Harness };
