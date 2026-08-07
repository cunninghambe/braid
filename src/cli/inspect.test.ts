/**
 * Tests for `braid inspect` — the session viewer.
 *
 * Covers the pure assembly (`assembleInspection`), the render, the `--last`
 * slicing, and the arg parsing, against fixture transcripts written directly
 * into a throwaway `~/.braid` home (bypassing the store's append path, which
 * is tested elsewhere).
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseArgs } from "./args.js";
import { assembleInspection, renderInspection, sliceTurns, type Inspection } from "./inspect.js";
import { computeProjectHash } from "../session/store.js";

const CWD = "/proj/example";
const HASH = computeProjectHash(CWD);

async function writeJsonl(filePath: string, records: unknown[]): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  await writeFile(filePath, records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

interface FixtureHome {
  home: string;
  sessionDir: string;
  parentTranscript: unknown[];
  childTranscript: unknown[];
  audit: unknown[];
  ledger: unknown[];
}

async function makeFixture(over: {
  writeAudit?: boolean;
  writeLedger?: boolean;
  parentTranscript?: unknown[];
} = {}): Promise<FixtureHome> {
  const home = await mkdtemp(join(tmpdir(), "braid-inspect-"));
  const fixture: FixtureHome = {
    home,
    sessionDir: join(home, ".braid", "sessions", HASH),
    parentTranscript: over.parentTranscript ?? [
      {
        kind: "header",
        sessionId: "parent-1",
        projectHash: HASH,
        model: "flash",
        cwd: CWD,
        startedAt: "2026-08-01T00:00:00.000Z",
      },
      {
        kind: "turn_start",
        ts: "2026-08-01T00:00:00.000Z",
        input: { type: "text", text: "fix the test" },
      },
      { kind: "event", ts: "2026-08-01T00:00:00.100Z", event: { type: "text_delta", text: "Looking at it." } },
      {
        kind: "event",
        ts: "2026-08-01T00:00:00.200Z",
        event: { type: "tool_call", id: "call_1", name: "Bash", input: { command: "git status" } },
      },
      { kind: "event", ts: "2026-08-01T00:00:00.300Z", event: { type: "tool_result", id: "call_1", name: "Bash", output: "ok", isError: false } },
      {
        kind: "event",
        ts: "2026-08-01T00:00:00.400Z",
        event: { type: "tool_call", id: "call_3", name: "Write", input: { file_path: "/tmp/a.ts", content: "x" } },
      },
      { kind: "event", ts: "2026-08-01T00:00:00.500Z", event: { type: "tool_result", id: "call_3", name: "Write", output: "no", isError: true } },
      { kind: "turn_end", ts: "2026-08-01T00:00:01.000Z", stopReason: "end_turn" },
      {
        kind: "turn_start",
        ts: "2026-08-01T00:00:01.100Z",
        input: { type: "text", text: "delegate it" },
      },
      { kind: "event", ts: "2026-08-01T00:00:01.200Z", event: { type: "text_delta", text: "Delegating." } },
      {
        kind: "event",
        ts: "2026-08-01T00:00:01.300Z",
        event: { type: "tool_call", id: "call_2", name: "Delegate", input: { model: "flash", prompt: "do the thing", label: "test-writer" } },
      },
      { kind: "event", ts: "2026-08-01T00:00:01.400Z", event: { type: "tool_result", id: "call_2", name: "Delegate", output: "done", isError: false } },
      { kind: "turn_end", ts: "2026-08-01T00:00:02.000Z", stopReason: "end_turn" },
    ],
    childTranscript: [
      {
        kind: "header",
        sessionId: "child-1",
        projectHash: HASH,
        model: "flash",
        cwd: CWD,
        parentSessionId: "parent-1",
        spawnedBy: "call_2",
        label: "test-writer",
        startedAt: "2026-08-01T00:01:00.000Z",
      },
      { kind: "turn_start", ts: "2026-08-01T00:01:00.000Z", input: { type: "text", text: "do the thing" } },
      {
        kind: "event",
        ts: "2026-08-01T00:01:00.100Z",
        event: { type: "tool_call", id: "call_10", name: "Grep", input: { pattern: "foo" } },
      },
      { kind: "event", ts: "2026-08-01T00:01:00.200Z", event: { type: "tool_result", id: "call_10", name: "Grep", output: "", isError: false } },
      { kind: "turn_end", ts: "2026-08-01T00:01:01.000Z", stopReason: "end_turn" },
    ],
    audit: [
      { ts: "2026-08-01T00:00:00.100Z", session: "parent-1", tool: "Bash", subject: "git status", verdict: "allow", rule: "Bash(git *)", source: "primary" },
      { ts: "2026-08-01T00:00:00.400Z", session: "parent-1", tool: "Write", subject: "/tmp/a.ts", verdict: "deny", rule: "Write(**) ", source: "primary", approval: "declined" },
      { ts: "2026-08-01T00:00:01.300Z", session: "parent-1", tool: "Delegate", subject: "do the thing", verdict: "ask", rule: "Delegate", source: "primary", approval: "granted" },
    ],
    ledger: [
      { ts: "2026-08-01T00:00:03.000Z", sessionId: "parent-1", engine: "openrouter", model: "flash", tokensIn: 1200, tokensOut: 800, tokensCached: 300, costUsd: 0.0234 },
    ],
  };

  await writeJsonl(join(fixture.sessionDir, "parent-1.jsonl"), fixture.parentTranscript);
  await writeJsonl(join(fixture.sessionDir, "child-1.jsonl"), fixture.childTranscript);
  if (over.writeAudit !== false) {
    await writeJsonl(join(home, ".braid", "audit", "log.jsonl"), fixture.audit);
  }
  if (over.writeLedger !== false) {
    await writeJsonl(join(home, ".braid", "usage", "ledger.jsonl"), fixture.ledger);
  }
  return fixture;
}

async function inspectFixture(home: string): Promise<Inspection> {
  const result = await assembleInspection("parent-1", home);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result.inspection;
}

// ─────────────────────────────────────────────────────────────────────────────
// Argument parsing for `braid inspect`
// ─────────────────────────────────────────────────────────────────────────────

describe("parseArgs: inspect", () => {
  it("routes `inspect <id>` and captures the id", () => {
    const args = parseArgs(["inspect", "parent-1"], "/proj");
    expect(args.command).toBe("inspect");
    expect(args.inspectId).toBe("parent-1");
  });

  it("`inspect` with no id leaves inspectId unset (runInspect errors)", () => {
    const args = parseArgs(["inspect"], "/proj");
    expect(args.command).toBe("inspect");
    expect(args.inspectId).toBeUndefined();
  });

  it("--last N sets inspectLast", () => {
    const args = parseArgs(["inspect", "parent-1", "--last", "2"], "/proj");
    expect(args.inspectLast).toBe(2);
  });

  it("--json sets outputFormat to json", () => {
    const args = parseArgs(["inspect", "parent-1", "--json"], "/proj");
    expect(args.outputFormat).toBe("json");
    const alternate = parseArgs(["inspect", "parent-1", "--output-format", "json"], "/proj");
    expect(alternate.outputFormat).toBe("json");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// assembleInspection: timeline, joins, totals
// ─────────────────────────────────────────────────────────────────────────────

describe("assembleInspection", () => {
  let fixture: FixtureHome;

  beforeEach(async () => {
    fixture = await makeFixture();
  });

  afterEach(async () => {
    await rm(fixture.home, { recursive: true, force: true });
  });

  it("builds the timeline oldest-first with the header at top", async () => {
    const inspection = await inspectFixture(fixture.home);
    expect(inspection.sessionId).toBe("parent-1");
    expect(inspection.header?.model).toBe("flash");
    expect(inspection.header?.cwd).toBe(CWD);
    expect(inspection.turns.map((t) => t.prompt)).toEqual(["fix the test", "delegate it"]);
    expect(inspection.turns[0]?.assistant).toBe("Looking at it.");
    expect(inspection.turns[1]?.assistant).toBe("Delegating.");
  });

  it("joins each tool call's audit verdict/rule/source/approval by session", async () => {
    const inspection = await inspectFixture(fixture.home);
    const bash = inspection.turns[0]!.toolCalls[0]!;
    expect(bash).toMatchObject({ id: "call_1", name: "Bash", subject: "git status" });
    expect(bash.audit).toEqual({
      verdict: "allow",
      rule: "Bash(git *)",
      source: "primary",
      approval: undefined,
    });

    const write = inspection.turns[0]!.toolCalls[1]!;
    expect(write.audit?.verdict).toBe("deny");
    expect(write.audit?.approval).toBe("declined");

    const delegate = inspection.turns[1]!.toolCalls[0]!;
    expect(delegate.audit?.verdict).toBe("ask");
    expect(delegate.audit?.approval).toBe("granted");
  });

  it("counts tool calls by verdict", async () => {
    const inspection = await inspectFixture(fixture.home);
    expect(inspection.totals.toolCallCounts).toEqual({ allow: 1, ask: 1, deny: 1, unmatched: 0 });
    expect(inspection.totals.turns).toBe(2);
  });

  it("totals tokens and metered cost from the ledger", async () => {
    const inspection = await inspectFixture(fixture.home);
    expect(inspection.totals.tokensIn).toBe(1200);
    expect(inspection.totals.tokensOut).toBe(800);
    expect(inspection.totals.tokensCached).toBe(300);
    expect(inspection.totals.costUsd).toBe(0.0234);
    expect(inspection.totals.hasSubscriptionUsage).toBe(false);
  });

  it("links Delegate calls to their child session", async () => {
    const inspection = await inspectFixture(fixture.home);
    expect(inspection.delegations).toEqual([
      expect.objectContaining({ callId: "call_2", childSessionId: "child-1", label: "test-writer", model: "flash", turn: 2 }),
    ]);
  });

  it("reports an unknown id with a message listing the known ids", async () => {
    const result = await assembleInspection("does-not-exist", fixture.home);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain("does-not-exist");
      expect(result.message).toContain("parent-1");
      expect(result.message).toContain("child-1");
    }
  });

  it("surfaces child sessions whose spawn call is absent from the transcript", async () => {
    const bare = await makeFixture({});
    try {
      // Drop every tool call from the parent's transcript: the child header still
      // links back via spawnedBy, so the delegation edge must survive.
      const cleaned = bare.parentTranscript.filter(
        (r) => !(r && typeof r === "object" && "event" in r && (r as { event?: { type?: string } }).event?.type === "tool_call"),
      );
      await writeJsonl(join(bare.sessionDir, "parent-1.jsonl"), cleaned);

      const result = await assembleInspection("parent-1", bare.home);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const childs = result.inspection.delegations.filter((d) => d.childSessionId === "child-1");
      expect(childs).toHaveLength(1);
      expect(childs[0]!.turn).toBeUndefined();
    } finally {
      await rm(bare.home, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tolerant reads: missing audit / ledger files
// ─────────────────────────────────────────────────────────────────────────────

describe("missing audit/ledger is tolerated", () => {
  let home: string;

  beforeEach(async () => {
    const fixture = await makeFixture({ writeAudit: false, writeLedger: false });
    home = fixture.home;
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("assembles with every call unmatched and zeroed ledger totals", async () => {
    const result = await assembleInspection("parent-1", home);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const inspection = result.inspection;
    expect(inspection.totals.toolCallCounts).toEqual({ allow: 0, ask: 0, deny: 0, unmatched: 3 });
    expect(inspection.totals.tokensIn).toBe(0);
    expect(inspection.totals.costUsd).toBeUndefined();
    expect(inspection.totals.hasSubscriptionUsage).toBe(false);
    const rendered = renderInspection(inspection);
    expect(rendered).toContain("[unmatched]");
    expect(rendered).toContain("cost: $0.00");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Subscription ledger rows
// ─────────────────────────────────────────────────────────────────────────────

describe("subscription ledger", () => {
  it("reports '(subscription)' when the only usage records are flat-rate", async () => {
    const fixture = await makeFixture();
    await writeJsonl(
      join(fixture.home, ".braid", "usage", "ledger.jsonl"),
      [{ ts: "2026-08-01T00:00:03.000Z", sessionId: "parent-1", engine: "anthropic", model: "fable", tokensIn: 100, tokensOut: 50, tokensCached: 10 }],
    );
    try {
      const inspection = await inspectFixture(fixture.home);
      expect(inspection.totals.costUsd).toBeUndefined();
      expect(inspection.totals.hasSubscriptionUsage).toBe(true);
      expect(renderInspection(inspection)).toContain("cost: (subscription)");
    } finally {
      await rm(fixture.home, { recursive: true, force: true });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// --last and --json
// ─────────────────────────────────────────────────────────────────────────────

describe("sliceTurns / --json", () => {
  let fixture: FixtureHome;

  beforeEach(async () => {
    fixture = await makeFixture();
  });

  afterEach(async () => {
    await rm(fixture.home, { recursive: true, force: true });
  });

  it("--last keeps only the last N turns, totals stay whole-session", async () => {
    const inspection = await inspectFixture(fixture.home);
    const sliced = sliceTurns(inspection, 1);
    expect(sliced.turns).toHaveLength(1);
    expect(sliced.turns[0]!.index).toBe(2);
    // The footer describes the whole session, not the displayed turn window.
    expect(sliced.totals.turns).toBe(2);
  });

  it("--json output round-trips through JSON.parse", async () => {
    const inspection = await inspectFixture(fixture.home);
    const parsed = JSON.parse(JSON.stringify(inspection)) as Inspection;
    expect(parsed.sessionId).toBe("parent-1");
    expect(parsed.turns).toHaveLength(2);
    expect(parsed.totals.costUsd).toBe(0.0234);
    expect(parsed.delegations[0]!.childSessionId).toBe("child-1");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────

describe("renderInspection", () => {
  let fixture: FixtureHome;

  beforeEach(async () => {
    fixture = await makeFixture();
  });

  afterEach(async () => {
    await rm(fixture.home, { recursive: true, force: true });
  });

  it("prints header, per-turn lines, delegations, and totals", async () => {
    const inspection = await inspectFixture(fixture.home);
    const rendered = renderInspection(inspection);

    expect(rendered).toContain("session parent-1");
    expect(rendered).toContain("model: flash");
    expect(rendered).toContain("turn 1: fix the test");
    expect(rendered).toContain("turn 2: delegate it");
    expect(rendered).toContain('tool: Bash "git status" [allow]');
    expect(rendered).toContain("[deny]");
    expect(rendered).toContain("[ask]");
    expect(rendered).toContain("delegate: child: child-1");
    expect(rendered).toContain("prompt: do the thing");
    expect(rendered).toContain("totals");
    expect(rendered).toContain("tool calls: 3 (allow 1, ask 1, deny 1, unmatched 0)");
    expect(rendered).toContain("delegated: 1");
    expect(rendered).toContain("tokens: 1200 in / 800 out (300 cached)");
    expect(rendered).toContain("cost: $0.0234");
  });

  it("truncates long segments to ~200 chars", async () => {
    const long = "x".repeat(500);
    const inspection = await inspectFixture(fixture.home);
    const turn = inspection.turns[0]!;
    turn.assistant = long;
    const rendered = renderInspection(inspection);
    expect(rendered).toContain("…");
    expect(rendered).not.toContain("x".repeat(300));
  });
});
