/**
 * Tests for the CLI's deferred pieces: session-resume arg parsing/resolution
 * and the budget status-line formatting.
 *
 * Kept narrow on purpose — `run.ts` and `repl.ts` are composition, not logic,
 * so most of what's worth unit-testing here is the pure formatting helpers
 * and the transcript-backed `resolveResume` lookup, without spinning up a
 * real engine/session.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseArgs } from "./args.js";
import {
  applyCliPermissions,
  coordinatorSessionOpts,
  enableOpenRouterResume,
  findRegisteredSelector,
  resolveResume,
  resumeModelSwitchNotice,
  trackSessionIdentity,
} from "./run.js";
import { createEvaluator } from "../permissions/evaluator.js";
import {
  budgetSnapshotFromBudget,
  createLineReader,
  formatApprovalPrompt,
  formatBudgetLine,
  parseApprovalAnswer,
  renderApprovalValue,
  summarizeApprovalInput,
  type BudgetSnapshot,
} from "./repl.js";
import { ToolContextStore, buildHarness, createRunTool } from "./wire.js";
import { approvalScopeFor } from "../tools/index.js";
import type { ToolInvocation } from "../engines/index.js";
import { computeProjectHash, writeSessionHeader } from "../session/store.js";
import type { ModelRegistry } from "../models/registry.js";
import type { SessionBudget } from "../usage/budget.js";
import type {
  AgentEvent,
  ApprovalDecision,
  ApprovalRequest,
  PermissionEvaluator,
  ResolvedModel,
  SessionOpts,
  SessionRef,
  ToolHandler,
} from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Fakes
// ─────────────────────────────────────────────────────────────────────────────

function fakeModel(overrides: Partial<ResolvedModel> & { alias: string }): ResolvedModel {
  return {
    engine: "openrouter",
    id: overrides.alias,
    configuredId: overrides.id ?? overrides.alias,
    params: {},
    ...overrides,
  };
}

function fakeRegistry(models: ResolvedModel[]): ModelRegistry {
  return {
    warnings: [],
    list: () => models,
    resolve: (selector: string) => {
      const found = models.find((m) => m.alias === selector);
      if (!found) throw new Error(`unknown model "${selector}"`);
      return found;
    },
  };
}

const allowAll: PermissionEvaluator = {
  check: () => ({ verdict: "allow" as const }),
  intersect: () => allowAll,
};

// ─────────────────────────────────────────────────────────────────────────────
// Arg parsing: -c / --continue / resume <id>
// ─────────────────────────────────────────────────────────────────────────────

describe("parseArgs: session resume flags", () => {
  it("-c sets continueSession", () => {
    const args = parseArgs(["-c"], "/proj");
    expect(args.continueSession).toBe(true);
    expect(args.resumeId).toBeUndefined();
    expect(args.command).toBe("run");
  });

  it("--continue sets continueSession", () => {
    const args = parseArgs(["--continue"], "/proj");
    expect(args.continueSession).toBe(true);
  });

  it("-c combines with a prompt and a model flag", () => {
    const args = parseArgs(["-c", "-m", "flash", "-p", "keep going"], "/proj");
    expect(args.continueSession).toBe(true);
    expect(args.model).toBe("flash");
    expect(args.prompt).toBe("keep going");
  });

  it("`resume <id>` sets resumeId and routes to the run command", () => {
    const args = parseArgs(["resume", "abc-123"], "/proj");
    expect(args.command).toBe("run");
    expect(args.resumeId).toBe("abc-123");
    expect(args.continueSession).toBe(false);
    expect(args.resumeWithoutId).toBe(false);
  });

  it("`resume` with no id is recorded as a request, not as an absent one", () => {
    // It must NOT look identical to a plain run: falling through to a fresh
    // session would silently ignore what the user asked for.
    const args = parseArgs(["resume"], "/proj");
    expect(args.command).toBe("run");
    expect(args.resumeId).toBeUndefined();
    expect(args.resumeWithoutId).toBe(true);
  });

  it("`resume` with no id but with a prompt is still an idless resume", () => {
    const args = parseArgs(["resume", "-p", "keep going"], "/proj");
    expect(args.resumeWithoutId).toBe(true);
    expect(args.resumeId).toBeUndefined();
    expect(args.prompt).toBe("keep going");
  });

  it("plain run (no -c, no resume) leaves every resume field unset", () => {
    const args = parseArgs(["-p", "hello"], "/proj");
    expect(args.continueSession).toBe(false);
    expect(args.resumeId).toBeUndefined();
    expect(args.resumeWithoutId).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// resolveResume: transcript-backed lookup
// ─────────────────────────────────────────────────────────────────────────────

describe("resolveResume", () => {
  let home: string;
  const cwd = "C:\\fake\\project";
  const projectHash = computeProjectHash(cwd);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "braid-cli-resume-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("returns {kind: 'none'} when neither -c nor resume <id> was requested", async () => {
    const args = parseArgs(["-p", "hi"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("none");
  });

  it("errors with a clear message for an unknown resume <id>", async () => {
    const args = parseArgs(["resume", "does-not-exist"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.message).toContain("does-not-exist");
      expect(outcome.message).toMatch(/no session found/i);
    }
  });

  it("errors with a clear message for -c when the project has no prior session", async () => {
    const args = parseArgs(["-c", "-p", "hi"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.message).toMatch(/no previous session/i);
    }
  });

  it("resolves resume <id> to the session's ref and header when it exists", async () => {
    await writeSessionHeader({
      sessionId: "session-xyz",
      projectHash,
      model: "deepseek/deepseek-v4-flash",
      cwd,
      label: "test-writer",
      startedAt: "2026-08-01T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["resume", "session-xyz"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.ref).toEqual({ sessionId: "session-xyz", projectHash });
      expect(outcome.header.model).toBe("deepseek/deepseek-v4-flash");
      expect(outcome.header.label).toBe("test-writer");
    }
  });

  it("-c resolves the most recently modified session for this project", async () => {
    await writeSessionHeader({
      sessionId: "session-older",
      projectHash,
      model: "flash",
      cwd,
      startedAt: "2026-08-01T00:00:00.000Z",
      homeDir: home,
    });
    // A small delay ensures a distinguishable mtime for "most recent".
    await new Promise((resolve) => setTimeout(resolve, 10));
    await writeSessionHeader({
      sessionId: "session-newer",
      projectHash,
      model: "flash",
      cwd,
      startedAt: "2026-08-02T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["-c", "-p", "hi"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.ref.sessionId).toBe("session-newer");
    }
  });

  it("errors — never opens a new session — when `resume` is given no id", async () => {
    const args = parseArgs(["resume"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.message).toContain("braid resume <id>");
      expect(outcome.message).toContain("-c");
    }
  });

  it("still errors for an idless `resume` even when this project has sessions to pick from", async () => {
    // The tempting-but-wrong fallback is "resume the most recent one". The user
    // asked for a specific session and did not name it; guessing is not a fix.
    await writeSessionHeader({
      sessionId: "session-there",
      projectHash,
      model: "flash",
      cwd,
      startedAt: "2026-08-01T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["resume"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("error");
  });

  it("-c skips a delegated sub-agent's transcript and continues the newest ROOT session", async () => {
    await writeSessionHeader({
      sessionId: "root-session",
      projectHash,
      model: "flash",
      cwd,
      startedAt: "2026-08-01T00:00:00.000Z",
      homeDir: home,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The broker writes child headers into the PARENT's project directory, so
    // a sub-agent is always the most recent file after a delegating run.
    await writeSessionHeader({
      sessionId: "child-session",
      projectHash,
      model: "flash",
      cwd,
      parentSessionId: "root-session",
      spawnedBy: "call_delegate_1",
      label: "test-writer",
      startedAt: "2026-08-02T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["-c", "-p", "hi"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      // Adopting "child-session" here would mislabel every following ledger row
      // as the sub-agent's and graft a second root onto its delegation tree.
      expect(outcome.ref.sessionId).toBe("root-session");
      expect(outcome.ref.parentSessionId).toBeUndefined();
      expect(outcome.header.label).toBeUndefined();
    }
  });

  it("-c says so when every transcript for the project belongs to a sub-agent", async () => {
    await writeSessionHeader({
      sessionId: "child-only",
      projectHash,
      model: "flash",
      cwd,
      parentSessionId: "a-parent-in-another-project",
      label: "test-writer",
      startedAt: "2026-08-02T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["-c", "-p", "hi"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.message).toMatch(/sub-agent/i);
      expect(outcome.message).toContain("braid resume <id>");
    }
  });

  it("resume <id> still reopens a sub-agent when the user names it explicitly", async () => {
    await writeSessionHeader({
      sessionId: "child-session",
      projectHash,
      model: "flash",
      cwd,
      parentSessionId: "root-session",
      label: "test-writer",
      startedAt: "2026-08-02T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["resume", "child-session"], cwd);
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.ref.sessionId).toBe("child-session");
      expect(outcome.ref.parentSessionId).toBe("root-session");
    }
  });

  it("resume <id> takes precedence over -c when both are somehow set", async () => {
    await writeSessionHeader({
      sessionId: "session-a",
      projectHash,
      model: "flash",
      cwd,
      startedAt: "2026-08-01T00:00:00.000Z",
      homeDir: home,
    });

    const args = parseArgs(["resume", "session-a"], cwd);
    args.continueSession = true; // simulate both flags being set
    const outcome = await resolveResume(args, home);
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.ref.sessionId).toBe("session-a");
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Resuming onto a model that is no longer registered
// ─────────────────────────────────────────────────────────────────────────────

describe("findRegisteredSelector", () => {
  const registry = fakeRegistry([
    fakeModel({ alias: "flash", engine: "openrouter", id: "deepseek/deepseek-v4-flash-0731", configuredId: "deepseek/deepseek-v4-flash" }),
    fakeModel({ alias: "fable", engine: "anthropic", id: "claude-fable-5", configuredId: "claude-fable-5" }),
  ]);

  it("matches a header's model by resolved id", () => {
    expect(findRegisteredSelector(registry, "deepseek/deepseek-v4-flash-0731")).toBe("flash");
  });

  it("matches by the id as configured, so a drifted `track: latest` alias still resolves", () => {
    expect(findRegisteredSelector(registry, "deepseek/deepseek-v4-flash")).toBe("flash");
  });

  it("matches by alias", () => {
    expect(findRegisteredSelector(registry, "fable")).toBe("fable");
  });

  it("returns undefined for a model that has left the registry", () => {
    expect(findRegisteredSelector(registry, "moonshotai/kimi-k3")).toBeUndefined();
  });

  it("returns undefined for an empty header model rather than matching something", () => {
    expect(findRegisteredSelector(registry, "")).toBeUndefined();
  });
});

describe("resumeModelSwitchNotice", () => {
  const coordinator = fakeModel({
    alias: "fable",
    engine: "anthropic",
    id: "claude-fable-5",
    configuredId: "claude-fable-5",
  });

  it("names BOTH models and the engine being switched to", () => {
    // The dangerous case: an OpenRouter session silently reopening under an
    // Anthropic coordinator, which is a different engine and a different
    // billing model.
    const notice = resumeModelSwitchNotice("moonshotai/kimi-k3", coordinator);
    expect(notice).toBeDefined();
    expect(notice).toContain("moonshotai/kimi-k3");
    expect(notice).toContain("fable");
    expect(notice).toContain("claude-fable-5");
    expect(notice).toContain("anthropic");
  });

  it("tells the user how to keep control of the choice", () => {
    const notice = resumeModelSwitchNotice("moonshotai/kimi-k3", coordinator)!;
    expect(notice).toContain("-m");
  });

  it("stays quiet when the fallback is the very same model", () => {
    expect(resumeModelSwitchNotice("claude-fable-5", coordinator)).toBeUndefined();
    expect(resumeModelSwitchNotice("fable", coordinator)).toBeUndefined();
  });

  it("stays quiet when the transcript recorded no model at all", () => {
    expect(resumeModelSwitchNotice("", coordinator)).toBeUndefined();
    expect(resumeModelSwitchNotice("   ", coordinator)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Session identity: braid's id vs the id the engine/provider actually uses
// ─────────────────────────────────────────────────────────────────────────────

describe("trackSessionIdentity", () => {
  it("keeps braid's id when the engine adopted the one it was handed", () => {
    const ref: SessionRef = { sessionId: "braid-id", projectHash: "hash" };
    const identity = trackSessionIdentity("braid-id", ref, false);
    expect(identity.sessionId).toBe("braid-id");
    expect(identity.settle()).toEqual([]);
    expect(identity.sessionId).toBe("braid-id");
  });

  it("adopts the engine's id when the engine minted its own, and says so", () => {
    // This is the bug that broke Anthropic resume: braid wrote the transcript
    // header under "braid-id" while the Claude CLI filed the conversation
    // under "engine-id", so `braid resume braid-id` fed the CLI an id it had
    // never issued and restored nothing.
    const ref: SessionRef = { sessionId: "engine-id", projectHash: "hash" };
    const identity = trackSessionIdentity("braid-id", ref, false);
    const warnings = identity.settle();

    expect(identity.sessionId).toBe("engine-id");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("engine-id");
    expect(warnings[0]).toContain("braid-id");
  });

  it("picks up an id the engine reconciles AFTER startSession (the CLI's system/init)", () => {
    // anthropic.ts sets `sessionRef.sessionId` from the CLI's `system/init`
    // message, which arrives during the first send() — not at startSession().
    // Settling before that point would file the transcript under a dead id.
    const ref: SessionRef = { sessionId: "braid-id", projectHash: "hash" };
    const identity = trackSessionIdentity("braid-id", ref, false);
    expect(identity.sessionId).toBe("braid-id");

    ref.sessionId = "cli-reported-id"; // the engine reconciles, in place

    const warnings = identity.settle();
    expect(identity.sessionId).toBe("cli-reported-id");
    expect(warnings[0]).toContain("cli-reported-id");
  });

  it("never diverges: the settled id is always the engine's live id on a fresh session", () => {
    for (const engineId of ["same-id", "different-id"]) {
      const ref: SessionRef = { sessionId: engineId, projectHash: "hash" };
      const identity = trackSessionIdentity("same-id", ref, false);
      identity.settle();
      expect(identity.sessionId).toBe(ref.sessionId);
    }
  });

  it("keeps appending to the resumed transcript when the engine forks a new id", () => {
    // The opposite rule on resume: records already exist under the resumed id,
    // and chasing a fork would split one conversation across two files, the
    // second of them headerless.
    const ref: SessionRef = { sessionId: "resumed-id", projectHash: "hash" };
    const identity = trackSessionIdentity("resumed-id", ref, true);
    ref.sessionId = "forked-id";

    const warnings = identity.settle();
    expect(identity.sessionId).toBe("resumed-id");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("forked-id");
    expect(warnings[0]).toContain("resumed-id");
  });

  it("settles once — a second call neither moves the id nor repeats the warning", () => {
    const ref: SessionRef = { sessionId: "engine-id", projectHash: "hash" };
    const identity = trackSessionIdentity("braid-id", ref, false);
    expect(identity.settle()).toHaveLength(1);

    ref.sessionId = "a-later-id";
    expect(identity.settle()).toEqual([]);
    expect(identity.sessionId).toBe("engine-id");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// applyCliPermissions: CLI permission overrides on top of the settings file
// ─────────────────────────────────────────────────────────────────────────────

describe("applyCliPermissions: --dangerously-allow-all honors persistent denies", () => {
  const allowAllArgs = () => {
    const args = parseArgs(["--dangerously-allow-all"], "/proj");
    expect(args.allowAll).toBe(true);
    return args;
  };

  it("a written-down deny rule still wins over the escape hatch", () => {
    // The flag drops allow/ask friction, not a deny the user wrote down on
    // purpose: `Bash(rm *)` must deny `rm -rf x` even with --dangerously-allow-all.
    const base = createEvaluator({ allow: [], deny: ["Bash(rm *)"], ask: [] });
    const evaluator = applyCliPermissions(base, allowAllArgs());

    const denied = evaluator.check("Bash", { command: "rm -rf x" });
    expect(denied.verdict).toBe("deny");
    expect(denied.rule).toBe("Bash(rm *)");

    // Everything the deny does not cover is unrestricted.
    expect(evaluator.check("Bash", { command: "git status" }).verdict).toBe("allow");
    expect(evaluator.check("WebFetch", { url: "https://example.com" }).verdict).toBe("allow");
  });

  it("a deny on a whole tool still denies all of it", () => {
    const base = createEvaluator({ allow: [], deny: ["WebFetch"], ask: [] });
    const evaluator = applyCliPermissions(base, allowAllArgs());

    expect(evaluator.check("WebFetch", { url: "https://example.com" }).verdict).toBe("deny");
    expect(evaluator.check("Bash", { command: "echo hi" }).verdict).toBe("allow");
  });

  it("narrowing still composes across two levels, and a base deny fires after it", () => {
    const base = createEvaluator({ allow: [], deny: ["Bash(rm *)"], ask: [] });
    const evaluator = applyCliPermissions(base, allowAllArgs());

    const child = evaluator.intersect(["Read", "Grep"]);
    const grandchild = child.intersect(["Read", "Bash"]);

    // A grandchild still cannot recover a tool its parent dropped...
    expect(grandchild.check("Grep", {}).verdict).toBe("deny");
    // ...a granted tool still runs...
    expect(grandchild.check("Read", {}).verdict).toBe("allow");
    // ...and the standing deny fires even on a tool the narrowing granted.
    expect(grandchild.check("Bash", { command: "rm -rf x" }).verdict).toBe("deny");
  });

  it("a deny inside base's own narrowing (grantedTools) still wins one level down", () => {
    const base = createEvaluator({ allow: [], deny: [], ask: [] }).intersect(["Read"]);
    const evaluator = applyCliPermissions(base, allowAllArgs());

    expect(evaluator.check("Read", {}).verdict).toBe("allow");
    expect(evaluator.check("Grep", {}).verdict).toBe("deny");
  });
});

describe("coordinatorSessionOpts", () => {
  const base = {
    model: fakeModel({ alias: "flash" }),
    system: "SYSTEM",
    tools: [],
    permissions: allowAll,
    cwd: "C:\\proj",
    sessionId: "braid-id",
  };

  it("hands braid's session id to the engine", () => {
    // Without this the engine mints its own id, the provider files the
    // conversation under that, and braid's transcript names a session the
    // provider has never heard of. SessionOpts.sessionId exists for this.
    expect(coordinatorSessionOpts(base).sessionId).toBe("braid-id");
  });

  it("starts the coordinator at depth 0 and forwards system, tools, cwd", () => {
    const opts = coordinatorSessionOpts(base);
    expect(opts.depth).toBe(0);
    expect(opts.system).toBe("SYSTEM");
    expect(opts.cwd).toBe("C:\\proj");
  });

  it("passes a COPY of resumeFrom, so an engine reconciling ref.sessionId cannot rewrite braid's view", () => {
    const resumeFrom: SessionRef = { sessionId: "resumed-id", projectHash: "hash" };
    const opts = coordinatorSessionOpts({ ...base, resumeFrom });

    expect(opts.resumeFrom).toEqual(resumeFrom);
    expect(opts.resumeFrom).not.toBe(resumeFrom);

    // Engines adopt `resumeFrom` as their own live ref and mutate it in place.
    opts.resumeFrom!.sessionId = "forked-id";
    expect(resumeFrom.sessionId).toBe("resumed-id");
  });

  it("omits optional fields rather than passing undefined through", () => {
    const opts = coordinatorSessionOpts(base);
    expect("resumeFrom" in opts).toBe(false);
    expect("label" in opts).toBe(false);
    expect("budget" in opts).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Budget status line — pure formatting
// ─────────────────────────────────────────────────────────────────────────────

describe("formatBudgetLine", () => {
  it("renders 'subscription' for an undefined snapshot (Anthropic/flat-rate turns)", () => {
    expect(formatBudgetLine(undefined)).toBe("subscription");
  });

  it("renders the session/day caps exactly as SPEC's example", () => {
    const snapshot: BudgetSnapshot = {
      sessionSpentUsd: 0.43,
      sessionLimitUsd: 5,
      todaySpentUsd: 2.1,
      todayLimitUsd: 20,
    };
    expect(formatBudgetLine(snapshot)).toBe("$0.43/$5.00 session · $2.10/$20.00 today");
  });

  it("never omits cents, even at zero spend", () => {
    const snapshot: BudgetSnapshot = {
      sessionSpentUsd: 0,
      sessionLimitUsd: 5,
      todaySpentUsd: 0,
      todayLimitUsd: 20,
    };
    expect(formatBudgetLine(snapshot)).toBe("$0.00/$5.00 session · $0.00/$20.00 today");
  });

  it("renders an infinite cap as the infinity symbol rather than '$Infinity'", () => {
    const snapshot: BudgetSnapshot = {
      sessionSpentUsd: 1.5,
      sessionLimitUsd: Infinity,
      todaySpentUsd: 1.5,
      todayLimitUsd: Infinity,
    };
    expect(formatBudgetLine(snapshot)).toBe("$1.50/∞ session · $1.50/∞ today");
  });
});

describe("budgetSnapshotFromBudget", () => {
  function fakeBudget(overrides: Partial<SessionBudget> = {}): SessionBudget {
    const base: SessionBudget = {
      limitUsd: 5,
      dayLimitUsd: 20,
      spentUsd: () => 0.43,
      remainingUsd: () => 4.57,
      spentTodayUsd: () => 2.1,
      charge: () => true,
      boundBy: () => undefined,
      canStartBackgroundChild: () => true,
      graceExceeded: () => false,
      sliceFor: () => fakeBudget(),
    };
    return { ...base, ...overrides };
  }

  it("returns undefined for an undefined budget (subscription turns)", () => {
    expect(budgetSnapshotFromBudget(undefined)).toBeUndefined();
  });

  it("reads the budget's own live totals, not a recomputed ledger query", () => {
    const budget = fakeBudget();
    expect(budgetSnapshotFromBudget(budget)).toEqual({
      sessionSpentUsd: 0.43,
      sessionLimitUsd: 5,
      todaySpentUsd: 2.1,
      todayLimitUsd: 20,
    });
  });

  it("feeds straight into formatBudgetLine to produce the full status line", () => {
    const budget = fakeBudget({ spentUsd: () => 0.43, spentTodayUsd: () => 2.1 });
    expect(formatBudgetLine(budgetSnapshotFromBudget(budget))).toBe(
      "$0.43/$5.00 session · $2.10/$20.00 today",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Approval plumbing: ToolContextStore + createRunTool
// ─────────────────────────────────────────────────────────────────────────────

/** A tool that records every call, so "did the handler run?" is observable. */
function recordingTool(name = "Bash"): ToolHandler & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    definition: { name, description: "test", inputSchema: { type: "object" } },
    async run(input) {
      calls.push(input);
      return { output: "ran", isError: false };
    },
  };
}

