/**
 * Shared runner for the eval suite (SPEC §7.3 skill-trigger, §7.5 routing).
 *
 * The suite has two halves, sharing one assertion path:
 *
 *  - The LIVE half (`BRAID_LIVE_EVALS=1`) drives the REAL CLI against the
 *    REAL model endpoint, exactly like `braid -m flash -p "…"` at a shell.
 *    That is the configuration that costs money, so it is skipped by default.
 *  - The self-test half always runs in `npm test`: a hermetic mini-eval with
 *    fixture skills and a scripted model, proving the same pipe — skill/catalog
 *    discovery, headless CLI run, transcript/ledger scan, hit/miss accounting —
 *    is wired correctly without spending a cent.
 *
 * Both halves read their findings from the session transcript and usage ledger,
 * so a self-test passes iff the live eval would record the same fact.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";

import {
  createWorld,
  eventsOf,
  parseJsonOutput,
  readLedger,
  readTranscripts,
  runBraid,
  writeProjectConfig,
  type E2eWorld,
  type TranscriptFile,
} from "../e2e/harness.js";

/** The whole live half of the evals is gated on this flag, like `BRAID_LIVE`. */
export const LIVE = process.env["BRAID_LIVE_EVALS"] === "1";

/**
 * Read OPENROUTER_API_KEY, including a Windows `setx`-persisted value the
 * current shell cannot see (same rabin as the e2e live smoke test).
 */
