import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentEvent } from "../types.js";
import {
  appendEvent,
  appendTurnEnd,
  appendTurnStart,
  computeProjectHash,
  listSessions,
  messagesFromRecords,
  mostRecent,
  rebuildMessages,
  readTranscript,
  transcriptPath,
  type TranscriptRecord,
  writeSessionHeader,
} from "./store.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "braid-session-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe("computeProjectHash", () => {
  it("is a 12-character stable hex hash of the raw project path", () => {
    const h1 = computeProjectHash("C:\\Users\\cunni\\Documents\\Claude\\Projects\\braid");
    const h2 = computeProjectHash("C:\\Users\\cunni\\Documents\\Claude\\Projects\\braid");
    expect(h1).toMatch(/^[0-9a-f]{12}$/);
    expect(h1).toBe(h2);
  });

  it("differs for different paths", () => {
    expect(computeProjectHash("/a")).not.toBe(computeProjectHash("/b"));
  });

  it("matches the sha256-first-12-hex algorithm used by the OpenRouter engine's hashProject", async () => {
    const { createHash } = await import("node:crypto");
    const cwd = "/some/project/path";
    const expected = createHash("sha256").update(cwd).digest("hex").slice(0, 12);
    expect(computeProjectHash(cwd)).toBe(expected);
  });
});