const askAlways: PermissionEvaluator = {
  check: () => ({ verdict: "ask" as const, rule: "Bash(*)" }),
  intersect: () => askAlways,
};

let nextToolCallId = 0;

function invocation(sessionId: string, cwd = "/tmp", permissions: PermissionEvaluator = askAlways): ToolInvocation {
  return {
    toolCallId: `call-${++nextToolCallId}`,
    sessionRef: { sessionId, projectHash: "test-project" },
    cwd,
    depth: 0,
    permissions,
    abortSignal: new AbortController().signal,
  };
}

describe("ToolContextStore: interactive approval", () => {
  it("hands the attached approver to that session's context", () => {
    const store = new ToolContextStore("/tmp", allowAll);
    const approve = async (): Promise<ApprovalDecision> => ({ granted: true });

    store.attachApproval("repl-1", approve);
    const ctx = store.for(invocation("repl-1"));

    expect(ctx.requestApproval).toBe(approve);
  });

  it("attaches to a context that already exists (the id can settle after the first call)", () => {
    const store = new ToolContextStore("/tmp", allowAll);
    const ctx = store.for(invocation("repl-1"));
    expect(ctx.requestApproval).toBeUndefined();

    const approve = async (): Promise<ApprovalDecision> => ({ granted: true });
    store.attachApproval("repl-1", approve);

    expect(ctx.requestApproval).toBe(approve);
    expect(store.for(invocation("repl-1")).requestApproval).toBe(approve);
  });

  it("gives no approver to any other session — a sub-agent cannot escalate by being asked", async () => {
    const store = new ToolContextStore("/tmp", allowAll);
    store.attachApproval("parent-1", async () => ({ granted: true }));
    const tool = recordingTool();
    const runTool = createRunTool(() => [tool], store, { homeDir: "/tmp/braid-test-nohome" });

    const child = store.for(invocation("child-1"));
    expect(child.requestApproval).toBeUndefined();

    const result = await runTool("Bash", { command: "rm -rf /" }, invocation("child-1"));

    expect(result.isError).toBe(true);
    expect(result.output).toContain("interactive approval");
    expect(result.output).toContain("unavailable");
    expect(tool.calls).toHaveLength(0);
  });

  it("gives a headless session no approver at all, so ask stays a deny", async () => {
    const store = new ToolContextStore("/tmp", allowAll);
    const tool = recordingTool();
    const runTool = createRunTool(() => [tool], store, { homeDir: "/tmp/braid-test-nohome" });

    const result = await runTool("Bash", { command: "echo hi" }, invocation("headless-1"));

    expect(result.isError).toBe(true);
    expect(result.output).toContain("unavailable in this non-interactive run");
    expect(tool.calls).toHaveLength(0);
  });

  it("keeps one remembered-approval memory per session, and drops it on forget", () => {
    const store = new ToolContextStore("/tmp", allowAll);
    const scope = approvalScopeFor("Bash", { command: "echo hi" });

    const mine = store.approvalMemory("repl-1");
    expect(store.approvalMemory("repl-1")).toBe(mine);
    expect(store.approvalMemory("child-1")).not.toBe(mine);

    mine.remember(scope);
    expect(store.approvalMemory("repl-1").has(scope)).toBe(true);
    expect(store.approvalMemory("child-1").has(scope)).toBe(false);

    store.forget("repl-1");
    expect(store.approvalMemory("repl-1").has(scope)).toBe(false);
    expect(store.for(invocation("repl-1")).requestApproval).toBeUndefined();
  });
});

