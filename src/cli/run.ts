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
import { startRepl } from "./repl.js";
import { loadPermissions, createEvaluator } from "../permissions/evaluator.js";
import type { PermissionEvaluator } from "../types.js";
import { discoverSkills } from "../context/skills.js";
import { discoverAgents } from "../context/agents.js";
import { loadClaudeMdChain, loadMemoryIndex, buildEnvInfo } from "../context/knowledge.js";
import { assembleContext } from "../context/assemble.js";
import { createBroker } from "../delegate/index.js";
import { appendUsage, summarize, formatUsageTable } from "../usage/ledger.js";
import { createSessionBudget } from "../usage/budget.js";
import {
  computeProjectHash,
  writeSessionHeader,
  appendTurnStart,
  appendTurnEnd,
  appendEvent,
  mostRecent,
} from "../session/store.js";
import type { AgentEvent, ResolvedModel, SessionRef, StopReason, TurnUsage } from "../types.js";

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
 * `--allow`, because a persisted deny is a standing decision and a CLI flag is
 * a convenience. `--dangerously-allow-all` is the one escape hatch, and it is
 * named to be uncomfortable to type.
 */
function applyCliPermissions(base: PermissionEvaluator, args: ParsedArgs): PermissionEvaluator {
  if (args.allowAll) {
    return {
      check: () => ({ verdict: "allow", rule: "--dangerously-allow-all" }),
      intersect(allowed: string[] | undefined) {
        // Even in allow-all mode, a child's tool grant must still narrow.
        if (!allowed) return this;
        const set = new Set(allowed);
        return {
          check: (tool: string) =>
            set.has(tool)
              ? { verdict: "allow" as const, rule: "--dangerously-allow-all" }
              : { verdict: "deny" as const, reason: `tool "${tool}" not granted to this sub-agent` },
          intersect: (next: string[] | undefined) => applyCliPermissions(base, args).intersect(next),
        };
      },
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

    try {
      warn(harness.warnings);
      if (args.allowAll) {
        process.stderr.write("braid: --dangerously-allow-all is active; no tool call will be gated.\n");
      }

      let model: ResolvedModel;
      try {
        model = selectCoordinator(harness.config, harness.models, {
          explicit: args.model,
          security: args.security,
        });
      } catch (e) {
        process.stderr.write(`braid: ${(e as Error).message}\n`);
        return 1;
      }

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

      const sessionId = randomUUID();
      const projectHash = computeProjectHash(args.cwd);

      const budget =
        model.engine === "openrouter"
          ? createSessionBudget({
              limitUsd: harness.config.openrouter.maxCostPerSessionUsd,
              dayLimitUsd: harness.config.openrouter.maxCostPerDayUsd,
              spentTodayUsd: (await summarize({ scope: "today", groupBy: "model", homeDir: home })).total.costUsd ?? 0,
            })
          : undefined;

      return await startRepl({
        harness,
        model,
        system,
        permissions,
        cwd: args.cwd,
        sessionId,
        projectHash,
        home,
        skills,
        budget,
        label: args.agent,
      });
    } finally {
      await harness.dispose();
    }
  }

  const permissions = applyCliPermissions(await loadPermissions(args.cwd, home), args);
  const harness = await buildHarness({ cwd: args.cwd, homeDir: home, permissions });

  try {
    warn(harness.warnings);
    if (args.allowAll) {
      process.stderr.write("braid: --dangerously-allow-all is active; no tool call will be gated.\n");
    }

    // Resolve the coordinator. Security sessions use a different coordinator
    // because Anthropic models decline security work (SPEC 6.7).
    let model: ResolvedModel;
    try {
      model = selectCoordinator(harness.config, harness.models, {
        explicit: args.model,
        security: args.security,
      });
    } catch (e) {
      process.stderr.write(`braid: ${(e as Error).message}\n`);
      return 1;
    }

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

    const sessionId = randomUUID();
    const projectHash = computeProjectHash(args.cwd);
    const ref: SessionRef = { sessionId, projectHash };

    const budget =
      model.engine === "openrouter"
        ? createSessionBudget({
            limitUsd: harness.config.openrouter.maxCostPerSessionUsd,
            dayLimitUsd: harness.config.openrouter.maxCostPerDayUsd,
            spentTodayUsd: (await summarize({ scope: "today", groupBy: "model", homeDir: home })).total.costUsd ?? 0,
          })
        : undefined;

    await writeSessionHeader({
      sessionId,
      projectHash,
      model: model.id,
      cwd: args.cwd,
      startedAt: now.toISOString(),
      label: args.agent,
      homeDir: home,
    });

    // Attach delegation before the first tool call: the broker needs the
    // session's ref, model, depth, and grant, none of which exist earlier.
    const { agents } = await discoverAgents(args.cwd, home);
    const toolDefs = harness.tools.map((t) => t.definition);
    const broker = createBroker({
      config: harness.config,
      models: harness.models,
      engines: harness.engines,
      agents,
      parent: { ref, model, depth: 0, tools: toolDefs, permissions, label: args.agent },
      context: { cwd: args.cwd, homeDir: home, now, skills, claudeMd: claudeMd.chain, memoryIndex: memory.content, env },
      budget,
      onUsage: (record) => void appendUsage(record, home),
    });
    const engine = harness.engines.get(model.engine);
    const session = await engine.startSession({
      model,
      system,
      tools: harness.tools.map((t) => t.definition),
      permissions,
      cwd: args.cwd,
      depth: 0,
      budget,
      label: args.agent,
    });

    // Attach the broker under the ENGINE's session id, not braid's: tool
    // contexts are keyed by whatever id the engine stamps on its invocations,
    // and the engine mints its own. Keying on braid's id silently yields an
    // unattached context, which the Delegate tool reports as "unavailable".
    harness.contexts.attachDelegate(session.ref.sessionId, broker.delegate);

    // Interrupt cleanly on Ctrl-C rather than leaving a half-written transcript.
    const onSigint = () => void session.interrupt();
    process.on("SIGINT", onSigint);

    const userInput = { type: "text" as const, text: args.prompt };
    await appendTurnStart(projectHash, sessionId, userInput, home);

    let finalText = "";
    let stop = "";
    const totals: TurnUsage = { tokensIn: 0, tokensOut: 0, tokensCached: 0, costUsd: 0 };
    let sawCost = false;
    const jsonEvents: AgentEvent[] = [];

    try {
      for await (const ev of session.send(userInput)) {
        await appendEvent(projectHash, sessionId, ev, home);
        if (args.outputFormat === "json") jsonEvents.push(ev);

        switch (ev.type) {
          case "text_delta":
            if (args.outputFormat === "text") process.stdout.write(ev.text);
            break;
          case "tool_call":
            if (args.outputFormat === "text") process.stderr.write(`\n· ${ev.name}\n`);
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
      await appendTurnEnd(projectHash, sessionId, (stop || "error") as StopReason, home);
      await session.dispose();
    }

    await appendUsage(
      {
        ts: new Date().toISOString(),
        sessionId,
        label: args.agent,
        engine: model.engine,
        model: model.id,
        tokensIn: totals.tokensIn,
        tokensOut: totals.tokensOut,
        tokensCached: totals.tokensCached,
        ...(sawCost ? { costUsd: totals.costUsd } : {}),
      },
      home,
    );

    if (args.outputFormat === "json") {
      process.stdout.write(
        JSON.stringify(
          { version, sessionId, model: model.id, engine: model.engine, stopReason: stop, text: finalText, usage: totals },
          null,
          2,
        ) + "\n",
      );
    } else {
      if (!finalText.endsWith("\n")) process.stdout.write("\n");
      const cost = sawCost ? ` · $${(totals.costUsd ?? 0).toFixed(4)}` : " · subscription";
      process.stderr.write(
        `\n[${model.alias} · ${totals.tokensIn} in / ${totals.tokensOut} out` +
          `${totals.tokensCached ? ` · ${totals.tokensCached} cached` : ""}${cost} · ${stop}]\n`,
      );
    }

    return stop === "end_turn" ? 0 : 1;
  } finally {
    await harness.dispose();
  }
}

/** Exposed for `braid -c`: resolve the most recent session for this project. */
export async function mostRecentSession(cwd: string, home = homedir()) {
  return mostRecent(computeProjectHash(cwd), home);
}

export type { Harness };
