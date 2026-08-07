/**
 * Tests for the REPL's interactive paths that are unit-testable without a
 * real engine or terminal:
 *
 *  - the approval-answer path (`resolveApproval`) — regression for the
 *    piped-stdin bug: an approval prompt read from the shared stream when
 *    stdin is not a TTY used to consume the next queued command line as its
 *    answer — failing closed (unrecognized input is a "no") but silently
 *    eating a turn and saying nothing. The decision path is factored into
 *    `resolveApproval` so the non-TTY behaviour is unit-testable;
 *  - `/model <alias>` coordinator switching (`startRepl` with a scripted
 *    session factory): the session-loop plumbing is exercised with no live
 *    provider, pinning that a switch ends the current session and opens a
 *    fresh one on the requested model with the previous session carried
 *    forward as its `resumeFrom`.
 *  - markdown rendering (SPEC S1): the hand-rolled renderer, construct by
 *    construct, plus the TTY/non-TTY split — raw streaming on a pipe,
 *    buffered-then-rendered segments on a terminal.
 *  - the thinking display: the `✱ thinking` header that opens each contiguous
 *    run, the flush that keeps on-screen order equal to emission order despite
 *    assistant text being buffered, and the TTY gate on its dim styling.
 *  - the turn heartbeat: the pure frame formatter, the heartbeat object driven
 *    by an injected clock and timer (no real time passes, nothing to hang on),
 *    and the flow-level guarantee that a piped run never sees a frame, a
 *    carriage return, or an erase sequence.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  AgentEvent,
  AgentSession,
  ApprovalRequest,
  PermissionEvaluator,
  ResolvedModel,
  SessionRef,
  TurnUsage,
} from "../types.js";
import { approvalScopeFor } from "../tools/index.js";
import { defaultConfig } from "../config/defaults.js";
import type { ModelRegistry } from "../models/registry.js";
import type { EngineRegistry } from "../engines/index.js";
import { createEvaluator } from "../permissions/evaluator.js";
import type { SessionBudget } from "../usage/budget.js";
import { ToolContextStore, type Harness } from "./wire.js";
import {
  createHeartbeat,
  createLineReader,
  formatHeartbeatFrame,
  formatLastResultHeader,
  formatStatusLine,
  formatThinkingHeader,
  formatThinkingText,
  formatToolCallLine,
  formatToolResultLine,
  renderMarkdown,
  resolveApproval,
  startRepl,
  type LineReader,
} from "./repl.js";

const REQUEST: ApprovalRequest = {
  toolName: "Bash",
  input: { command: "echo hi" },
  decision: { verdict: "ask", rule: "Bash(echo *)", reason: "shell command" },
};
const SCOPE = approvalScopeFor(REQUEST.toolName, REQUEST.input, REQUEST.decision);

/** A reader fed from a pipe, exactly how piped REPL stdin behaves. */
function pipedReader(...lines: string[]): LineReader {
  const input = new PassThrough();
  const rl = createInterface({ input, terminal: false });
  const reader = createLineReader(rl);
  for (const line of lines) input.write(`${line}\n`);
  input.end();
  return reader;
}

const stdin = process.stdin as unknown as { isTTY?: boolean };
const originalIsTTY = stdin.isTTY;
let wrote = "";

beforeEach(() => {
  wrote = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    wrote += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  stdin.isTTY = originalIsTTY;
});

