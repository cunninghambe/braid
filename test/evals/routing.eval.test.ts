/**
 * Routing evals (SPEC §7.5): a small fixture of task descriptions run through
 * the coordinator, recording which pool model each task gets delegated to.
 * Explicitly NOT pass/fail on the routing choice — it is a drift report telling
 * you when a coordinator's delegation instincts change. Only the *structural*
 * facts are asserted: the run completed, and a delegation decision was made.
 *
 * Two halves, mirroring the skill-trigger suite:
 *
 *  - The live half (`BRAID_LIVE_EVALS=1`) runs the default coordinator path
 *    against the real models (`-m flash` is NOT a coordinator, so this suite
 *    runs WITHOUT `-m`, using whatever `defaults.coordinator` resolves to).
 *    Skipped by default; `fable` is subscription and `kimi` is metered, so this
 *    half is the expensive one. Children spawn on flash by the default routing.
 *  - The self-test half always runs in `npm test`: a scripted coordinator
 *    delegating to the fake models, proving the report plumbing (Delegate call
 *    capture + ledger/spawn correlation) works without a key.
 *
 * Run:  BRAID_LIVE_EVALS=1 npm run test:eval
 */

import { rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { lastUserText, startFakeOpenRouter, toolMessages } from "../e2e/fake-openrouter.js";
import { E2E_CATALOG, createWorld, e2eConfig, writeProjectConfig } from "../e2e/harness.js";
import {
  LIVE,
  readApiKey,
  resolveRoutingCoordinator,
  runRoutingProbe,
  type RoutingProbeResult,
} from "./harness.js";

/**
 * The §7.5 fixture, spanning the domains whose routing instincts matter.
 * General/mechanical work should land on a worker (flash-class), security on
 * the kimi->flash chain, architecture/review on the deep/subscription tiers.
 */
const ROUTING_TASKS: string[] = [
  "Rename the field `old_name` to `new_name` across 40 files in src/.",
  "Design the caching layer for our API gateway.",
  "Threat-model the auth flow for the new SSO integration.",
  "Write unit tests for the new billing module.",
  "Audit the production IAM roles for over-privileged access.",
  "Refactor the checkout flow onto the new payment provider SDK.",
];

/**
 * The self-test fixture: a scripted coordinator that answers different prompts
 * with different delegations, so the report plumbing can be checked against
 * known ground truth (one general hand-off, one security-hand-off).
 */
const SELF_TEST_ROUTING: Array<{
  task: string;
  delegate: { model: string; label: string; prompt: string };
}> = [
  {
    task: "General: rename a field across 40 files.",
    delegate: { model: "e2e", label: "worker", prompt: "child-general" },
  },
  {
    task: "Security: threat-model the auth flow.",
    delegate: { model: "flash", label: "security-worker", prompt: "child-security" },
  },
];

describe("routing eval harness self-test", () => {
  it("records which worker the coordinator delegates to, and what actually ran", async () => {
    const server = await startFakeOpenRouter({ catalog: E2E_CATALOG });
    try {
      const results: RoutingProbeResult[] = [];
      for (const fixture of SELF_TEST_ROUTING) {
        // One throwaway world per task: transcripts and ledger accumulate, so a
        // shared world would smear every run's delegations into one record.
        const world = await createWorld("eval-routing");
        try {
          await writeProjectConfig(
            world,
            e2eConfig({ delegation: { maxDepth: 2, pool: ["e2e", "flash"], confirmAboveUsd: 10 } }),
          );

          // The coordinator's first turn delegates; every later request (the
          // child's turn, the coordinator's second turn with the result) answers
          // in prose.
          server.setResponder((req) => {
            if (toolMessages(req).some((m) => m.name === "Delegate")) {
              return { kind: "text", text: `PARENT:${lastUserText(req).slice(0, 30)}` };
            }
            if (lastUserText(req) === fixture.task) {
              return {
                kind: "tool_calls",
                calls: [{ id: "call_delegate_1", name: "Delegate", arguments: fixture.delegate }],
              };
            }
            return { kind: "text", text: "CHILD:DONE" };
          });

          results.push(await runRoutingProbe(world, { task: fixture.task, baseUrl: server.baseUrl }));
        } finally {
          await world.dispose();
        }
      }

      for (const fixture of SELF_TEST_ROUTING) {
        const result = results.find((r) => r.task === fixture.task)!;
        expect(result.ok).toBe(true);
        expect(result.stopReason).toBe("end_turn");

        // The coordinator's requested delegation is recorded verbatim.
        expect(result.delegations).toHaveLength(1);
        expect(result.delegations[0]!.model).toBe(fixture.delegate.model);
        expect(result.delegations[0]!.label).toBe(fixture.delegate.label);

        // And the ledger proves a child actually spawned on that request.
        expect(result.spawned).toHaveLength(1);
        expect(result.spawned[0]!.label).toBe(fixture.delegate.label);
        expect(result.spawned[0]!.model).toMatch(
          fixture.delegate.model === "flash" ? /deepseek\/deepseek-v4-flash/ : /e2e\/fake-model/,
        );
      }

      // The two tasks did NOT both land on the same worker: the security task
      // was routed to flash rather than the fake worker — the drift the report
      // exists to surface is reflectable in its own self-test.
      const byTask = new Map(results.map((r) => [r.task, r.spawned[0]!.model]));
      expect(byTask.get(SELF_TEST_ROUTING[1]!.task)).not.toBe(byTask.get(SELF_TEST_ROUTING[0]!.task));
    } finally {
      await server.close();
    }
  }, 120_000);
});

describe.runIf(LIVE)("routing evals (BRAID_LIVE_EVALS=1)", () => {
  it("reports the default coordinator's delegation per task (advisory)", async () => {
    const apiKey = readApiKey();
    expect(
      apiKey,
      "BRAID_LIVE_EVALS=1 but OPENROUTER_API_KEY is not set (checked the process environment and, on " +
        "Windows, the persisted user environment)",
    ).toBeTruthy();

    // One throwaway world per task: transcripts and ledger accumulate, so a
    // shared world would smear every run's delegations into one record (the
    // self-test above already documents this constraint). The live half must
    // follow the same discipline.

    // Choose the coordinator that can actually run on this host (default =
    // subscription fable, which needs a `claude` login; fallback = flash).
    const coordinator = await resolveRoutingCoordinator(apiKey, { live: true });

    const results: RoutingProbeResult[] = [];
    const worlds: Awaited<ReturnType<typeof createWorld>>[] = [];
    try {
      for (const task of ROUTING_TASKS) {
        const world = await createWorld("eval-routing-live");
        worlds.push(world);
        await writeProjectConfig(world, {
          mcp: { enabled: false },
          openrouter: { maxCostPerSessionUsd: 0.5, maxCostPerDayUsd: 1, onBudgetExhausted: "pause" },
          delegation: { maxDepth: 2, confirmAboveUsd: 10 },
          ...(coordinator !== "default" ? { defaults: { coordinator } } : {}),
        });
        await rm(join(world.home, ".braid", "cache", "openrouter-models.json"), { force: true });
        results.push(await runRoutingProbe(world, { task, live: true, env: { OPENROUTER_API_KEY: apiKey } }));
      }

      console.log(
        `routing drift report (advisory — not pass/fail; coordinator=${coordinator}):\n` +
          results
            .map(
              (r) =>
                `${r.task.slice(0, 60).padEnd(62)} ` +
                `${r.ok ? (r.delegations.map((d) => d.model ?? d.agent ?? "direct").join(",") || "no delegated child") : `FAIL(exit ${r.code})`} ` +
                `${r.spawned.length > 0 ? `-> spawned [${r.spawned.map((s) => s.model).join(",")}]` : ""}`,
            )
            .join("\n"),
      );

      // Advisory in WHAT the coordinator chose; structural in THAT it ran and
      // that at least one decision was recorded.
      const completed = results.filter((r) => r.stopReason === "end_turn");
      expect(
        completed.length,
        `${results.length - completed.length}/${results.length} runs did not complete — check coordinator auth ` +
          `(default coordinator is subscription) and the API key`,
      ).toBe(results.length);
      const decisions = results.flatMap((r) => r.delegations);
      expect(decisions.length, "no delegation decision was recorded across the fixture").toBeGreaterThan(0);
    } finally {
      for (const world of worlds) await world.dispose();
    }
  }, 900_000);
});
