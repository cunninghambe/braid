/**
 * End-to-end: a delegation round trip.
 *
 * The coordinator calls `Delegate`, the broker spawns a real child session on
 * the same (fake-backed) engine, the child answers, and the coordinator sees
 * the child's words in its tool result and answers from them. Everything is
 * real except the far side of the socket: two independent sessions, two
 * transcripts linked parent -> child, two ledger entries.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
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
  type E2eWorld,
} from "./harness.js";

let server: FakeOpenRouter;
let world: E2eWorld;

const CHILD_PROMPT = "Say the magic word.";

beforeAll(async () => {
  await ensureBuilt();
}, 240_000);

beforeEach(async () => {
  server = await startFakeOpenRouter({ catalog: E2E_CATALOG });
  world = await createWorld("delegate");
  await writeProjectConfig(world, e2eConfig());
});

afterEach(async () => {
  await server.close();
  await world.dispose();
});

describe("Delegate round trip", () => {
  it("spawns a child session, returns its answer, and links the transcripts", async () => {
    server.setResponder((req) => {
      // The child: its only user message is the prompt the coordinator wrote.
      if (lastUserText(req) === CHILD_PROMPT) {
        return { kind: "text", text: "MAGIC-WORD-OK" };
      }

      // The coordinator's second turn: it has the delegation result in hand.
      const delegateResult = toolMessages(req).find((m) => m.name === "Delegate");
      if (delegateResult) {
        return {
          kind: "text",
          text: delegateResult.content.includes("MAGIC-WORD-OK") ? "PARENT-SAW: yes" : "PARENT-SAW: no",
        };
      }

      // The coordinator's first turn: delegate.
      return {
        kind: "tool_calls",
        calls: [
          {
            id: "call_delegate_1",
            name: "Delegate",
            arguments: { model: "e2e", label: "greeter", prompt: CHILD_PROMPT },
          },
        ],
      };
    });

    const result = await runBraid(
      world,
      ["-p", "delegate a greeting to a worker", "--allow", "Delegate", "--output-format", "json"],
      { baseUrl: server.baseUrl },
    );

    expect(result.code).toBe(0);
    const doc = parseJsonOutput(result);
    expect(doc["text"]).toBe("PARENT-SAW: yes");
    expect(doc["stopReason"]).toBe("end_turn");
    const parentSessionId = doc["sessionId"] as string;

    // ── three requests: parent, child, parent ────────────────────────────────
    const chats = server.chatRequests();
    expect(chats).toHaveLength(3);
    const [parentTurn1, childTurn, parentTurn2] = chats as [
      (typeof chats)[number],
      (typeof chats)[number],
      (typeof chats)[number],
    ];

    expect(parentTurn1.toolNames).toContain("Delegate");
    expect(lastUserText(childTurn)).toBe(CHILD_PROMPT);
    expect(childTurn.model).toBe("e2e/fake-model");
    // The child is a genuinely separate session with its own assembled context,
    // not a continuation of the parent's message array.
    expect(childTurn.messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(systemText(childTurn)).not.toBe(systemText(parentTurn1));
    expect(systemText(childTurn).length).toBeGreaterThan(200);
    expect(toolMessages(parentTurn2).map((m) => m.name)).toEqual(["Delegate"]);

    // ── what the coordinator was handed ──────────────────────────────────────
    const transcripts = await readTranscripts(world);
    expect(transcripts).toHaveLength(2);

    const parent = transcripts.find((t) => t.sessionId === parentSessionId)!;
    const child = transcripts.find((t) => t.sessionId !== parentSessionId)!;

    const events = eventsOf(parent);
    const call = events.find((e) => e["type"] === "tool_call")!;
    expect(call["name"]).toBe("Delegate");
    expect(call["id"]).toBe("call_delegate_1");

    const toolResult = events.find((e) => e["type"] === "tool_result")!;
    expect(toolResult["isError"]).toBe(false);
    const rendered = String(toolResult["output"]);
    expect(rendered).toContain("Delegation to model e2e completed.");
    expect(rendered).toContain("Usage:");
    expect(rendered).toContain("MAGIC-WORD-OK");

    // ── the delegation tree is reconstructable from the transcripts ──────────
    const childHeader = child.records[0]!;
    expect(childHeader["kind"]).toBe("header");
    expect(childHeader["parentSessionId"]).toBe(parentSessionId);
    // The edge records WHICH call in the parent produced this child.
    expect(childHeader["spawnedBy"]).toBe("call_delegate_1");
    expect(childHeader["label"]).toBe("greeter");
    expect(childHeader["model"]).toBe("e2e/fake-model");

    // ── both sessions are metered, and the child's spend is attributed ───────
    const ledger = await readLedger(world);
    expect(ledger.length).toBeGreaterThanOrEqual(2);

    const childEntry = ledger.find((r) => r.parentSessionId === parentSessionId)!;
    expect(childEntry).toBeDefined();
    expect(childEntry.label).toBe("greeter");
    expect(childEntry.engine).toBe("openrouter");
    expect(childEntry.model).toBe("e2e/fake-model");
    expect(childEntry.sessionId).toBe(child.sessionId);
    expect(childEntry.costUsd).toBeGreaterThan(0);

    const parentEntry = ledger.find((r) => r.sessionId === parentSessionId && !r.parentSessionId)!;
    expect(parentEntry).toBeDefined();
    // Two coordinator turns.
    expect(parentEntry.tokensIn).toBe(2400);
  }, 90_000);

  it("declines a model outside the delegation pool without spawning anything", async () => {
    server.setResponder((req) => {
      const delegateResult = toolMessages(req).find((m) => m.name === "Delegate");
      if (delegateResult) {
        return { kind: "text", text: `DECLINED=${delegateResult.content.includes("declined by the harness")}` };
      }
      return {
        kind: "tool_calls",
        calls: [
          {
            id: "call_delegate_bad",
            name: "Delegate",
            // `sonnet` is a registered alias but not in this project's pool.
            arguments: { model: "sonnet", prompt: CHILD_PROMPT },
          },
        ],
      };
    });

    const result = await runBraid(
      world,
      ["-p", "delegate to a model outside the pool", "--allow", "Delegate"],
      { baseUrl: server.baseUrl },
    );

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("DECLINED=true");

    // Two requests only: the coordinator's two turns. No child ever ran.
    expect(server.chatRequests()).toHaveLength(2);
    // And no child transcript was created.
    expect(await readTranscripts(world)).toHaveLength(1);

    const toolResult = eventsOf((await readTranscripts(world))[0]!).find(
      (e) => e["type"] === "tool_result",
    )!;
    expect(toolResult["isError"]).toBe(true);
    expect(String(toolResult["output"])).toContain("not in the delegation pool");
    expect(String(toolResult["output"])).toContain("No child was spawned and nothing was spent");
  }, 90_000);
});