describe("resolveApproval", () => {
  it("with piped stdin, fails closed with a visible reason and leaves the next line to run as a turn", async () => {
    stdin.isTTY = false;
    const reader = pipedReader("do-the-thing", "next-command");

    // What startRepl's main loop does first: the "command-needing-approval"
    // line opens a turn, during which an approval is required.
    expect(await reader.read()).toBe("do-the-thing");

    const setCancel = vi.fn();
    const outcome = await resolveApproval({ request: REQUEST, scope: SCOPE, reader, setCancel });

    expect(outcome).toMatchObject({ granted: false, reason: expect.stringMatching(/TTY/) });
    // Denial-shaped explanation, not a silent swallow.
    expect(wrote).toContain("stdin is not a TTY");
    expect(wrote).toContain("No queued input was consumed");
    // No prompt was shown, nothing read from the shared stream, no cancel wired.
    expect(wrote).not.toContain("braid needs approval to run");
    expect(setCancel).not.toHaveBeenCalled();

    // The queued command is intact and runs as the next turn.
    expect(await reader.read()).toBe("next-command");
    expect(await reader.read()).toBeNull();
  });

  it("reads an approval answer from the shared reader on a TTY", async () => {
    stdin.isTTY = true;
    const reader = pipedReader("y");

    const outcome = await resolveApproval({ request: REQUEST, scope: SCOPE, reader, setCancel: vi.fn() });

    expect(outcome).toEqual({ granted: true });
    expect(wrote).toContain("braid needs approval to run Bash");
    expect(wrote).toContain("braid: approved (this call only).");
  });

  it("registers and clears the Ctrl-C canceller around a TTY read", async () => {
    stdin.isTTY = true;
    const reader = pipedReader("n");

    let current: (() => void) | undefined = undefined;
    const setCancel = vi.fn((fn: (() => void) | undefined) => {
      current = fn;
    });

    const outcome = await resolveApproval({ request: REQUEST, scope: SCOPE, reader, setCancel });

    // Registered for the read, then cleared in the finally.
    expect(setCancel).toHaveBeenCalledTimes(2);
    expect(current).toBeUndefined();
    expect(outcome).toEqual({ granted: false, reason: "the user declined at the approval prompt" });
    expect(wrote).toContain("braid: refused.");
  });

  it("a/always grants with session memory on a TTY", async () => {
    stdin.isTTY = true;
    const reader = pipedReader("always");

    const outcome = await resolveApproval({ request: REQUEST, scope: SCOPE, reader, setCancel: vi.fn() });

    expect(outcome).toEqual({ granted: true, remember: "session" });
  });

  it("EOF at an approval prompt declines, matching the interactive default", async () => {
    stdin.isTTY = true;
    const reader = pipedReader();

    const outcome = await resolveApproval({ request: REQUEST, scope: SCOPE, reader, setCancel: vi.fn() });

    expect(outcome).toEqual({ granted: false, reason: "the user declined at the approval prompt" });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Status footer — subscription vs. metered turns (Item A)
// ─────────────────────────────────────────────────────────────────────────────

describe("formatStatusLine", () => {
  const STATUS_MODEL: ResolvedModel = {
    alias: "fable",
    engine: "anthropic",
    id: "claude-fable-5",
    configuredId: "claude-fable-5",
    params: {},
  };

  function usage(overrides: Partial<TurnUsage> = {}): TurnUsage {
    return { tokensIn: 812, tokensOut: 64, tokensCached: 0, costUsd: 0, ...overrides };
  }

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

  it("collapses to a single 'subscription' segment on a subscription (Anthropic) turn", () => {
    // No cost seen, no budget: the old code rendered both the cost segment
    // and the budget segment as literal "subscription", printing the word
    // twice. Only one should survive.
    const line = formatStatusLine(STATUS_MODEL, usage(), false, undefined);
    expect(line).toBe("[fable · 812 in / 64 out · subscription]");
    expect(line.match(/subscription/g)).toHaveLength(1);
  });

  it("keeps both the cost and budget segments on a metered turn — they carry different information", () => {
    const flash: ResolvedModel = {
      alias: "flash",
      engine: "openrouter",
      id: "deepseek/deepseek-v4-flash",
      configuredId: "deepseek/deepseek-v4-flash",
      params: {},
    };
    const line = formatStatusLine(
      flash,
      usage({ tokensIn: 100, tokensOut: 50, costUsd: 0.0042 }),
      true,
      fakeBudget(),
    );
    expect(line).toBe("[flash · 100 in / 50 out · $0.0042 · $0.43/$5.00 session · $2.10/$20.00 today]");
  });

  it("inserts the cached-tokens segment only when tokens were actually cached", () => {
    const withCache = formatStatusLine(STATUS_MODEL, usage({ tokensCached: 128 }), false, undefined);
    expect(withCache).toBe("[fable · 812 in / 64 out · 128 cached · subscription]");

    const withoutCache = formatStatusLine(STATUS_MODEL, usage({ tokensCached: 0 }), false, undefined);
    expect(withoutCache).not.toContain("cached");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `/model <alias>` coordinator switching
// ─────────────────────────────────────────────────────────────────────────────

const FABLE: ResolvedModel = {
  alias: "fable",
  engine: "anthropic",
  id: "claude-fable-5",
  configuredId: "claude-fable-5",
  params: {},
};
const FLASH: ResolvedModel = {
  alias: "flash",
  engine: "openrouter",
  id: "deepseek/deepseek-v4-flash",
  configuredId: "deepseek/deepseek-v4-flash",
  params: {},
};

function fakeRegistry(models: ResolvedModel[]): ModelRegistry {
  const byAlias = new Map(models.map((m) => [m.alias, m] as const));
  return {
    warnings: [],
    list: () => [...byAlias.values()],
    resolve(selector: string): ResolvedModel {
      const hit = byAlias.get(selector);
      if (hit) return hit;
      throw new Error(`Unknown model alias "${selector}".`);
    },
  };
}

/** The harness, minus engines: this suite drives `startRepl`'s loop with a
 *  scripted session factory, so the engine registry is never consulted. */
function fakeHarness(permissions: PermissionEvaluator): Harness {
  const engines: EngineRegistry = {
    engines: {},
    get: () => {
      throw new Error("no engine registered");
    },
    tryGet: () => undefined,
    has: () => false,
    register: () => {},
  };
  return {
    config: defaultConfig,
    models: fakeRegistry([FABLE, FLASH]),
    engines,
    tools: [],
    contexts: new ToolContextStore("/repo", permissions),
    runTool: async () => ({ output: "ok", isError: false }),
    warnings: [],
    async dispose() {},
  };
}

function scriptedSession(model: ResolvedModel): AgentSession {
  return {
    ref: { sessionId: `engine-${model.alias}`, projectHash: "proj" },
    model,
    send(): AsyncIterable<AgentEvent> {
      return (async function* () {
        yield { type: "done", stopReason: "end_turn", text: `answered on ${model.alias}` };
      })();
    },
    async interrupt() {},
    async dispose() {},
  };
}

type SessionCall = { model: ResolvedModel; resumeFrom: SessionRef | undefined };

describe("/model coordinator switching", () => {
  const PERMS = createEvaluator({ allow: [], deny: [], ask: [] });
  let calls: SessionCall[];
  let stderr = "";
  let home: string;

  /** Run `startRepl` over piped lines with the scripted session factory. */
  async function run(lines: string[], model: ResolvedModel = FABLE): Promise<void> {
    const input = new PassThrough();
    for (const line of lines) input.write(`${line}\n`);
    input.end();
    await startRepl({
      harness: fakeHarness(PERMS),
      model,
      system: "You are the coordinator.",
      permissions: PERMS,
      cwd: "/repo",
      sessionId: "S0",
      projectHash: "proj",
      home,
      skills: [],
      input,
      startSession: async (m, resumeFrom) => {
        calls.push({ model: m, resumeFrom });
        return scriptedSession(m);
      },
    });
  }

  beforeEach(() => {
    wrote = "";
    stderr = "";
    calls = [];
    home = mkdtempSync(join(tmpdir(), "braid-repl-"));
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("switches the coordinator by ending the session and resuming under a new id", async () => {
    await run(["hello", "/model flash", "again", "/model flash", "/exit"]);

    // One fresh session, then one per switch...
    expect(calls).toHaveLength(3);
    expect(calls[0]?.model).toBe(FABLE);
    expect(calls[0]?.resumeFrom).toBeUndefined();
    // ...the first switch carries the original transcript forward...
    expect(calls[1]?.model).toBe(FLASH);
    expect(calls[1]?.resumeFrom).toEqual({ sessionId: "S0", projectHash: "proj" });
    // ...and the second carries the one `/model` just minted.
    const firstSwitchId = wrote.match(/new session (\S+)/)?.[1];
    expect(firstSwitchId).toBeTruthy();
    expect(calls[2]?.resumeFrom).toEqual({ sessionId: firstSwitchId, projectHash: "proj" });

    // The one-line notice names the new session, the new model, and the
    // continuity — the way `resume` announces itself.
    expect(wrote).toContain(`new session ${firstSwitchId} on flash, continued from S0`);
    expect(wrote).toContain(`continued from ${firstSwitchId}`);
  });

  it("keeps displaying the current model when /model has no argument", async () => {
    await run(["/model", "/exit"]);

    expect(calls).toHaveLength(1); // no switch
    expect(wrote).toContain("fable (anthropic: claude-fable-5)");
  });

  it("prints the valid aliases for an unknown model and does not switch", async () => {
    await run(["/model not-a-model", "/exit"]);

    expect(stderr).toContain('braid: unknown model "not-a-model"');
    expect(stderr).toContain("Available models: fable, flash");
    expect(calls).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Markdown rendering — SPEC S1, the hand-rolled renderer
// ─────────────────────────────────────────────────────────────────────────────

describe("renderMarkdown", () => {
  it("renders #-headings bold+underlined and strips the markers in plain text", () => {
    const input = "# One\n## Two\n### Three\n###### Six";
    const boldUnder = (s: string) => `\x1b[1m\x1b[4m${s}\x1b[0m`;
    expect(renderMarkdown(input, { ansi: true })).toBe(
      `${boldUnder("One")}\n${boldUnder("Two")}\n${boldUnder("Three")}\n${boldUnder("Six")}`,
    );
    expect(renderMarkdown(input, { ansi: false })).toBe("One\nTwo\nThree\nSix");
  });

  it("passes a hash with no following space through literally", () => {
    expect(renderMarkdown("#NoSpace", { ansi: true })).toBe("#NoSpace");
    expect(renderMarkdown("#", { ansi: true })).toBe("#");
  });

  it("renders **bold** and *italic*, collapsing to plain text without ANSI", () => {
    const input = "a **bold** and an *italic* tail";
    expect(renderMarkdown(input, { ansi: true })).toBe(
      `a \x1b[1mbold\x1b[22m and an \x1b[3mitalic\x1b[22m tail`,
    );
    expect(renderMarkdown(input, { ansi: false })).toBe("a bold and an italic tail");
  });

  it("renders inline `code` with a distinct background", () => {
    const input = "run `npm test` now";
    expect(renderMarkdown(input, { ansi: true })).toBe(`run \x1b[48;5;236mnpm test\x1b[49m now`);
    expect(renderMarkdown(input, { ansi: false })).toBe("run npm test now");
  });

  it("renders links as `label (url)` and url-only links as the bare url", () => {
    expect(renderMarkdown("[docs](https://braid.dev)", { ansi: true })).toBe(
      `\x1b[4mdocs\x1b[24m (https://braid.dev)`,
    );
    expect(renderMarkdown("[docs](https://braid.dev)", { ansi: false })).toBe("docs (https://braid.dev)");
    expect(renderMarkdown("[https://braid.dev](https://braid.dev)", { ansi: false })).toBe(
      "https://braid.dev",
    );
  });

  it("renders fenced code blocks dimmed, verbatim, with no syntax highlighting", () => {
    const input = "before\n```ts\nconst x = 1;\n**not styled**\n```\nafter";
    expect(renderMarkdown(input, { ansi: true })).toBe(
      "before\n" +
        `\x1b[2mconst x = 1;\x1b[22m\n` +
        `\x1b[2m**not styled**\x1b[22m\n` +
        "after",
    );
    expect(renderMarkdown(input, { ansi: false })).toBe("before\nconst x = 1;\n**not styled**\nafter");
  });

  it("an unclosed fence cannot crash the renderer or eat content", () => {
    const input = "```\nline one\nline two";
    // Closes implicitly at end of input; both body lines survive.
    expect(renderMarkdown(input, { ansi: true })).toBe(`\x1b[2mline one\x1b[22m\n\x1b[2mline two\x1b[22m`);
    expect(renderMarkdown(input, { ansi: false })).toBe("line one\nline two");
  });

  it("keeps - and 1. list markers, preserving indentation", () => {
    const input = "- one\n  - nested\n1. first\n2. second";
    expect(renderMarkdown(input, { ansi: false })).toBe("- one\n  - nested\n1. first\n2. second");
    // Markers are plain in ANSI mode too — the emphasis is in the content.
    expect(renderMarkdown(input, { ansi: true })).toBe("- one\n  - nested\n1. first\n2. second");
  });

  it("dims > blockquotes", () => {
    expect(renderMarkdown("> a quote", { ansi: true })).toBe(`\x1b[2m> a quote\x1b[22m`);
    expect(renderMarkdown("> a quote", { ansi: false })).toBe("> a quote");
  });

  it("renders ---, *** and ___ horizontal rules", () => {
    const rule = "─".repeat(40);
    for (const marker of ["---", "***", "___"]) {
      expect(renderMarkdown(marker, { ansi: true })).toBe(`\x1b[2m${rule}\x1b[0m`);
      expect(renderMarkdown(marker, { ansi: false })).toBe(rule);
    }
  });

  it("passes stray * and * markers through literally", () => {
    expect(renderMarkdown("a * b", { ansi: true })).toBe("a * b");
    expect(renderMarkdown("*", { ansi: true })).toBe("*");
  });

  it("emits ANSI only when stdout is a TTY; plain text otherwise (default detection)", () => {
    const stdout = process.stdout as unknown as { isTTY?: boolean };
    const original = stdout.isTTY;
    try {
      stdout.isTTY = true;
      expect(renderMarkdown("# hi")).toContain("\x1b[1m");
      stdout.isTTY = false;
      expect(renderMarkdown("# hi")).not.toContain("\x1b[");
    } finally {
      stdout.isTTY = original;
    }
  });

  it("renders huge input without crashing", () => {
    const huge = "**x** and `c` and # h\n".repeat(10_000);
    const out = renderMarkdown(huge, { ansi: true });
    expect(out.length).toBeGreaterThan(huge.length);
    expect(out).toContain("\x1b[1mx\x1b[22m");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Tool-call lines and collapsed results (SPEC §6.11)
// ─────────────────────────────────────────────────────────────────────────────

describe("formatToolCallLine", () => {
  it("names the tool and summarizes its arguments on one line", () => {
    expect(formatToolCallLine("Bash", { command: "echo hi" }, false)).toBe("● Bash(command: echo hi)");
    expect(formatToolCallLine("Read", { file_path: "/a.ts", limit: 5 }, false)).toBe(
      "● Read(file_path: /a.ts, limit: 5)",
    );
  });

  it("styles the marker and name with ANSI on a TTY", () => {
    const line = formatToolCallLine("Bash", { command: "echo hi" }, true);
    expect(line).toContain("\x1b[36m●\x1b[39m");
    expect(line).toContain("\x1b[1mBash\x1b[22m");
    expect(line).toContain("command: echo hi");
  });

  it("truncates a huge argument to an excerpt plus its real size", () => {
    const line = formatToolCallLine("Write", { file_path: "/f.txt", content: "x".repeat(5000) }, false);
    expect(line.length).toBeLessThan(400);
    expect(line).toContain("5000 chars");
  });

  it("renders empty and non-object inputs without crashing", () => {
    expect(formatToolCallLine("Skill", {}, false)).toBe("● Skill()");
    expect(formatToolCallLine("Skill", null, false)).toBe("● Skill()");
    expect(formatToolCallLine("Skill", "run", false)).toBe("● Skill(run)");
  });
});

describe("formatToolResultLine", () => {
  it("collapses multi-line output to its first line plus a count", () => {
    expect(formatToolResultLine("one\ntwo\nthree", false, false)).toBe("  ⎿ one (+2 more lines)");
    expect(formatToolResultLine("one\ntwo", false, false)).toBe("  ⎿ one (+1 more line)");
    expect(formatToolResultLine("only", false, false)).toBe("  ⎿ only");
  });

  it("skips leading blank lines when picking the preview", () => {
    expect(formatToolResultLine("\n\nreal output\n", false, false)).toBe("  ⎿ real output");
  });

  it("renders empty output honestly", () => {
    expect(formatToolResultLine("", false, false)).toBe("  ⎿ (no output)");
    expect(formatToolResultLine("  \n ", false, false)).toBe("  ⎿ (no output)");
  });

  it("truncates a very long first line", () => {
    const line = formatToolResultLine("y".repeat(500), false, false);
    expect(line.length).toBeLessThan(200);
    expect(line).toContain("…");
  });

  it("marks an error result, red on a TTY", () => {
    expect(formatToolResultLine("boom", true, false)).toBe("  ⎿ error: boom");
    const ansi = formatToolResultLine("boom", true, true);
    expect(ansi).toContain("\x1b[31m");
    expect(ansi).toContain("error: boom");
  });

  it("dims a success result on a TTY", () => {
    expect(formatToolResultLine("ok", false, true)).toBe("\x1b[2m  ⎿ ok\x1b[22m");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Markdown turn flow — raw streaming off a TTY, buffered rendering on one
// ─────────────────────────────────────────────────────────────────────────────

/** A session whose turn streams the given text deltas then a `done`. */
function streamingSession(model: ResolvedModel, deltas: string[]): AgentSession {
  return {
    ref: { sessionId: `engine-${model.alias}`, projectHash: "proj" },
    model,
    send(): AsyncIterable<AgentEvent> {
      return (async function* () {
        for (const d of deltas) yield { type: "text_delta", text: d };
        yield { type: "done", stopReason: "end_turn", text: "" };
      })();
    },
    async interrupt() {},
    async dispose() {},
  };
}

describe("markdown turn flow", () => {
  const PERMS = createEvaluator({ allow: [], deny: [], ask: [] });
  let originalTTY: boolean | undefined;
  let stderr = "";
  let home: string;
  let calls: SessionCall[];

  /** Run one turn over piped stdin with `isTTY` as the reported stdout TTY. */
  async function run(deltas: string[], tty: boolean): Promise<void> {
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = tty;
    const input = new PassThrough();
    input.write("go\n");
    input.end();
    await startRepl({
      harness: fakeHarness(PERMS),
      model: FABLE,
      system: "You are the coordinator.",
      permissions: PERMS,
      cwd: "/repo",
      sessionId: "S0",
      projectHash: "proj",
      home,
      skills: [],
      input,
      startSession: async (m, resumeFrom) => {
        calls.push({ model: m, resumeFrom });
        return streamingSession(m, deltas);
      },
    });
  }

  beforeEach(() => {
    wrote = "";
    stderr = "";
    calls = [];
    home = mkdtempSync(join(tmpdir(), "braid-repl-"));
    originalTTY = (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = originalTTY;
  });

  it("streams raw deltas on a non-TTY stdout — partial text appears, no ANSI", async () => {
    await run(["# He", "llo **bold**", "```\ncode\n```"], false);

    // The raw partial first delta is visible: nothing was buffered or rendered.
    expect(wrote).toContain("# He");
    expect(wrote).toContain("```\ncode\n```");
    expect(wrote).not.toContain("\x1b[");
  });

  it("buffers and renders the whole segment at turn end on a TTY", async () => {
    await run(["# He", "llo\n\n**bold**", "tail"], true);

    // No raw markdown and no partial delta made it to the screen...
    expect(wrote).not.toContain("# He");
    expect(wrote).not.toContain("**bold**");
    // ...only the formatted segment: bold+underline heading, bold span.
    expect(wrote).toContain("\x1b[1m\x1b[4mHello\x1b[0m");
    expect(wrote).toContain("\x1b[1mbold\x1b[22m");
  });

  it("flushes a formatted segment at a tool-call boundary, not just at turn end", async () => {
    const session = {
      ref: { sessionId: "engine-fable", projectHash: "proj" },
      model: FABLE,
      send(): AsyncIterable<AgentEvent> {
        return (async function* () {
          yield { type: "text_delta", text: "# One" };
          yield { type: "tool_call", id: "t1", name: "Bash", input: { command: "echo hi" } };
          yield { type: "tool_result", id: "t1", name: "Bash", output: "hi\nthere", isError: false };
          yield { type: "text_delta", text: "# Two" };
          yield { type: "done", stopReason: "end_turn", text: "" };
        })();
      },
      async interrupt() {},
      async dispose() {},
    };
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = true;
    const input = new PassThrough();
    input.write("go\n");
    input.end();
    await startRepl({
      harness: fakeHarness(PERMS),
      model: FABLE,
      system: "You are the coordinator.",
      permissions: PERMS,
      cwd: "/repo",
      sessionId: "S0",
      projectHash: "proj",
      home,
      skills: [],
      input,
      startSession: async (m, resumeFrom) => ({ ...session, ref: { ...session.ref }, model: m }),
    });

    // The pre-tool segment renders as a heading, and the final segment too;
    // neither was streamed raw.
    expect(wrote).toContain("\x1b[1m\x1b[4mOne\x1b[0m");
    expect(wrote).toContain("\x1b[1m\x1b[4mTwo\x1b[0m");
    expect(wrote).not.toContain("# One");
    expect(wrote).not.toContain("# Two");

    // The tool call names itself WITH its arguments, and the result collapses
    // to its first line plus a fold count — not the bare `· Bash` of old.
    expect(stderr).toContain("\x1b[1mBash\x1b[22m(command: echo hi)");
    expect(stderr).toContain("⎿ hi (+1 more line)");
  });

  it("re-styles the submitted input line on a TTY so user turns read distinctly", async () => {
    await run(["reply"], true);

    // Cursor stepped back over the echoed row and reprinted it dim cyan.
    expect(wrote).toContain("\x1b[1A\x1b[0J\x1b[2m\x1b[36m> go\x1b[0m\n");
  });

  it("leaves piped input untouched — no cursor movement off a TTY", async () => {
    await run(["reply"], false);

    expect(wrote).not.toContain("\x1b[1A");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Thinking display — labelled run, ordered against buffered text, TTY-gated ANSI
// ─────────────────────────────────────────────────────────────────────────────

describe("formatThinkingHeader / formatThinkingText", () => {
  it("labels the run, dim only on a TTY", () => {
    expect(formatThinkingHeader(false)).toBe("✱ thinking");
    expect(formatThinkingHeader(true)).toBe("\x1b[2m✱ thinking\x1b[22m");
  });

  it("passes chunk text through untouched off a TTY and dims it on one", () => {
    expect(formatThinkingText("weighing options", false)).toBe("weighing options");
    expect(formatThinkingText("weighing options", true)).toBe("\x1b[2mweighing options\x1b[22m");
  });

  it("renders an empty chunk as nothing, not a bare escape pair", () => {
    expect(formatThinkingText("", true)).toBe("");
    expect(formatThinkingText("", false)).toBe("");
  });
});

/** A session whose turn replays exactly the given events. */
function eventSession(model: ResolvedModel, events: AgentEvent[]): AgentSession {
  return {
    ref: { sessionId: `engine-${model.alias}`, projectHash: "proj" },
    model,
    send(): AsyncIterable<AgentEvent> {
      return (async function* () {
        for (const ev of events) yield ev;
      })();
    },
    async interrupt() {},
    async dispose() {},
  };
}

const ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

describe("thinking display", () => {
  const PERMS = createEvaluator({ allow: [], deny: [], ask: [] });
  let originalTTY: boolean | undefined;
  let stderr = "";
  /** stdout and stderr in emission order — the only way to assert that the
   *  text a user saw came before the thinking header that followed it. */
  let combined = "";
  let home: string;

  async function run(events: AgentEvent[], tty: boolean): Promise<void> {
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = tty;
    const input = new PassThrough();
    input.write("go\n");
    input.end();
    await startRepl({
      harness: fakeHarness(PERMS),
      model: FABLE,
      system: "You are the coordinator.",
      permissions: PERMS,
      cwd: "/repo",
      sessionId: "S0",
      projectHash: "proj",
      home,
      skills: [],
      input,
      startSession: async (m) => eventSession(m, events),
    });
  }

  beforeEach(() => {
    wrote = "";
    stderr = "";
    combined = "";
    home = mkdtempSync(join(tmpdir(), "braid-repl-"));
    originalTTY = (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      wrote += String(chunk);
      combined += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      combined += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = originalTTY;
  });

  it("flushes buffered text before thinking, so on-screen order matches emission order", async () => {
    await run(
      [
        { type: "text_delta", text: "text emitted first\n" },
        { type: "thinking_delta", text: "weighing options" },
        { type: "thinking_delta", text: " a little more" },
        { type: "text_delta", text: "text emitted last\n" },
        { type: "done", stopReason: "end_turn", text: "" },
      ],
      true,
    );

    const first = combined.indexOf("text emitted first");
    const header = combined.indexOf("✱ thinking");
    const last = combined.indexOf("text emitted last");
    expect(first).toBeGreaterThanOrEqual(0);
    expect(header).toBeGreaterThan(first);
    expect(last).toBeGreaterThan(header);
  });

  it("prints the ✱ thinking header exactly once for a contiguous run, dim on a TTY", async () => {
    await run(
      [
        { type: "thinking_delta", text: "one" },
        { type: "thinking_delta", text: " two" },
        { type: "thinking_delta", text: " three" },
        { type: "done", stopReason: "end_turn", text: "" },
      ],
      true,
    );

    expect(stderr.match(/✱ thinking/g)).toHaveLength(1);
    expect(stderr).toContain("\x1b[2m✱ thinking\x1b[22m\n");
    // The run reads as one paragraph of dim prose under its own header, and
    // the run is closed off before the status footer lands.
    expect(stderr.replace(ANSI, "")).toContain("✱ thinking\none two three\n");
  });

  it("opens a second header when another event interrupts the run", async () => {
    await run(
      [
        { type: "thinking_delta", text: "before the call" },
        { type: "tool_call", id: "t1", name: "Bash", input: { command: "echo hi" } },
        { type: "tool_result", id: "t1", name: "Bash", output: "hi", isError: false },
        { type: "thinking_delta", text: "after the call" },
        { type: "done", stopReason: "end_turn", text: "" },
      ],
      true,
    );

    expect(stderr.match(/✱ thinking/g)).toHaveLength(2);
    // The unterminated first run got its closing newline, so the tool-call
    // line starts on a clean line rather than trailing the reasoning.
    const plain = stderr.replace(ANSI, "");
    expect(plain).toContain("before the call\n");
    expect(plain).toMatch(/before the call\n+● Bash\(command: echo hi\)/);
  });

  it("emits no ANSI at all for thinking on a non-TTY stderr", async () => {
    await run(
      [
        { type: "thinking_delta", text: "reasoning quietly" },
        { type: "thinking_delta", text: " and some more" },
        { type: "done", stopReason: "end_turn", text: "" },
      ],
      false,
    );

    expect(stderr).toContain("✱ thinking\nreasoning quietly and some more\n");
    expect(stderr).not.toContain("\x1b[");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Heartbeat — the turn's proof of life (Item C)
// ─────────────────────────────────────────────────────────────────────────────

describe("formatHeartbeatFrame", () => {
  it("counts whole elapsed seconds below a minute", () => {
    expect(formatHeartbeatFrame(0)).toBe("✻ 0s");
    expect(formatHeartbeatFrame(999)).toBe("✻ 0s");
    expect(formatHeartbeatFrame(1000)).toBe("✻ 1s");
    expect(formatHeartbeatFrame(12_400)).toBe("✻ 12s");
    expect(formatHeartbeatFrame(59_999)).toBe("✻ 59s");
  });

  it("switches to `Nm SSs` at a minute, zero-padding the seconds so the field stops jittering", () => {
    expect(formatHeartbeatFrame(60_000)).toBe("✻ 1m 00s");
    expect(formatHeartbeatFrame(65_000)).toBe("✻ 1m 05s");
    expect(formatHeartbeatFrame(125_500)).toBe("✻ 2m 05s");
    // Minutes are never rolled up into hours: a turn this long is a pathology
    // the human should see stated plainly.
    expect(formatHeartbeatFrame(3_600_000)).toBe("✻ 60m 00s");
  });

  it("clamps a negative or non-finite elapsed value instead of rendering NaN", () => {
    expect(formatHeartbeatFrame(-5000)).toBe("✻ 0s");
    expect(formatHeartbeatFrame(Number.NaN)).toBe("✻ 0s");
    expect(formatHeartbeatFrame(Number.POSITIVE_INFINITY)).toBe("✻ 0s");
  });
});

/**
 * A heartbeat wired to an injected clock and timer: no real time passes and no
 * real interval is ever armed, so the on-TTY behaviour is asserted exactly and
 * a forgotten `clearInterval` cannot hang the suite.
 */
function heartbeatHarness(tty: boolean) {
  const chunks: string[] = [];
  let ms = 0;
  let tick: (() => void) | undefined;
  let armCount = 0;
  let disarmCount = 0;
  let unrefCount = 0;

  const heartbeat = createHeartbeat({
    tty,
    write: (chunk) => {
      chunks.push(chunk);
    },
    now: () => ms,
    intervalMs: 1000,
    setIntervalImpl: (fn) => {
      tick = fn;
      armCount += 1;
      return {
        unref: () => {
          unrefCount += 1;
        },
      };
    },
    clearIntervalImpl: () => {
      tick = undefined;
      disarmCount += 1;
    },
  });

  return {
    heartbeat,
    chunks,
    /** One real second: advance the clock, then fire the interval if armed. */
    tickSecond(): void {
      ms += 1000;
      tick?.();
    },
    /** Time passing with no interval firing — a pause, or a slow tool. */
    advance(by: number): void {
      ms += by;
    },
    get armed(): boolean {
      return tick !== undefined;
    },
    get armCount(): number {
      return armCount;
    },
    get disarmCount(): number {
      return disarmCount;
    },
    get unrefCount(): number {
      return unrefCount;
    },
    get out(): string {
      return chunks.join("");
    },
  };
}

const ERASE = "\r\x1b[2K";

describe("createHeartbeat", () => {
  it("is completely inert off a TTY — not a frame, a carriage return, or an erase", () => {
    const h = heartbeatHarness(false);

    h.heartbeat.start();
    h.tickSecond();
    h.tickSecond();
    h.heartbeat.clear();
    h.heartbeat.pause();
    h.heartbeat.resume();
    h.heartbeat.stop();

    expect(h.chunks).toEqual([]);
    expect(h.armCount).toBe(0);
  });

  it("draws no frame until the first interval fires, then redraws in place with no newline", () => {
    const h = heartbeatHarness(true);

    h.heartbeat.start();
    // A turn that finishes inside the first second prints nothing at all.
    expect(h.chunks).toEqual([]);

    h.tickSecond();
    expect(h.chunks).toEqual([`${ERASE}\x1b[2m✻ 1s\x1b[22m`]);

    h.tickSecond();
    expect(h.chunks[1]).toBe(`${ERASE}\x1b[2m✻ 2s\x1b[22m`);
    // In place: every frame is prefixed by the erase and ends without a newline.
    expect(h.out).not.toContain("\n");
  });

  it("clear() erases a drawn frame exactly once and writes nothing into a clean line", () => {
    const h = heartbeatHarness(true);

    h.heartbeat.start();
    h.tickSecond();
    h.heartbeat.clear();
    expect(h.chunks[1]).toBe(ERASE);

    // Idempotent: the second call has no frame to erase, so it emits nothing —
    // which is what makes `writeOut`/`writeErr` free to call it on every write.
    h.heartbeat.clear();
    expect(h.chunks).toHaveLength(2);
  });

  it("pause() disarms and erases; resume() re-arms on the same turn clock", () => {
    const h = heartbeatHarness(true);

    h.heartbeat.start();
    h.tickSecond();
    h.heartbeat.pause();

    expect(h.armed).toBe(false);
    expect(h.disarmCount).toBe(1);
    expect(h.chunks[1]).toBe(ERASE);

    // The human spends five seconds at the approval prompt: no redraw can land
    // on the line they are typing, because nothing is armed to fire.
    h.advance(5000);
    expect(h.chunks).toHaveLength(2);

    h.heartbeat.resume();
    expect(h.armed).toBe(true);
    expect(h.armCount).toBe(2);

    // Elapsed is the TURN's, not the un-paused portion of it: the wait was
    // part of how long this turn has been running.
    h.tickSecond();
    expect(h.chunks[2]).toBe(`${ERASE}\x1b[2m✻ 7s\x1b[22m`);
  });

  it("stop() disarms, unrefs, erases, and makes resume() a no-op", () => {
    const h = heartbeatHarness(true);

    h.heartbeat.start();
    // Unref'd the moment it is armed, so a heartbeat can never be the reason
    // the process stays alive.
    expect(h.unrefCount).toBe(1);

    h.tickSecond();
    h.heartbeat.stop();
    expect(h.armed).toBe(false);
    expect(h.disarmCount).toBe(1);
    expect(h.chunks[1]).toBe(ERASE);

    // The turn is over: a stray resume (a late approval `finally`) must not
    // restart it, and a second stop must not write another erase.
    h.heartbeat.resume();
    h.heartbeat.stop();
    expect(h.armed).toBe(false);
    expect(h.chunks).toHaveLength(2);
  });
});

describe("heartbeat turn flow", () => {
  const PERMS = createEvaluator({ allow: [], deny: [], ask: [] });
  let originalTTY: boolean | undefined;
  /** stdout and stderr together: the heartbeat must be absent from BOTH. */
  let combined = "";
  let home: string;

  beforeEach(() => {
    combined = "";
    home = mkdtempSync(join(tmpdir(), "braid-repl-"));
    originalTTY = (process.stdout as unknown as { isTTY?: boolean }).isTTY;
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      combined += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      combined += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = originalTTY;
  });

  it("never emits a frame, a carriage return, or an erase sequence off a TTY", async () => {
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = false;
    const input = new PassThrough();
    input.write("go\n");
    input.end();
    await startRepl({
      harness: fakeHarness(PERMS),
      model: FABLE,
      system: "You are the coordinator.",
      permissions: PERMS,
      cwd: "/repo",
      sessionId: "S0",
      projectHash: "proj",
      home,
      skills: [],
      input,
      startSession: async (m) =>
        eventSession(m, [
          { type: "thinking_delta", text: "weighing options" },
          { type: "text_delta", text: "some reply text" },
          { type: "tool_call", id: "t1", name: "Bash", input: { command: "echo hi" } },
          { type: "tool_result", id: "t1", name: "Bash", output: "hi", isError: false },
          { type: "notice", level: "info", message: "a notice" },
          { type: "done", stopReason: "end_turn", text: "" },
        ]),
    });

    // The turn really ran — this is not vacuously clean output.
    expect(combined).toContain("some reply text");
    expect(combined).toContain("● Bash(command: echo hi)");
    // ...and carries no cursor control of any kind.
    expect(combined).not.toContain("\r");
    expect(combined).not.toContain("✻");
    expect(combined).not.toContain("\x1b[2K");
    expect(combined).not.toContain("\x1b[");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// `/last` — expand the most recent tool result (Item D)
// ─────────────────────────────────────────────────────────────────────────────

describe("formatLastResultHeader", () => {
  it("names the tool and the line count, plain off a TTY", () => {
    expect(formatLastResultHeader({ name: "Bash", output: "one\ntwo\nthree", isError: false }, false)).toBe(
      "⎿ Bash result — 3 lines",
    );
    expect(formatLastResultHeader({ name: "Bash", output: "only", isError: false }, false)).toBe(
      "⎿ Bash result — 1 line",
    );
  });

  it("appends an error marker for a failed result", () => {
    expect(formatLastResultHeader({ name: "Bash", output: "boom", isError: true }, false)).toBe(
      "⎿ Bash result — 1 line, error",
    );
  });

  it("dims the header on a TTY, never the body (the header is the only thing this function renders)", () => {
    const header = formatLastResultHeader({ name: "Bash", output: "a\nb", isError: false }, true);
    expect(header).toBe("\x1b[2m⎿ Bash result — 2 lines\x1b[22m");
  });
});

describe("/last flow", () => {
  const PERMS = createEvaluator({ allow: [], deny: [], ask: [] });
  let stderr = "";
  let home: string;

  /** Run `startRepl` on a TTY, scripting one turn's events then piped follow-up lines. */
  async function run(lines: string[], events: AgentEvent[]): Promise<void> {
    (process.stdout as unknown as { isTTY?: boolean }).isTTY = true;
    const input = new PassThrough();
    for (const line of lines) input.write(`${line}\n`);
    input.end();
    await startRepl({
      harness: fakeHarness(PERMS),
      model: FABLE,
      system: "You are the coordinator.",
      permissions: PERMS,
      cwd: "/repo",
      sessionId: "S0",
      projectHash: "proj",
      home,
      skills: [],
      input,
      startSession: async (m) => eventSession(m, events),
    });
  }

  beforeEach(() => {
    wrote = "";
    stderr = "";
    home = mkdtempSync(join(tmpdir(), "braid-repl-"));
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
      stderr += String(chunk);
      return true;
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("prints the full untruncated output the collapsed ⎿ line folded away", async () => {
    await run(
      ["go", "/last", "/exit"],
      [
        { type: "tool_call", id: "t1", name: "Bash", input: { command: "cat f" } },
        {
          type: "tool_result",
          id: "t1",
          name: "Bash",
          output: "line one\nline two\nline three",
          isError: false,
        },
        { type: "done", stopReason: "end_turn", text: "" },
      ],
    );

    // The turn's collapsed stderr line folded "line two" and "line three" away...
    expect(stderr).toContain("⎿ line one (+2 more lines)");
    // ...but /last's stdout header names the real size, and the body includes
    // every line, including the ones the collapsed view never showed.
    expect(wrote).toContain("⎿ Bash result — 3 lines");
    expect(wrote).toContain("line one\nline two\nline three");
  });

  it("tells the user plainly when no tool has run yet this session", async () => {
    await run(["/last", "/exit"], []);

    expect(wrote).toContain("braid: no tool result recorded yet in this session.");
  });
});
