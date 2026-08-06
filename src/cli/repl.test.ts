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
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentEvent, AgentSession, ApprovalRequest, PermissionEvaluator, ResolvedModel, SessionRef } from "../types.js";
import { approvalScopeFor } from "../tools/index.js";
import { defaultConfig } from "../config/defaults.js";
import type { ModelRegistry } from "../models/registry.js";
import type { EngineRegistry } from "../engines/index.js";
import { createEvaluator } from "../permissions/evaluator.js";
import { ToolContextStore, type Harness } from "./wire.js";
import { createLineReader, resolveApproval, startRepl, type LineReader } from "./repl.js";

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