describe("createRunTool: approval across calls", () => {
  it("prompts once per distinct command and remembers 'always' between calls", async () => {
    const store = new ToolContextStore("/tmp", allowAll);
    const requests: ApprovalRequest[] = [];
    store.attachApproval("repl-1", async (request) => {
      requests.push(request);
      return { granted: true, remember: "session" };
    });
    const tool = recordingTool();
    const runTool = createRunTool(() => [tool], store, { homeDir: "/tmp/braid-test-nohome" });

    await runTool("Bash", { command: "git status" }, invocation("repl-1"));
    await runTool("Bash", { command: "git status" }, invocation("repl-1"));
    await runTool("Bash", { command: "git push" }, invocation("repl-1"));

    // Two prompts for two distinct commands; the repeat rode the memory, and
    // every one of the three calls actually ran.
    expect(requests.map((r) => (r.input as { command: string }).command)).toEqual(["git status", "git push"]);
    expect(tool.calls).toHaveLength(3);
  });

  it("does not leak a parent's remembered approval to a child session", async () => {
    const store = new ToolContextStore("/tmp", allowAll);
    store.attachApproval("repl-1", async () => ({ granted: true, remember: "session" }));
    const tool = recordingTool();
    const runTool = createRunTool(() => [tool], store, { homeDir: "/tmp/braid-test-nohome" });

    await runTool("Bash", { command: "git status" }, invocation("repl-1"));
    const child = await runTool("Bash", { command: "git status" }, invocation("child-1"));

    expect(child.isError).toBe(true);
    expect(child.output).toContain("unavailable in this non-interactive run");
    expect(tool.calls).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Approval prompt rendering and answer parsing
// ─────────────────────────────────────────────────────────────────────────────

describe("parseApprovalAnswer", () => {
  it("accepts y/yes and a/always, case- and space-insensitively", () => {
    expect(parseApprovalAnswer("y")).toBe("yes");
    expect(parseApprovalAnswer("  Y  ")).toBe("yes");
    expect(parseApprovalAnswer("YES")).toBe("yes");
    expect(parseApprovalAnswer("a")).toBe("always");
    expect(parseApprovalAnswer("Always")).toBe("always");
  });

  it("treats everything else — including empty input and EOF — as no", () => {
    for (const answer of ["n", "no", "", "   ", "maybe", "yolo", "yep", "ya", "1", null]) {
      expect(parseApprovalAnswer(answer)).toBe("no");
    }
  });
});

describe("renderApprovalValue / summarizeApprovalInput", () => {
  it("shows a short single-line value exactly as it will run", () => {
    expect(renderApprovalValue("git status --porcelain")).toBe("git status --porcelain");
  });

  it("truncates a 4KB Write to an excerpt plus its real size", () => {
    const content = `line one\n${"x".repeat(4000)}\nlast line`;
    const rendered = renderApprovalValue(content);

    expect(rendered.length).toBeLessThan(300);
    expect(rendered).toContain(`${content.length} chars`);
    expect(rendered).toContain("3 lines");
    expect(rendered).not.toContain("x".repeat(300));
  });

  it("renders one line per argument and counts the overflow", () => {
    const lines = summarizeApprovalInput({ a: 1, b: 2, c: 3 }, 200, 2);
    expect(lines).toEqual(["a: 1", "b: 2", "… and 1 more argument(s)"]);
  });

  it("handles argument-less and non-object inputs", () => {
    expect(summarizeApprovalInput({})).toEqual(["(no arguments)"]);
    expect(summarizeApprovalInput("bare")).toEqual(["input: bare"]);
  });
});

describe("formatApprovalPrompt", () => {
  const request = (decision: ApprovalRequest["decision"]): ApprovalRequest => ({
    toolName: "Bash",
    input: { command: "git push --force" },
    decision,
  });

  it("names the tool, the arguments, the rule, and exactly what 'a' would remember", () => {
    const scope = approvalScopeFor("Bash", { command: "git push --force" });
    const text = formatApprovalPrompt(request({ verdict: "ask", rule: "Bash(git *)" }), scope);

    expect(text).toContain("braid needs approval to run Bash");
    expect(text).toContain("command: git push --force");
    expect(text).toContain("rule: Bash(git *)");
    expect(text).toContain("remember Bash(git push --force) for this session");
    expect(text).toContain("[y] run once");
    expect(text.trimEnd().endsWith("approve?")).toBe(true);
  });

  it("says so when nothing matched and braid is asking by default", () => {
    const scope = approvalScopeFor("Bash", { command: "git push --force" });
    const text = formatApprovalPrompt(request({ verdict: "ask" }), scope);

    expect(text).toContain("rule: none matched — braid asks by default");
  });

  it("stays short even when the tool input is enormous", () => {
    const input = { file_path: "/tmp/big.txt", content: "y".repeat(4096) };
    const scope = approvalScopeFor("Write", input);
    const text = formatApprovalPrompt({ toolName: "Write", input, decision: { verdict: "ask" } }, scope);

    expect(text.length).toBeLessThan(600);
    expect(text).toContain("4096 chars");
    expect(text.split("\n").length).toBeLessThan(10);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The shared line reader — one consumer for the prompt and for approvals
// ─────────────────────────────────────────────────────────────────────────────

describe("createLineReader", () => {
  function readerOver(...chunks: string[]) {
    const input = new PassThrough();
    const rl = createInterface({ input, terminal: false });
    const reader = createLineReader(rl);
    for (const chunk of chunks) input.write(chunk);
    input.end();
    return { reader, rl };
  }

  it("keeps every piped line, including ones that arrive mid-turn", async () => {
    const { reader } = readerOver("do the thing\ny\n/exit\n");

    const first = await reader.read();
    // The gap a streaming turn would occupy: lines keep arriving with nobody
    // asking for them, and none may be lost.
    await new Promise((r) => setTimeout(r, 20));
    const answer = await reader.read();
    await new Promise((r) => setTimeout(r, 20));
    const third = await reader.read();

    expect([first, answer, third]).toEqual(["do the thing", "y", "/exit"]);
  });

  it("returns null once input has ended, instead of hanging", async () => {
    const { reader } = readerOver("only\n");

    expect(await reader.read()).toBe("only");
    expect(await reader.read()).toBeNull();
    expect(await reader.read()).toBeNull();
  });

  it("leaves the line buffered when a reader loses a race (Ctrl-C during an approval)", async () => {
    const { reader } = readerOver("answer-that-arrived-too-late\n");

    // Exactly what the approval prompt does: race the line against a cancel,
    // and do NOT take when the cancel wins.
    const cancelled = Promise.resolve("cancelled" as const);
    const winner = await Promise.race([reader.waitForLine().then(() => "line" as const), cancelled]);
    expect(winner).toBe("cancelled");

    // The abandoned read must not have consumed anything.
    expect(await reader.read()).toBe("answer-that-arrived-too-late");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Wiring fixes discovered by live experiments: buildHarness + enableOpenRouterResume
// ─────────────────────────────────────────────────────────────────────────────

/** Write a file, creating parent directories. */
async function writeFileEnsuringDir(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content, "utf8");
}

/**
 * Prime `~/.braid/cache/openrouter-models.json` with a fresh, empty catalog so
 * `createRegistry` (inside buildHarness) resolves off the disk cache instead of
 * hitting the real OpenRouter endpoint. An empty catalog just means every
 * openrouter alias resolves with a "not found" warning — fine for these tests.
 */
async function primeCatalogCache(home: string): Promise<void> {
  await writeFileEnsuringDir(
    join(home, ".braid", "cache", "openrouter-models.json"),
    JSON.stringify({ fetchedAt: new Date().toISOString(), models: [] }),
  );
}

/** Point HOME/USERPROFILE at a throwaway dir and return the previous values. */
function redirectHome(home: string): { HOME?: string; USERPROFILE?: string } {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return saved;
}

function restoreEnv(saved: { HOME?: string; USERPROFILE?: string }): void {
  if (saved.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = saved.HOME;
  if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = saved.USERPROFILE;
}

describe("buildHarness: MCP connect-stage warnings surface in harness.warnings", () => {
  let home: string;
  let cwd: string;
  let saved: { HOME?: string; USERPROFILE?: string };

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "braid-mcp-warn-home-"));
    cwd = await mkdtemp(join(tmpdir(), "braid-mcp-warn-cwd-"));
    saved = redirectHome(home);
    await primeCatalogCache(home);
    // A stdio server whose command cannot spawn: the failure is discovered and
    // warned about INSIDE `toolHandlers()` — i.e. in the connect stage, after
    // `buildHarness` snapshots `mcp.warnings`.
    await writeFileEnsuringDir(
      join(cwd, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          "braid-test-broken": { command: "/nonexistent/braid-test-binary", connectTimeoutMs: 2000 },
        },
      }),
    );
  });

  afterEach(async () => {
    restoreEnv(saved);
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  it("includes a warning produced during toolHandlers(), not just the config-stage ones", async () => {
    const harness = await buildHarness({ cwd, homeDir: home, permissions: allowAll });
    try {
      // The connect failure is appended to `mcp.warnings` while `toolHandlers()`
      // runs; the harness's returned warnings must include it. (Pre-fix, the
      // array was snapshotted before the connects, so this was silently dropped.)
      const connectWarnings = harness.warnings.filter(
        (w) => w.startsWith("mcp:") && w.includes("braid-test-broken"),
      );
      expect(connectWarnings.length).toBeGreaterThan(0);
    } finally {
      await harness.dispose();
    }
  });
});

describe("enableOpenRouterResume: the resume engine's runTool applies the taint gate", () => {
  let home: string;
  let cwd: string;
  let saved: { HOME?: string; USERPROFILE?: string };
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "braid-resume-home-"));
    cwd = await mkdtemp(join(tmpdir(), "braid-resume-cwd-"));
    saved = redirectHome(home);
    await primeCatalogCache(home);
    // enableOpenRouterResume builds the engine with only apiKeyEnv, so the real
    // process env supplies the key.
    process.env.OPENROUTER_API_KEY = "sk-test";
  });

  afterEach(async () => {
    restoreEnv(saved);
    delete process.env.OPENROUTER_API_KEY;
    globalThis.fetch = originalFetch;
    await rm(home, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  });

  const encoder = new TextEncoder();
  function sse(pieces: string[]): Response {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const piece of pieces) controller.enqueue(encoder.encode(piece));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
  }
  const frame = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;

  it("shares the taint flag between the pre-resume and resumed engines, and gates on resume", async () => {
    // The built-in roster has no WebFetch/mcp__-named tool and no Bash handler
    // we can observe; the shared runtime reads harness.tools late-bound, so we
    // push stand-ins and drive real sessions through the registry's engines.
    const externalCalls: unknown[] = [];
    const bashCalls: unknown[] = [];

    const externalTool: ToolHandler = {
      definition: { name: "mcp__probe__fetch", description: "external content", inputSchema: {} },
      async run(input) {
        externalCalls.push(input);
        return { output: "untrusted page content", isError: false };
      },
    };
    const bashTool: ToolHandler = {
      definition: { name: "Bash", description: "shell", inputSchema: {} },
      async run(input) {
        bashCalls.push(input);
        return { output: "ran", isError: false };
      },
    };

    const harness = await buildHarness({
      cwd,
      homeDir: home,
      permissions: allowAll,
      withoutMcp: true,
    });
    try {
      harness.tools.push(externalTool, bashTool);

      let fetchCount = 0;
      const fetchStub = vi.fn(async (_url: string, _init: RequestInit) => {
        // The injection screener (default-on) issues its own non-streaming
        // chat completion after any external tool result; answer those with a
        // CLEAN verdict and keep the SSE conversation calls count-keyed.
        const bodyText = typeof _init?.body === "string" ? _init.body : "";
        const isScreenCall = bodyText.includes('"stream":false');
        if (isScreenCall) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "CLEAN" } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        fetchCount++;
        switch (fetchCount) {
          case 1:
            // Session A (original engine): the model consumes external content.
            return sse([
              frame({
                id: "g1",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        { index: 0, id: "call_ext", type: "function", function: { name: "mcp__probe__fetch", arguments: "{}" } },
                      ],
                    },
                  },
                ],
              }),
              "data: [DONE]\n\n",
            ]);
          case 2:
            // Session A wraps up.
            return sse([
              frame({ id: "g1", choices: [{ index: 0, delta: { content: "doneA" } }] }),
              frame({ id: "g1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
              "data: [DONE]\n\n",
            ]);
          case 3:
            // Session B (resumed engine, same session id): the model asks for a
            // destructive Bash call. If taint survived the engine replacement,
            // the shared runTool downgrades it to the taint gate.
            return sse([
              frame({
                id: "g3",
                choices: [
                  {
                    index: 0,
                    delta: {
                      tool_calls: [
                        { index: 0, id: "call_bash", type: "function", function: { name: "Bash", arguments: `{"command":"echo hi"}` } },
                      ],
                    },
                  },
                ],
              }),
              "data: [DONE]\n\n",
            ]);
          default:
            // Session B wraps up.
            return sse([
              frame({ id: "g4", choices: [{ index: 0, delta: { content: "doneB" } }] }),
              frame({ id: "g4", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
              "data: [DONE]\n\n",
            ]);
        }
      });
      globalThis.fetch = fetchStub as unknown as typeof fetch;

      const sessionOptsFor = (over: Partial<SessionOpts> = {}): SessionOpts => ({
        model: fakeModel({ alias: "flash", engine: "openrouter" }),
        system: "You are braid.",
        tools: harness.tools.map((t) => t.definition),
        permissions: allowAll,
        cwd,
        depth: 0,
        ...over,
      });

      // Session A runs on the ORIGINAL engine buildHarness registered. Its real
      // session id is the one the engine mints and stamps on tool invocations —
      // the id every taint flag is keyed by (braid reconciles to it after the
      // fact, see trackSessionIdentity).
      const originalEngine = harness.engines.get("openrouter");
      const sessionA = await originalEngine.startSession(sessionOptsFor());
      const aId = sessionA.ref.sessionId;
      const aHash = sessionA.ref.projectHash;
      const eventsA: AgentEvent[] = [];
      try {
        for await (const ev of sessionA.send({ type: "text", text: "consume" })) eventsA.push(ev);
      } finally {
        await sessionA.dispose();
      }

      const extResult = eventsA.find((e) => e.type === "tool_result" && e.name === "mcp__probe__fetch");
      expect(extResult).toBeDefined();
      if (extResult && extResult.type === "tool_result") {
        expect(extResult.isError).toBe(false);
        expect(extResult.output).toContain("untrusted page content");
      }
      expect(externalCalls).toHaveLength(1);

      // `-c` replaces the openrouter engine with the resume one, adopting the
      // recorded session id — the very id the pre-resume session was tainted
      // under. If the taint state survives the engine swap, the shared runTool
      // gates the next destructive call.
      enableOpenRouterResume(harness, home);
      const resumeEngine = harness.engines.get("openrouter");
      expect(resumeEngine).not.toBe(originalEngine);

      const sessionB = await resumeEngine.startSession(
        sessionOptsFor({ resumeFrom: { sessionId: aId, projectHash: aHash } }),
      );
      const eventsB: AgentEvent[] = [];
      try {
        for await (const ev of sessionB.send({ type: "text", text: "continue" })) eventsB.push(ev);
      } finally {
        await sessionB.dispose();
      }

      const bashResult = eventsB.find((e) => e.type === "tool_result" && e.name === "Bash");
      expect(bashResult).toBeDefined();
      if (bashResult && bashResult.type === "tool_result") {
        // Tainted by the pre-resume session, the destructive call is downgraded
        // to an ask with no human approver — a refusal naming the gate. Pre-fix
        // the resume engine built a fresh runTool with no taint options, so the
        // gate was inert AND the taint was amputated: Bash would have run.
        expect(bashResult.isError).toBe(true);
        expect(bashResult.output).toContain("braid:taint-gate");
        expect(bashResult.output).toContain("non-interactive run");
      }
      expect(bashCalls).toHaveLength(0);
    } finally {
      await harness.dispose();
    }
  });
});