describe("writing and reading a transcript", () => {
  const projectHash = "abc123def456";
  const sessionId = "session-1";

  async function writeFullSession(): Promise<void> {
    await writeSessionHeader({
      sessionId,
      projectHash,
      model: "flash",
      cwd: "/repo",
      label: "test-writer",
      parentSessionId: "parent-1",
      spawnedBy: "call_1",
      startedAt: "2026-08-05T10:00:00.000Z",
      homeDir: home,
    });
    await appendTurnStart(projectHash, sessionId, { type: "text", text: "hello" }, home);
    await appendEvent(projectHash, sessionId, { type: "text_delta", text: "hi " }, home);
    await appendEvent(projectHash, sessionId, { type: "text_delta", text: "there" }, home);
    await appendEvent(projectHash, sessionId, { type: "done", stopReason: "end_turn", text: "hi there" }, home);
    await appendTurnEnd(projectHash, sessionId, "end_turn", home);
  }

  it("writes records to the expected path", async () => {
    await writeFullSession();
    const path = transcriptPath(projectHash, sessionId, home);
    const text = await readFile(path, "utf8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    // header, turn_start, 2x text_delta, done, turn_end
    expect(lines).toHaveLength(6);
    expect(JSON.parse(lines[0]!).kind).toBe("header");
  });

  it("readTranscript finds the session by id alone, without needing the project hash", async () => {
    await writeFullSession();
    const records = await readTranscript(sessionId, home);
    expect(records).toHaveLength(6);
    expect(records[0]).toMatchObject({ kind: "header", model: "flash", label: "test-writer" });
    expect(records[1]).toMatchObject({ kind: "turn_start" });
    expect(records[5]).toMatchObject({ kind: "turn_end", stopReason: "end_turn" });
  });

  it("returns an empty array for an unknown session id", async () => {
    const records = await readTranscript("does-not-exist", home);
    expect(records).toEqual([]);
  });

  it("listSessions surfaces header metadata and sorts most-recent first", async () => {
    await writeSessionHeader({
      sessionId: "older",
      projectHash,
      model: "sonnet",
      cwd: "/repo",
      startedAt: "2026-08-01T00:00:00.000Z",
      homeDir: home,
    });
    // Small delay so mtimes are distinguishable — Windows' scheduler tick can be ~15.6ms.
    await new Promise((r) => setTimeout(r, 50));
    await writeSessionHeader({
      sessionId: "newer",
      projectHash,
      model: "flash",
      cwd: "/repo",
      startedAt: "2026-08-05T00:00:00.000Z",
      homeDir: home,
    });

    const all = await listSessions(projectHash, home);
    expect(all.map((s) => s.sessionId)).toEqual(["newer", "older"]);
    expect(all[0]!.model).toBe("flash");
  });

  it("listSessions across all projects when projectHash is omitted", async () => {
    await writeSessionHeader({ sessionId: "p1s1", projectHash: "proj-one", model: "flash", cwd: "/a", homeDir: home });
    await writeSessionHeader({ sessionId: "p2s1", projectHash: "proj-two", model: "sonnet", cwd: "/b", homeDir: home });

    const all = await listSessions(undefined, home);
    const ids = all.map((s) => s.sessionId).sort();
    expect(ids).toEqual(["p1s1", "p2s1"]);
  });

  it("mostRecent returns the newest session in a project, or undefined if none", async () => {
    expect(await mostRecent("nonexistent-project", home)).toBeUndefined();
    await writeSessionHeader({ sessionId: "only-one", projectHash, model: "flash", cwd: "/repo", homeDir: home });
    const recent = await mostRecent(projectHash, home);
    expect(recent?.sessionId).toBe("only-one");
  });
});

describe("redaction", () => {
  const projectHash = "redact-proj";
  const sessionId = "redact-session";

  it("redacts sk- style keys embedded in a tool call's command", async () => {
    const event: AgentEvent = {
      type: "tool_call",
      id: "call_1",
      name: "Bash",
      input: { command: "curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz' https://api.example.com" },
    };
    await appendEvent(projectHash, sessionId, event, home);
    const [record] = await readTranscript(sessionId, home);
    const text = JSON.stringify(record);
    expect(text).not.toContain("sk-ant-api03-abcdefghijklmnopqrstuvwxyz");
    expect(text).toContain("[redacted]");
  });

  it("redacts GitHub, Slack, and AWS style tokens", async () => {
    await appendEvent(
      projectHash,
      sessionId,
      { type: "tool_result", id: "call_2", name: "Bash", output: "token=ghp_1234567890abcdefghijklmnopqrstuvwxyz isError=false", isError: false },
      home,
    );
    await appendEvent(
      projectHash,
      sessionId,
      { type: "tool_result", id: "call_3", name: "Bash", output: "slack xoxb-1234567890-abcdefghijklmnop", isError: false },
      home,
    );
    await appendEvent(
      projectHash,
      sessionId,
      { type: "tool_result", id: "call_4", name: "Bash", output: "aws key AKIAABCDEFGHIJKLMNOP", isError: false },
      home,
    );

    const records = await readTranscript(sessionId, home);
    const blob = JSON.stringify(records);
    expect(blob).not.toContain("ghp_1234567890abcdefghijklmnopqrstuvwxyz");
    expect(blob).not.toContain("xoxb-1234567890-abcdefghijklmnop");
    expect(blob).not.toContain("AKIAABCDEFGHIJKLMNOP");
  });

  it("redacts by key name (KEY/TOKEN/SECRET/PASSWORD) regardless of value shape", async () => {
    const event: AgentEvent = {
      type: "tool_call",
      id: "call_5",
      name: "mcp__example__set_credentials",
      input: { apiKey: "not-a-recognized-pattern-but-still-secret", clientSecret: { nested: "value" }, DB_PASSWORD: "hunter2", username: "alice" },
    };
    await appendEvent(projectHash, sessionId, event, home);
    const [record] = await readTranscript(sessionId, home);
    const asAny = record as unknown as { event: { input: Record<string, unknown> } };
    expect(asAny.event.input["apiKey"]).toBe("[redacted]");
    expect(asAny.event.input["clientSecret"]).toBe("[redacted]");
    expect(asAny.event.input["DB_PASSWORD"]).toBe("[redacted]");
    expect(asAny.event.input["username"]).toBe("alice"); // not sensitive, left alone
  });

  it("leaves ordinary content untouched", async () => {
    const event: AgentEvent = { type: "text_delta", text: "Just refactoring the login form, nothing secret here." };
    await appendEvent(projectHash, sessionId, event, home);
    const [record] = await readTranscript(sessionId, home);
    expect((record as { event: AgentEvent }).event).toEqual(event);
  });
});

describe("env-aware secret scrubbing", () => {
  const projectHash = "env-redact";

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("scrubs the value of a secret-named env var from a record on disk", async () => {
    const secret = "sk-or-v1-abc123def456ghi789jkl";
    vi.stubEnv("OPENROUTER_API_KEY", secret);
    const event: AgentEvent = {
      type: "tool_call",
      id: "call_env_1",
      name: "Bash",
      input: { command: `curl -H "Authorization: Bearer ${secret}" https://api.example.com` },
    };
    await appendEvent(projectHash, "env-session-1", event, home);
    const [record] = await readTranscript("env-session-1", home);
    const text = JSON.stringify(record);
    expect(text).not.toContain(secret);
    expect(text).toContain("[redacted]");
  });

  it("does not collect or scrub non-secret env vars (e.g. PATH)", async () => {
    const path = "/opt/braid/something/very/long/path-here";
    vi.stubEnv("PATH", path);
    const event: AgentEvent = {
      type: "tool_call",
      id: "call_env_2",
      name: "Bash",
      input: { command: `echo ${path}` },
    };
    await appendEvent(projectHash, "env-session-2", event, home);
    const [record] = await readTranscript("env-session-2", home);
    expect(JSON.stringify(record)).toContain(path);
  });

  it("scrubs a secret value containing regex metacharacters ($, (, .)", async () => {
    const secret = "s3cr$et(pa.ss)wo.rd";
    vi.stubEnv("BRAID_TEST_CREDENTIAL", secret);
    const event: AgentEvent = {
      type: "tool_call",
      id: "call_env_3",
      name: "Bash",
      input: { command: `curl -d '${secret}' https://api.example.com` },
    };
    await appendEvent(projectHash, "env-session-3", event, home);
    const [record] = await readTranscript("env-session-3", home);
    const text = JSON.stringify(record);
    expect(text).not.toContain(secret);
    expect(text).toContain("[redacted]");
  });

  it("ignores values shorter than 8 characters", async () => {
    const short = "shorty";
    vi.stubEnv("BRAID_TEST_API_KEY", short);
    const event: AgentEvent = { type: "tool_result", id: "call_env_4", name: "Bash", output: `my ${short} secret`, isError: false };
    await appendEvent(projectHash, "env-session-4", event, home);
    const [record] = await readTranscript("env-session-4", home);
    expect(JSON.stringify(record)).toContain(short);
  });
});

describe("rebuildMessages / messagesFromRecords", () => {
  it("turns a simple text turn into user + assistant messages", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "hello" } },
      { kind: "event", ts: "t2", event: { type: "text_delta", text: "hi " } },
      { kind: "event", ts: "t3", event: { type: "text_delta", text: "there" } },
      { kind: "event", ts: "t4", event: { type: "done", stopReason: "end_turn", text: "hi there" } },
      { kind: "turn_end", ts: "t5", stopReason: "end_turn" },
    ];
    const messages = messagesFromRecords(records);
    expect(messages).toEqual([
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi there" },
    ]);
  });

  it("replays a tool-call round trip into assistant(tool_calls) + tool + assistant", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "list files" } },
      { kind: "event", ts: "t2", event: { type: "tool_call", id: "call_1", name: "Glob", input: { pattern: "*.ts" } } },
      { kind: "event", ts: "t3", event: { type: "tool_result", id: "call_1", name: "Glob", output: "a.ts\nb.ts", isError: false } },
      { kind: "event", ts: "t4", event: { type: "text_delta", text: "Found 2 files." } },
      { kind: "event", ts: "t5", event: { type: "done", stopReason: "end_turn", text: "Found 2 files." } },
    ];
    const messages = messagesFromRecords(records);
    expect(messages).toEqual([
      { role: "user", content: "list files" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_1", type: "function", function: { name: "Glob", arguments: JSON.stringify({ pattern: "*.ts" }) } }],
      },
      { role: "tool", tool_call_id: "call_1", name: "Glob", content: "a.ts\nb.ts" },
      { role: "assistant", content: "Found 2 files." },
    ]);
  });

  it("handles multiple turns in one transcript", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "first" } },
      { kind: "event", ts: "t2", event: { type: "text_delta", text: "ok" } },
      { kind: "event", ts: "t3", event: { type: "done", stopReason: "end_turn", text: "ok" } },
      { kind: "turn_start", ts: "t4", input: { type: "text", text: "second" } },
      { kind: "event", ts: "t5", event: { type: "text_delta", text: "sure" } },
      { kind: "event", ts: "t6", event: { type: "done", stopReason: "end_turn", text: "sure" } },
    ];
    const messages = messagesFromRecords(records);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(messages[0]).toEqual({ role: "user", content: "first" });
    expect(messages[3]).toEqual({ role: "assistant", content: "sure" });
  });

  it("rebuildMessages(sessionId) reads the transcript from disk and rebuilds it", async () => {
    const projectHash = "resume-proj";
    const sessionId = "resume-session";
    await writeSessionHeader({ sessionId, projectHash, model: "flash", cwd: "/repo", homeDir: home });
    await appendTurnStart(projectHash, sessionId, { type: "text", text: "ping" }, home);
    await appendEvent(projectHash, sessionId, { type: "text_delta", text: "pong" }, home);
    await appendEvent(projectHash, sessionId, { type: "done", stopReason: "end_turn", text: "pong" }, home);

    const messages = await rebuildMessages(sessionId, home);
    expect(messages).toEqual([
      { role: "user", content: "ping" },
      { role: "assistant", content: "pong" },
    ]);
  });

  it("repairs a dangling tool call when the transcript ends mid-flight (process killed)", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "run a command" } },
      {
        kind: "event",
        ts: "t2",
        event: { type: "tool_call", id: "call_1", name: "Bash", input: { command: "sleep 100" } },
      },
      // transcript ends here — no tool_result, no done, no turn_end: the
      // process was killed while the tool was still running.
    ];
    const messages = messagesFromRecords(records);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({ role: "user", content: "run a command" });
    expect(messages[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call_1", type: "function", function: { name: "Bash", arguments: JSON.stringify({ command: "sleep 100" }) } },
      ],
    });
    expect(messages[2]).toMatchObject({ role: "tool", tool_call_id: "call_1", name: "Bash" });
    expect((messages[2] as { content: string }).content).toContain("interrupted");
  });

  it("repairs every dangling call when a whole batch is missing its results", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "do two things" } },
      { kind: "event", ts: "t2", event: { type: "tool_call", id: "call_a", name: "Read", input: { path: "a.ts" } } },
      { kind: "event", ts: "t3", event: { type: "tool_call", id: "call_b", name: "Read", input: { path: "b.ts" } } },
    ];
    const messages = messagesFromRecords(records);
    expect(messages).toHaveLength(4); // user, assistant(a,b), tool(a), tool(b)
    const assistant = messages[1] as { tool_calls?: Array<{ id: string }> };
    expect(assistant.tool_calls?.map((c) => c.id)).toEqual(["call_a", "call_b"]);
    const toolMessages = messages.slice(2) as Array<{ tool_call_id: string; content: string }>;
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(["call_a", "call_b"]);
    expect(toolMessages.every((m) => m.content.includes("interrupted"))).toBe(true);
  });

  it("repairs only the sibling call that is actually dangling", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "do two things" } },
      { kind: "event", ts: "t2", event: { type: "tool_call", id: "call_a", name: "Read", input: { path: "a.ts" } } },
      { kind: "event", ts: "t3", event: { type: "tool_result", id: "call_a", name: "Read", output: "1\tconst a=1;", isError: false } },
      { kind: "event", ts: "t4", event: { type: "tool_call", id: "call_b", name: "Read", input: { path: "b.ts" } } },
      // call_b never gets a result — interrupted right after the second call was issued.
    ];
    const messages = messagesFromRecords(records);
    expect(messages).toEqual([
      { role: "user", content: "do two things" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_a", type: "function", function: { name: "Read", arguments: JSON.stringify({ path: "a.ts" }) } }],
      },
      { role: "tool", tool_call_id: "call_a", name: "Read", content: "1\tconst a=1;" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "call_b", type: "function", function: { name: "Read", arguments: JSON.stringify({ path: "b.ts" }) } }],
      },
      {
        role: "tool",
        tool_call_id: "call_b",
        name: "Read",
        content: "[no result recorded: the session was interrupted before this tool call finished]",
      },
    ]);
  });

  it("does not touch a well-formed tool round trip that already has its result", () => {
    // Regression guard: the repair pass must not add anything when nothing is dangling.
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "list files" } },
      { kind: "event", ts: "t2", event: { type: "tool_call", id: "call_1", name: "Glob", input: { pattern: "*.ts" } } },
      { kind: "event", ts: "t3", event: { type: "tool_result", id: "call_1", name: "Glob", output: "a.ts", isError: false } },
      { kind: "event", ts: "t4", event: { type: "done", stopReason: "end_turn", text: "" } },
    ];
    const messages = messagesFromRecords(records);
    expect(messages).toHaveLength(3);
    expect(messages.filter((m) => m.role === "tool")).toHaveLength(1);
  });

  it("does not include a system message — that is reassembled fresh by the caller", () => {
    const records: TranscriptRecord[] = [
      { kind: "header", sessionId: "s", projectHash: "p", model: "flash", cwd: "/", startedAt: "t" },
      { kind: "turn_start", ts: "t1", input: { type: "text", text: "hi" } },
      { kind: "event", ts: "t2", event: { type: "done", stopReason: "end_turn", text: "" } },
    ];
    const messages = messagesFromRecords(records);
    expect(messages.some((m) => (m as { role: string }).role === "system")).toBe(false);
  });
});
