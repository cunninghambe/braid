/**
 * Tests for the REPL's approval-answer path (`resolveApproval`).
 *
 * Regression for the piped-stdin bug: an approval prompt read from the shared
 * stream when stdin is not a TTY used to consume the next queued command line
 * as its answer — failing closed (unrecognized input is a "no") but silently
 * eating a turn and saying nothing. The decision path is factored into
 * `resolveApproval` so the non-TTY behaviour is unit-testable without a real
 * engine or terminal.
 */

import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApprovalRequest } from "../types.js";
import { approvalScopeFor } from "../tools/index.js";
import { createLineReader, resolveApproval, type LineReader } from "./repl.js";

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
