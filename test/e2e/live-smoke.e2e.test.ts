/**
 * Opt-in live smoke test: ONE real OpenRouter call.
 *
 * Skipped unless `BRAID_LIVE=1`. Everything else in this suite runs against a
 * fake server, which proves the harness is wired correctly but cannot prove the
 * real endpoint still speaks the protocol braid expects. This test closes that
 * gap without putting a paid network call in the default run.
 *
 *   PowerShell:  $env:BRAID_LIVE = "1"; npm run test:e2e
 *   bash:        BRAID_LIVE=1 npm run test:e2e
 *
 * Cost: a single short completion on the cheapest configured model (a small
 * fraction of a cent). It still writes only into a temp HOME, so the user's
 * real ledger and transcripts are untouched.
 *
 * The key is read from the process environment, falling back on Windows to the
 * persisted user environment — `setx` does not update already-running shells,
 * so a key the user genuinely set is often invisible to `process.env`.
 */

import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { platform } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  createWorld,
  ensureBuilt,
  parseJsonOutput,
  readLedger,
  readTranscripts,
  runBraid,
  writeProjectConfig,
} from "./harness.js";

const LIVE = process.env["BRAID_LIVE"] === "1";

/** Read OPENROUTER_API_KEY, including a Windows `setx`-persisted value. */
function readApiKey(): string | undefined {
  const fromEnv = process.env["OPENROUTER_API_KEY"];
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  if (platform() !== "win32") return undefined;

  const result = spawnSync("reg", ["query", "HKCU\\Environment", "/v", "OPENROUTER_API_KEY"], {
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return undefined;
  const line = result.stdout
    .split(/\r?\n/)
    .find((l) => l.includes("OPENROUTER_API_KEY") && l.includes("REG_"));
  if (!line) return undefined;
  const parts = line.trim().split(/\s{2,}/);
  const value = parts[parts.length - 1];
  return value && value !== "OPENROUTER_API_KEY" ? value.trim() : undefined;
}

describe.runIf(LIVE)("live smoke (BRAID_LIVE=1)", () => {
  it("completes one real OpenRouter call and returns a sane answer", async () => {
    await ensureBuilt();

    const apiKey = readApiKey();
    expect(
      apiKey,
      "BRAID_LIVE=1 but OPENROUTER_API_KEY is not set (checked the process environment and, on " +
        "Windows, the persisted user environment)",
    ).toBeTruthy();

    const world = await createWorld("live");
    try {
      // Drop the seeded catalog: the live run must resolve against the real one.
      await rm(join(world.home, ".braid", "cache", "openrouter-models.json"), { force: true });

      // Cheapest configured model, a tiny cap, no tools, no MCP.
      await writeProjectConfig(world, {
        defaults: { coordinator: "flash" },
        openrouter: { maxCostPerSessionUsd: 0.05, maxCostPerDayUsd: 0.05 },
        mcp: { enabled: false },
      });

      const result = await runBraid(
        world,
        ["-p", "Reply with exactly the token BRAID_LIVE_OK and nothing else.", "--output-format", "json"],
        {
          live: true, // no redirect: this is the one test allowed to leave the machine
          env: { OPENROUTER_API_KEY: apiKey },
          timeoutMs: 180_000,
        },
      );

      expect(result.code, `braid exited ${result.code}\n${result.stderr}`).toBe(0);

      const doc = parseJsonOutput(result);
      expect(doc["engine"]).toBe("openrouter");
      expect(doc["stopReason"]).toBe("end_turn");
      expect(String(doc["text"])).toMatch(/BRAID_LIVE_OK/i);

      const usage = doc["usage"] as Record<string, number>;
      expect(usage["tokensIn"]).toBeGreaterThan(0);
      expect(usage["tokensOut"]).toBeGreaterThan(0);

      // The real path writes the same artefacts the faked path does.
      expect(await readTranscripts(world)).toHaveLength(1);
      const ledger = await readLedger(world);
      expect(ledger).toHaveLength(1);
      expect(ledger[0]!.engine).toBe("openrouter");
    } finally {
      await world.dispose();
    }
  }, 300_000);
});