export function readApiKey(): string | undefined {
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

/** Common subprocess knobs the probes accept (subset of the e2e harness's). */
export interface ProbeOptions {
  /** Real-network run (skips the fake-server redirect). Live evals only. */
  live?: boolean;
  /** Extra environment for the subprocess, applied last (wins). */
  env?: Record<string, string | undefined>;
  /** Fake OpenRouter base URL, for the hermetic self-tests. */
  baseUrl?: string;
  /** Override the working directory (defaults to the eval world's project). */
  cwd?: string;
  timeoutMs?: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Skill discovery
// ─────────────────────────────────────────────────────────────────────────────

/** One entry of `braid skills --output-format json`. */
export interface DiscoveredSkill {
  name: string;
  description: string;
  source: string;
  path: string;
  [key: string]: unknown;
}

/**
 * Discover the skills visible to an eval world (its own `~/.claude` tree —
 * which for a live run has had the real skills mirrored into it). Discovery
 * talks to the same CLI the live run does, so the fixture can never reference
 * a skill the runner itself could not have seen.
 */
export async function discoverSkills(world: E2eWorld, options: ProbeOptions = {}): Promise<DiscoveredSkill[]> {
  const result = await runBraid(world, ["skills", "--output-format", "json"], {
    live: options.live,
    baseUrl: options.baseUrl,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 120_000,
  });
  if (result.code !== 0) {
    throw new Error(`evals: braid skills --output-format json failed (exit ${result.code}):\n${result.stderr}`);
  }
  const parsed: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(parsed)) {
    throw new Error("evals: braid skills --output-format json did not return an array");
  }
  return parsed as DiscoveredSkill[];
}

export interface FixtureSkill {
  name: string;
  description: string;
  body: string;
}

/**
 * Write fixture skills as user skills (`~/.claude/skills/<name>/SKILL.md`)
 * into an eval world, for the hermetic self-test half. The skill loader paths
 * are the real ones, so a fixture that is not discoverable later in the same
 * world is a pipe failure, not a missing-path failure.
 */
export async function writeFixtureSkills(world: E2eWorld, skills: FixtureSkill[]): Promise<void> {
  for (const skill of skills) {
    const dir = join(world.home, ".claude", "skills", skill.name);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n${skill.body}`,
      "utf8",
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Live-tree mirroring
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Copy the real skill corpus (user `~/.claude/skills` and the plugin
 * marketplaces' skills) into an eval world's fake HOME, preserving the
 * directory shape the skill loader globs. This is what lets the live evals
 * run against the machine's REAL skills while keeping every session artefact
 * (transcripts, ledger, model cache) inside the throwaway world — no real
 * state is ever written. A machine can still have no skills under either path;
 * that is a fixture-availability failure, reported by the caller.
 */
export async function mirrorRealSkillsInto(world: E2eWorld): Promise<void> {
  const realClaude = join(homedir(), ".claude");
  const dirs = ["skills", "plugins/marketplaces"] as const;
  for (const rel of dirs) {
    const from = join(realClaude, rel);
    if (!existsSync(from)) continue;
    const to = join(world.home, ".claude", rel);
    await mkdir(to, { recursive: true });
    await cp(from, to, { recursive: true, verbatimSymlinks: true });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Transcript / ledger helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Every Skill tool_call input `{ name }` recorded in a session transcripts. */
export function skillNamesOf(transcripts: TranscriptFile[]): string[] {
  const names: string[] = [];
  for (const transcript of transcripts) {
    for (const event of eventsOf(transcript)) {
      if (event["type"] !== "tool_call" || event["name"] !== "Skill") continue;
      const input = event["input"];
      if (typeof input === "object" && input !== null) {
        const name = (input as Record<string, unknown>)["name"];
        if (typeof name === "string") names.push(name);
      }
    }
  }
  return names;
}

/** Every Delegate tool_call input recorded, in transcript order. */
export interface DelegationRecord {
  id: string;
  model?: string;
  agent?: string;
  label?: string;
  prompt?: string;
}

export function delegationsOf(transcripts: TranscriptFile[]): DelegationRecord[] {
  const out: DelegationRecord[] = [];
  for (const transcript of transcripts) {
    for (const event of eventsOf(transcript)) {
      if (event["type"] !== "tool_call" || event["name"] !== "Delegate") continue;
      const input = (event["input"] as Record<string, unknown> | undefined) ?? {};
      out.push({
        id: String(event["id"]),
        model: str(input["model"]),
        agent: str(input["agent"]),
        label: str(input["label"]),
        prompt: str(input["prompt"]),
      });
    }
  }
  return out;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Probes
// ─────────────────────────────────────────────────────────────────────────────

export interface SkillProbeOptions extends ProbeOptions {
  /** The skill this prompt is expected to trigger, for the hit/miss verdict. */
  skill: string;
  prompt: string;
  /** Coordinator selector for the run, e.g. `["-m", "flash"]`. */
  modelArgs?: string[];
}

export interface SkillProbeResult {
  skill: string;
  prompt: string;
  /** CLI exit code; nonzero means the run itself failed, not the skill. */
  code: number;
  ok: boolean;
  /** Every skill name the model actually invoked via the Skill tool. */
  invoked: string[];
  /** True when one of the invoked names is the expected one. */
  hit: boolean;
}

/**
 * Run one headless prompt and read which skill (if any) the model actually
 * loaded. The verdict comes from the session transcript on disk — the same
 * record the live run writes — never from a scrape of stderr.
 */
export async function runSkillProbe(world: E2eWorld, options: SkillProbeOptions): Promise<SkillProbeResult> {
  const result = await runBraid(
    world,
    [
      ...(options.modelArgs ?? ["-m", "flash"]),
      "-p",
      options.prompt,
      "--allow",
      "Skill",
      "--output-format",
      "json",
    ],
    {
      live: options.live,
      baseUrl: options.baseUrl,
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeoutMs ?? 180_000,
    },
  );

  const invoked = result.code === 0 ? skillNamesOf(await readTranscripts(world)) : [];
  return {
    skill: options.skill,
    prompt: options.prompt,
    code: result.code,
    ok: result.code === 0,
    invoked,
    hit: invoked.includes(options.skill),
  };
}

export interface RoutingProbeOptions extends ProbeOptions {
  task: string;
}

export interface RoutingProbeResult {
  task: string;
  code: number;
  ok: boolean;
  stopReason?: string;
  text: string;
  /** The Delegate tool calls the coordinator(s) in this session issued. */
  delegations: DelegationRecord[];
  /** Every child session that actually spawned, from the usage ledger. */
  spawned: Array<{ model: string; label?: string }>;
}

/**
 * Run one task through the default coordinator and record the delegation
 * decisions it made. `spawned` is the ground truth from the ledger — what
 * actually ran — while `delegations` is what the coordinator asked for; the
 * two can differ when a request is declined or rerouted, which is exactly the
 * drift these evals exist to surface.
 */
export async function runRoutingProbe(world: E2eWorld, options: RoutingProbeOptions): Promise<RoutingProbeResult> {
  const result = await runBraid(world, ["-p", options.task, "--allow", "Delegate", "--output-format", "json"], {
    live: options.live,
    baseUrl: options.baseUrl,
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 240_000,
  });

  const delegations: DelegationRecord[] = [];
  const spawned: Array<{ model: string; label?: string }> = [];
  let stopReason: string | undefined;
  let text = "";

  if (result.code === 0) {
    delegations.push(...(await delegationsOf(await readTranscripts(world))));
    for (const entry of await readLedger(world)) {
      if (entry.parentSessionId === undefined) continue;
      spawned.push({ model: entry.model, label: entry.label });
    }
    try {
      const doc = parseJsonOutput(result);
      stopReason = typeof doc["stopReason"] === "string" ? (doc["stopReason"] as string) : undefined;
      text = typeof doc["text"] === "string" ? (doc["text"] as string) : "";
    } catch {
      // stdout was not the JSON document — keep the exit code as the signal.
    }
  }

  return { task: options.task, code: result.code, ok: result.code === 0, stopReason, text, delegations, spawned };
}

// ─────────────────────────────────────────────────────────────────────────────
// Coordinator resolution (live routing)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pick the coordinator for the live routing eval.
 *
 * The routing evals exist to observe the DEFAULT coordinator path's delegation
 * instincts, but the default coordinator (`defaults.coordinator`, `fable`) is
 * an Anthropic SUBSCRIPTION model reached through the locally installed
 * `claude` CLI. A host that only carries an OpenRouter key (CI, some laptops)
 * has no Claude login, so that coordinator cannot authenticate and every probe
 * dies before the model sees a token.
 *
 * Resolution order:
 *  1. `BRAID_EVAL_COORDINATOR` — explicit override, else
 *  2. the configured default coordinator, but only when a truly cheap probe
 *     (`Reply with the token OK.`) actually completes through it. The probe is
 *     one short flash-class round anyway, so it is nearly free; users of the
 *     subscription coordinator get it, users without it get the fallback.
 *  3. `flash` — the cheapest reachable model that still demonstrates
 *     delegation (general work and its security reroutes).
 *
 * The eval DOES NOT assert which coordinator was chosen — that is the advisory
 * half. It asserts structure (the run completed, and a delegation decision was
 * recorded), which holds on whichever coordinator runs the fixture.
 */
export async function resolveRoutingCoordinator(
  apiKey: string | undefined,
  options: ProbeOptions = {},
): Promise<string> {
  const override = process.env["BRAID_EVAL_COORDINATOR"];
  if (typeof override === "string" && override.length > 0) return override;
  if (apiKey === undefined) return "flash";

  // Probe the DEFAULT coordinator first. This must not write a transcript that
  // pollutes the fixture's own delegation read, so run it in a fresh world and
  // throw it away.
  const probeWorld = await createWorld("eval-route-coord-probe");
  try {
    await writeProjectConfig(probeWorld, {
      mcp: { enabled: false },
      openrouter: { maxCostPerSessionUsd: 0.25, maxCostPerDayUsd: 0.5, onBudgetExhausted: "pause" },
    });
    await rm(join(probeWorld.home, ".braid", "cache", "openrouter-models.json"), { force: true });
    const probe = await runBraid(
      probeWorld,
      ["-p", "Reply with exactly the token OK.", "--output-format", "json"],
      {
        live: options.live,
        baseUrl: options.baseUrl,
        cwd: options.cwd,
        env: { OPENROUTER_API_KEY: apiKey, ...options.env },
        timeoutMs: 120_000,
      },
    );
    if (probe.code === 0) {
      try {
        const doc = parseJsonOutput(probe);
        if (doc["stopReason"] === "end_turn") return "default";
      } catch {
        // fall through to the flash fallback
      }
    }
  } finally {
    await probeWorld.dispose();
  }

  console.warn(
    "routing eval: default coordinator (subscription) is unavailable on this host — " +
      "falling back to the flash coordinator for the live routing fixture.",
  );
  return "flash";
}
