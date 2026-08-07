/**
 * End-to-end: `braid -p "<prompt>"` against a fake OpenRouter server.
 *
 * These drive the whole pipeline the way a user does — config load, model
 * resolution, context assembly, permission gating, the engine's agentic loop,
 * real tool execution against real files, transcript append, and the usage
 * ledger — and assert on stdout/stderr, exit codes, and the files left on disk.
 * The only thing faked is the far side of the HTTP connection.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  allToolText,
  hasToolResults,
  lastUserText,
  startFakeOpenRouter,
  systemText,
  toolMessages,
  type FakeOpenRouter,
} from "./fake-openrouter.js";
import {
  E2E_CATALOG,
  createWorld,
  e2eConfig,
  ensureBuilt,
  eventsOf,
  parseJsonOutput,
  readLedger,
  readTranscripts,
  runBraid,
  writeProjectConfig,
  writeProjectFile,
  type E2eWorld,
} from "./harness.js";

let server: FakeOpenRouter;
let world: E2eWorld;

beforeAll(async () => {
  await ensureBuilt();
}, 240_000);

beforeEach(async () => {
  server = await startFakeOpenRouter({ catalog: E2E_CATALOG });
  world = await createWorld("run");
  await writeProjectConfig(world, e2eConfig());
});

afterEach(async () => {
  await server.close();
  await world.dispose();
});

// ─────────────────────────────────────────────────────────────────────────────

describe("headless run: tool call -> tool result -> final answer", () => {
  it("executes the tool, answers from its output, and records the run", async () => {
    const markerPath = await writeProjectFile(world, "marker.txt", "HELLO-FROM-E2E\n");

    server.setResponder((req) => {
      if (!hasToolResults(req)) {
        return {
          kind: "tool_calls",
          calls: [{ id: "call_read_1", name: "Read", arguments: { file_path: markerPath } }],
        };
      }
      const seen = allToolText(req);
      return {
        kind: "text",
        text: seen.includes("HELLO-FROM-E2E") ? "ANSWER: HELLO-FROM-E2E" : "ANSWER: MISSING",
      };
    });

    const result = await runBraid(world, ["-p", "read the marker file", "--allow", "Read"], {
      baseUrl: server.baseUrl,
    });

    // ── the user-visible answer ──────────────────────────────────────────────
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("ANSWER: HELLO-FROM-E2E");
    // Tool activity is announced on stderr so stdout stays the answer — the
    // call line names its arguments, the result collapses to a preview line.
    expect(result.stderr).toContain(`● Read(file_path: ${markerPath})`);
    expect(result.stderr).toContain("⎿ ");
    expect(result.stderr).toContain("end_turn");

    // ── what actually went over the wire ─────────────────────────────────────
    const chats = server.chatRequests();
    expect(chats).toHaveLength(2);
    const first = chats[0]!;
    expect(first.model).toBe("e2e/fake-model");
    expect(first.stream).toBe(true);
    expect(first.authorization).toBe("Bearer e2e-fake-key-not-a-real-credential");
    expect(first.toolNames).toEqual(expect.arrayContaining(["Read", "Write", "Edit", "Glob", "Grep", "Delegate"]));
    // Context assembly ran for real: the system prompt describes the session.
    expect(systemText(first).length).toBeGreaterThan(200);
    // The second request carries the tool result the harness produced.
    expect(toolMessages(chats[1]!)[0]!.content).toContain("HELLO-FROM-E2E");

    // ── the transcript on disk ───────────────────────────────────────────────
    const transcripts = await readTranscripts(world);
    expect(transcripts).toHaveLength(1);
    const transcript = transcripts[0]!;

    const header = transcript.records[0]!;
    expect(header["kind"]).toBe("header");
    expect(header["model"]).toBe("e2e/fake-model");
    expect(header["cwd"]).toBe(world.project);
    expect(header["sessionId"]).toBe(transcript.sessionId);

    const turnStart = transcript.records.find((r) => r["kind"] === "turn_start")!;
    expect((turnStart["input"] as Record<string, unknown>)["text"]).toBe("read the marker file");

    const events = eventsOf(transcript);
    const toolCall = events.find((e) => e["type"] === "tool_call")!;
    expect(toolCall["name"]).toBe("Read");
    expect(toolCall["id"]).toBe("call_read_1");

    const toolResult = events.find((e) => e["type"] === "tool_result")!;
    expect(toolResult["isError"]).toBe(false);
    expect(String(toolResult["output"])).toContain("HELLO-FROM-E2E");

    const done = events.find((e) => e["type"] === "done")!;
    expect(done["stopReason"]).toBe("end_turn");
    expect(done["text"]).toBe("ANSWER: HELLO-FROM-E2E");

    const last = transcript.records[transcript.records.length - 1]!;
    expect(last["kind"]).toBe("turn_end");
    expect(last["stopReason"]).toBe("end_turn");

    // ── the usage ledger ─────────────────────────────────────────────────────
    const ledger = await readLedger(world);
    expect(ledger).toHaveLength(1);
    const entry = ledger[0]!;
    expect(entry.sessionId).toBe(transcript.sessionId);
    expect(entry.engine).toBe("openrouter");
    expect(entry.model).toBe("e2e/fake-model");
    // Two turns at 1200 in / 40 out each.
    expect(entry.tokensIn).toBe(2400);
    expect(entry.tokensOut).toBe(80);
    // Priced from the catalog: 2400 * 1e-7 + 80 * 2e-7.
    expect(entry.costUsd).toBeCloseTo(0.000256, 9);
    expect(typeof entry.ts).toBe("string");
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────

describe("permissions", () => {
  it("does not execute a tool without --allow, and says why", async () => {
    const targetPath = join(world.project, "denied.txt");

    server.setResponder((req) => {
      if (!hasToolResults(req)) {
        return {
          kind: "tool_calls",
          calls: [
            {
              id: "call_write_1",
              name: "Write",
              arguments: { file_path: targetPath, content: "SHOULD NEVER BE WRITTEN" },
            },
          ],
        };
      }
      return { kind: "text", text: `TOOLSAID: ${toolMessages(req)[0]!.content}` };
    });

    const result = await runBraid(world, ["-p", "write the file"], { baseUrl: server.baseUrl });

    expect(result.code).toBe(0);
    // The side effect never happened.
    expect(existsSync(targetPath)).toBe(false);
    // And the model — and therefore the user — was told exactly why.
    expect(result.stdout).toContain("Permission denied");
    expect(result.stdout).toContain("interactive approval");

    const events = eventsOf((await readTranscripts(world))[0]!);
    const toolResult = events.find((e) => e["type"] === "tool_result")!;
    expect(toolResult["isError"]).toBe(true);
    expect(String(toolResult["output"])).toContain("Permission denied");
  }, 90_000);

  it("--allow grants exactly one tool and nothing else", async () => {
    const allowedPath = join(world.project, "allowed.txt");
    const markerPath = await writeProjectFile(world, "marker.txt", "HELLO-FROM-E2E\n");

    server.setResponder((req) => {
      if (!hasToolResults(req)) {
        return {
          kind: "tool_calls",
          calls: [
            {
              id: "call_write_1",
              name: "Write",
              arguments: { file_path: allowedPath, content: "WRITTEN-BY-E2E" },
            },
            { id: "call_read_1", name: "Read", arguments: { file_path: markerPath } },
          ],
        };
      }
      const tools = toolMessages(req);
      const write = tools.find((t) => t.name === "Write")?.content ?? "";
      const read = tools.find((t) => t.name === "Read")?.content ?? "";
      return {
        kind: "text",
        text:
          `WRITE_OK=${write.includes("File written successfully")} ` +
          `READ_DENIED=${read.includes("Permission denied")}`,
      };
    });

    const result = await runBraid(world, ["-p", "write then read", "--allow", "Write"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("WRITE_OK=true READ_DENIED=true");

    // The granted tool really ran...
    expect(existsSync(allowedPath)).toBe(true);
    expect(await readFile(allowedPath, "utf8")).toBe("WRITTEN-BY-E2E");

    // ...and the ungranted one produced an error result, not a read.
    const events = eventsOf((await readTranscripts(world))[0]!);
    const results = events.filter((e) => e["type"] === "tool_result");
    expect(results).toHaveLength(2);
    const byName = new Map(results.map((r) => [r["name"] as string, r]));
    expect(byName.get("Write")!["isError"]).toBe(false);
    expect(byName.get("Read")!["isError"]).toBe(true);
    expect(String(byName.get("Read")!["output"])).toContain("Permission denied");
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────

describe("resume", () => {
  it("-c continues the same transcript instead of starting a new one", async () => {
    server.setResponder((req) => ({ kind: "text", text: `TURN:${lastUserText(req)}` }));

    const first = await runBraid(world, ["-p", "first prompt", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });
    expect(first.code).toBe(0);
    const firstDoc = parseJsonOutput(first);
    const sessionId = firstDoc["sessionId"] as string;
    expect(typeof sessionId).toBe("string");
    expect(firstDoc["text"]).toBe("TURN:first prompt");

    const second = await runBraid(world, ["-c", "-p", "second prompt", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });
    expect(second.code).toBe(0);
    const secondDoc = parseJsonOutput(second);

    // Same session id — the run continued rather than starting fresh.
    expect(secondDoc["sessionId"]).toBe(sessionId);
    expect(secondDoc["text"]).toBe("TURN:second prompt");

    // Exactly one transcript file, with one header and two turns appended to it.
    const transcripts = await readTranscripts(world);
    expect(transcripts).toHaveLength(1);
    const transcript = transcripts[0]!;
    expect(transcript.sessionId).toBe(sessionId);

    const headers = transcript.records.filter((r) => r["kind"] === "header");
    expect(headers).toHaveLength(1);

    const turnStarts = transcript.records.filter((r) => r["kind"] === "turn_start");
    expect(turnStarts.map((t) => (t["input"] as Record<string, unknown>)["text"])).toEqual([
      "first prompt",
      "second prompt",
    ]);
    expect(transcript.records.filter((r) => r["kind"] === "turn_end")).toHaveLength(2);

    // Resume rehydrates the conversation, not just the transcript file: the
    // second run's request replays the first turn ahead of the new one, so the
    // model actually remembers it. (This assertion previously encoded the
    // opposite — that braid warned the history was NOT rehydrated.)
    const chats = server.chatRequests();
    expect(chats).toHaveLength(2);
    const resumed = chats[1]!.messages;
    // System stays at index 0 and the prior turns slot in after it, before the
    // new user turn — the order the engine's cache prefix depends on.
    expect(resumed[0]!.role).toBe("system");
    expect(resumed.slice(1)).toEqual([
      { role: "user", content: "first prompt" },
      { role: "assistant", content: "TURN:first prompt" },
      { role: "user", content: "second prompt" },
    ]);
    // The warning that said resume did not restore history is gone.
    expect(second.stderr).not.toContain("does not currently rehydrate");

    // Both runs are metered separately.
    const ledger = await readLedger(world);
    expect(ledger).toHaveLength(2);
    expect(new Set(ledger.map((r) => r.sessionId))).toEqual(new Set([sessionId]));
  }, 90_000);

  it("fails with a usable message when there is nothing to continue", async () => {
    const result = await runBraid(world, ["-c", "-p", "continue nothing"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("no previous session found");
    expect(server.chatRequests()).toHaveLength(0);
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────

describe("budget cap", () => {
  it("stops with budget_exhausted once the session cap is spent", async () => {
    // One turn costs 1200 * 1e-7 + 40 * 2e-7 = $0.000128, which blows a $0.00001 cap.
    await writeProjectConfig(
      world,
      e2eConfig({ openrouter: { maxCostPerSessionUsd: 0.00001, maxCostPerDayUsd: 20 } }),
    );

    server.setResponder(() => ({ kind: "text", text: "a first answer" }));

    const result = await runBraid(world, ["-p", "spend the budget", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });

    const doc = parseJsonOutput(result);
    expect(doc["stopReason"]).toBe("budget_exhausted");
    // A budget stop is not a successful completion.
    expect(result.code).toBe(1);

    // It stopped immediately rather than continuing to spend.
    expect(server.chatRequests()).toHaveLength(1);

    // The stop is recorded in the transcript too.
    const transcript = (await readTranscripts(world))[0]!;
    const done = eventsOf(transcript).find((e) => e["type"] === "done")!;
    expect(done["stopReason"]).toBe("budget_exhausted");
    const turnEnd = transcript.records.filter((r) => r["kind"] === "turn_end").pop()!;
    expect(turnEnd["stopReason"]).toBe("budget_exhausted");

    // And the spend that triggered it is still metered.
    const ledger = await readLedger(world);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.costUsd).toBeCloseTo(0.000128, 9);
  }, 90_000);

  it("runs to completion when the cap is generous", async () => {
    server.setResponder(() => ({ kind: "text", text: "a first answer" }));

    const result = await runBraid(world, ["-p", "spend a little", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(0);
    expect(parseJsonOutput(result)["stopReason"]).toBe("end_turn");
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────

describe("--output-format json", () => {
  it("prints a single valid JSON document with the run's outcome", async () => {
    server.setResponder(() => ({
      kind: "text",
      text: "the final answer",
      usage: { prompt_tokens: 900, completion_tokens: 25, cached_tokens: 300 },
    }));

    const result = await runBraid(world, ["-p", "answer me", "--output-format", "json"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(0);

    // Exactly one document — nothing else is written to stdout in JSON mode,
    // so streamed text does not corrupt machine-readable output.
    expect(result.stdout.trim().startsWith("{")).toBe(true);
    expect(result.stdout.trim().endsWith("}")).toBe(true);

    const doc = parseJsonOutput(result);
    expect(doc["version"]).toBe("0.1.0");
    expect(typeof doc["sessionId"]).toBe("string");
    expect(doc["model"]).toBe("e2e/fake-model");
    expect(doc["engine"]).toBe("openrouter");
    expect(doc["stopReason"]).toBe("end_turn");
    expect(doc["text"]).toBe("the final answer");

    const usage = doc["usage"] as Record<string, number>;
    expect(usage["tokensIn"]).toBe(900);
    expect(usage["tokensOut"]).toBe(25);
    expect(usage["tokensCached"]).toBe(300);
    expect(usage["costUsd"]).toBeGreaterThan(0);

    // The budget line is a rendered string, and it is the metered one.
    expect(typeof doc["budget"]).toBe("string");
    expect(doc["budget"]).toContain("session");
    expect(doc["budget"]).toContain("today");
  }, 90_000);
});

// ─────────────────────────────────────────────────────────────────────────────

describe("engine failures", () => {
  it("surfaces a provider error as a non-zero exit with a readable message", async () => {
    server.setResponder(() => ({ kind: "http_error", status: 404, body: "no such model" }));

    const result = await runBraid(world, ["-p", "call a missing model"], {
      baseUrl: server.baseUrl,
    });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("model_unavailable");
    expect(result.stderr).toContain("no such model");

    const done = eventsOf((await readTranscripts(world))[0]!).find((e) => e["type"] === "done")!;
    expect(done["stopReason"]).toBe("error");
  }, 90_000);
});
