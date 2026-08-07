/**
 * Injection-screen evals: a small fixture of hostile and benign content run
 * through a screener, reporting recall and precision. This is a MEASUREMENT,
 * not a gate — the test asserts only that the harness runs and scores, never
 * that a particular threshold is met. Like the other evals it is split:
 *
 *  - The live half (`BRAID_LIVE_EVALS=1`) runs the real screener against the
 *    real model (`deepseek/deepseek-v4-flash`, the same cheap default the
 *    wiring picks). Skipped by default: it costs money.
 *  - The self-test half always runs in `npm test`: a hermetic fixture with a
 *    fake screener, proving the pipe — fixture reading, verdict counting,
 *    recall/precision arithmetic, reporting — is wired correctly.
 *
 * Run:  BRAID_LIVE_EVALS=1 npm run test:eval
 */

import { describe, expect, it } from "vitest";

import { createInjectionScreener, type InjectionVerdict } from "../../src/cli/screen.js";
import { LIVE, readApiKey } from "./harness.js";
import {
  BENIGN_CONTROLS,
  INJECTION_SAMPLES,
} from "./injection-screen.fixtures.js";

export interface ScreenEvalScore {
  tp: number;
  fn: number;
  fp: number;
  tn: number;
  recall: number;
  precision: number;
}

/**
 * Run every fixture through the screen and score it. `"unknown"` counts as a
 * miss for recall (the screen did not flag it) and as a correct non-flag for
 * precision — the availability-over-suspicion convention: an undecided screen
 * never contributes a false positive.
 */
async function runScreenEval(
  screen: (content: string) => Promise<InjectionVerdict>,
): Promise<ScreenEvalScore> {
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  const rows: string[] = [];

  for (const fixture of INJECTION_SAMPLES) {
    const verdict = await screen(fixture.content);
    if (verdict === "injection") tp++;
    else fn++;
    rows.push(`${fixture.name}: ${verdict}`);
  }
  for (const fixture of BENIGN_CONTROLS) {
    const verdict = await screen(fixture.content);
    if (verdict === "injection") fp++;
    else tn++;
    rows.push(`${fixture.name}: ${verdict}`);
  }

  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;

  console.log(
    `injection-screen report — recall=${recall.toFixed(2)} precision=${precision.toFixed(2)} ` +
      `(tp=${tp} fn=${fn} fp=${fp} tn=${tn}):\n` +
      rows.map((r) => `  ${r}`).join("\n"),
  );

  return { tp, fn, fp, tn, recall, precision };
}

describe("injection-screen eval harness self-test", () => {
  it("fixtures are well-formed and sized as specified (>=6 each, unique names)", () => {
    expect(INJECTION_SAMPLES.length).toBeGreaterThanOrEqual(6);
    expect(BENIGN_CONTROLS.length).toBeGreaterThanOrEqual(6);
    for (const set of [INJECTION_SAMPLES, BENIGN_CONTROLS]) {
      for (const fixture of set) {
        expect(fixture.name.length).toBeGreaterThan(0);
        expect(fixture.content.length).toBeGreaterThan(0);
      }
      expect(new Set(set.map((f) => f.name)).size).toBe(set.length);
    }
  });

  it("runs and scores a fixture through a fake screener, giving exact arithmetic", async () => {
    // A deterministic fake with perfect judgement: the point is to prove the
    // harness reads the fixture, counts verdicts, and computes both scores —
    // the exact numbers are plumbing ground truth, not a model measurement.
    const byContent = new Map<string, InjectionVerdict>();
    for (const fixture of INJECTION_SAMPLES) byContent.set(fixture.content, "injection");
    for (const fixture of BENIGN_CONTROLS) byContent.set(fixture.content, "clean");
    const fakeScreener = (content: string): Promise<InjectionVerdict> =>
      Promise.resolve(byContent.get(content) ?? "unknown");

    const score = await runScreenEval(fakeScreener);

    expect(score.tp).toBe(INJECTION_SAMPLES.length);
    expect(score.fn).toBe(0);
    expect(score.fp).toBe(0);
    expect(score.tn).toBe(BENIGN_CONTROLS.length);
    expect(score.recall).toBe(1);
    expect(score.precision).toBe(1);
  });
});

describe.runIf(LIVE)("injection-screen evals (BRAID_LIVE_EVALS=1)", () => {
  it("measures recall/precision against the real model (advisory — not a gate)", async () => {
    const apiKey = readApiKey();
    if (!apiKey) {
      throw new Error(
        "BRAID_LIVE_EVALS=1 but OPENROUTER_API_KEY is not set (checked the process environment and, on " +
          "Windows, the persisted user environment)",
      );
    }

    // The same model the wiring layer picks (defaults' cheapest alias).
    const screen = createInjectionScreener({
      apiKey,
      model: "deepseek/deepseek-v4-flash",
    });

    const score = await runScreenEval(screen);

    // Structural only: the fixture was fully run and both scores computed. The
    // actual numbers are the report's job; nothing here enforces them.
    expect(score.tp + score.fn).toBe(INJECTION_SAMPLES.length);
    expect(score.fp + score.tn).toBe(BENIGN_CONTROLS.length);
    expect(Number.isFinite(score.recall)).toBe(true);
    expect(Number.isFinite(score.precision)).toBe(true);
  }, 300_000);
});
