/**
 * End-to-end harness: build the CLI, give it a throwaway world, run it as a
 * subprocess, and read back what it left on disk.
 *
 * Hermeticity rules these helpers enforce:
 *
 *  - Every run gets a fresh temp directory containing both a fake HOME and a
 *    fake project. `os.homedir()` on Windows honours `USERPROFILE` and on POSIX
 *    honours `HOME`, and both are overridden — so `~/.braid/sessions`,
 *    `~/.braid/usage/ledger.jsonl`, `~/.braid/cache` and `~/.claude/settings.json`
 *    all resolve inside the temp directory and the user's real state is never
 *    read or written.
 *  - The OpenRouter catalog cache is seeded, so the model resolver is satisfied
 *    without a network call.
 *  - The subprocess is preloaded with `fake-openrouter-preload.mjs`, which
 *    redirects openrouter.ai to the local fake and rejects every other host.
 *  - No API key is required: a placeholder is injected so the engine's own
 *    auth guard passes, and nothing it is sent to is real.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { CatalogEntry } from "./fake-openrouter.js";

export const repoRoot = resolve(fileURLToPath(new URL("../../", import.meta.url)));
export const cliEntry = join(repoRoot, "dist", "cli", "index.js");
const preloadPath = join(repoRoot, "test", "e2e", "fake-openrouter-preload.mjs");
const tscBin = join(repoRoot, "node_modules", "typescript", "bin", "tsc");

// ─────────────────────────────────────────────────────────────────────────────
// Build
// ─────────────────────────────────────────────────────────────────────────────

async function newestSourceMtime(dir: string): Promise<number> {
  let newest = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, await newestSourceMtime(full));
      continue;
    }
    if (!entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
    newest = Math.max(newest, (await stat(full)).mtimeMs);
  }
  return newest;
}

/** The newest mtime of ANY file under `dir` (unlike `newestSourceMtime`). */
async function newestFileMtime(dir: string): Promise<number> {
  let newest = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, await newestFileMtime(full));
      continue;
    }
    try {
      newest = Math.max(newest, (await stat(full)).mtimeMs);
    } catch {
      // A file deleted between readdir and stat (a build is running) costs
      // nothing: the caller polls again.
    }
  }
  return newest;
}

/** The compile timeout the tsc child itself is capped at. */
const BUILD_TIMEOUT_MS = 180_000;
/**
 * How long a worker that lost the build lock waits for the winner's artifact.
 * The winner is capped at BUILD_TIMEOUT_MS, and this also covers the time it
 * spends queued behind parallel workers, so 240s is generous by construction.
 */
const BUILD_WAIT_MS = 240_000;
/** Poll cadence for workers waiting on the lock holder's compile. */
const BUILD_POLL_MS = 100;

let buildPromise: Promise<void> | undefined;

/**
 * True when a complete compile has landed after the last touch of `src/`.
 *
 * The freshness signal is the NEWEST file in `dist/`, not `dist/cli/index.js`:
 * tsc's emit order is input order, so `cli/index.js` can be on disk while a
 * sibling module is still being written. Keying on one file is what let a
 * concurrent build hand `runBraid` a half-written tree.
 */
async function distFresh(newestSrc: number): Promise<boolean> {
  if (!existsSync(cliEntry)) return false;
  return (await newestFileMtime(join(repoRoot, "dist"))) > newestSrc;
}

/** True while the build lock directory still exists. */
async function lockHeld(lock: string): Promise<boolean> {
  try {
    await stat(lock);
    return true;
  } catch {
    return false;
  }
}

async function compile(): Promise<void> {
  const result = await execFileCapture(process.execPath, [tscBin, "-p", "tsconfig.json"], {
    cwd: repoRoot,
    timeoutMs: BUILD_TIMEOUT_MS,
  });
  if (result.code !== 0 || !existsSync(cliEntry)) {
    throw new Error(
      `e2e: "tsc -p tsconfig.json" failed (exit ${result.code}). The CLI could not be built:\n` +
        `${result.stdout}\n${result.stderr}`,
    );
  }
}

/**
 * Compile `src/` to `dist/` if the build is missing or older than the sources.
 * These are e2e tests against the built CLI, so a stale `dist/` would silently
 * test yesterday's code; rebuilding is cheaper than that failure mode.
 *
 * The e2e files run in separate vitest workers, each with its own module
 * instance, so the `buildPromise` dedupe only works inside a file. On a cold
 * start every file would compile at once, and several `tsc` runs writing the
 * same `outDir` concurrently is the suite's one genuinely racy spot — the
 * README's "Known flake" reproduces exactly this way: a worker sees a
 * half-written `dist/cli/index.js`, spawns a CLI that crashes, and never
 * reproduces because the next run finds the tree already warm. Fix: a single
 * holder compiles (an atomic `mkdir` lock that lives in `dist/`, so it is
 * cleaned with the build), and the losers wait for the lock to disappear —
 * the holder removes it only after `tsc` has fully exited — instead of
 * sleeping a fixed beat, racing a second compile, or trusting file mtimes
 * mid-build.
 */
export function ensureBuilt(): Promise<void> {
  buildPromise ??= (async () => {
    const newestSrc = await newestSourceMtime(join(repoRoot, "src"));
    if (await distFresh(newestSrc)) return;

    // `mkdir` is atomic on every filesystem Node supports, so this is a safe
    // lock even across processes; `recursive` is only on the parent so a
    // winner on true (empty) `dist/` can place the lock inside it.
    await mkdir(join(repoRoot, "dist"), { recursive: true });
    const lock = join(repoRoot, "dist", ".e2e-build.lock");
    let won = false;
    try {
      await mkdir(lock, { recursive: false });
      won = true;
    } catch {
      won = false;
    }

    if (won) {
      try {
        await compile();
      } finally {
        await rm(lock, { recursive: true, force: true });
      }
      return;
    }

    // Another worker owns the cold build. Wait for ITS completion, polled with
    // a deadline — never a fixed sleep and never a second `tsc` into the same
    // outDir. The completion signal is the lock's disappearance, deleted by
    // the holder in a `finally` after `compile()` resolves (at which point the
    // tsc child has fully exited), NOT file mtimes: the "newest dist file is
    // fresh enough" proxy only holds given tsc's current emit behavior, and
    // there is no contract that a fast-emitted `cli/index.js` implies its
    // siblings are done — so keying on it pins the half-written-tree race to
    // whatever tsc happens to do next release, instead of to a property we
    // control.
    const deadline = Date.now() + BUILD_WAIT_MS;
    while (Date.now() < deadline && (await lockHeld(lock))) {
      await new Promise((resolve) => setTimeout(resolve, BUILD_POLL_MS));
    }
    if (await distFresh(newestSrc)) return;

    // The holder either failed its compile or blew past its timeout (a crashed
    // run or a pathologically load-bound machine), leaving the tree stale.
    // Disarm the abandoned lock and fail loudly rather than race a maybe-alive
    // holder, and rather than leave a poisoned lock for the next run.
    await rm(lock, { recursive: true, force: true });
    throw new Error(
      `e2e: another worker's cold build did not land within ${BUILD_WAIT_MS}ms ` +
        `(tsc itself is capped at ${BUILD_TIMEOUT_MS}ms) and ${cliEntry} is still stale. If a ` +
        `previous run crashed mid-build, the stale lock was disarmed just now; delete dist/ and retry.`,
    );
  })();
  return buildPromise;
}

// ─────────────────────────────────────────────────────────────────────────────
// Temp world
// ─────────────────────────────────────────────────────────────────────────────

export interface E2eWorld {
  /** Temp root; removed by `dispose()`. */
  root: string;
  /** Fake HOME. `~/.braid` and `~/.claude` live here. */
  home: string;
  /** Fake project directory; the CLI's cwd. */
  project: string;
  dispose(): Promise<void>;
}

/** The catalog seeded into the cache and served by the fake `/api/v1/models`. */
export const E2E_CATALOG: CatalogEntry[] = [
  {
    id: "e2e/fake-model",
    name: "E2E Fake Model",
    context_length: 200_000,
    // USD per token (not per million), matching OpenRouter's own encoding.
    pricing: { prompt: "0.0000001", completion: "0.0000002", input_cache_read: "0.00000002" },
  },
  {
    id: "moonshotai/kimi-k3",
    name: "Kimi K3",
    context_length: 1_000_000,
    pricing: { prompt: "0.000003", completion: "0.000015" },
  },
  {
    id: "deepseek/deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    context_length: 1_000_000,
    pricing: { prompt: "0.00000009", completion: "0.00000018", input_cache_read: "0.000000018" },
  },
  {
    id: "deepseek/deepseek-v4-flash-0731",
    name: "DeepSeek V4 Flash 0731",
    context_length: 1_000_000,
    pricing: { prompt: "0.00000009", completion: "0.00000018", input_cache_read: "0.000000018" },
  },
];

export async function createWorld(label: string): Promise<E2eWorld> {
  // `realpath` matters on Windows: `os.tmpdir()` can hand back an 8.3 short
  // path, and `process.cwd()` inside the subprocess would then report the long
  // form — so paths recorded in the transcript would not compare equal to the
  // ones the test holds.
  const root = await realpath(await mkdtemp(join(tmpdir(), `braid-e2e-${label}-`)));
  const home = join(root, "home");
  const project = join(root, "project");
  await mkdir(home, { recursive: true });
  await mkdir(project, { recursive: true });

  // Seed the catalog cache so the resolver never needs the network.
  const cacheDir = join(home, ".braid", "cache");
  await mkdir(cacheDir, { recursive: true });
  await writeFile(
    join(cacheDir, "openrouter-models.json"),
    JSON.stringify({ fetchedAt: new Date().toISOString(), models: E2E_CATALOG }, null, 2),
    "utf8",
  );

  return {
    root,
    home,
    project,
    async dispose() {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

/** Deep-merge-free config writer: braid merges this over its built-in defaults. */
export async function writeProjectConfig(world: E2eWorld, config: unknown): Promise<void> {
  await writeFile(join(world.project, "braid.config.jsonc"), JSON.stringify(config, null, 2), "utf8");
}

/**
 * The standard project config for run tests: one openrouter-engine model, which
 * is what routes the session through the fake server (the Anthropic engine
 * would shell out to the real `claude` CLI). MCP is off so no server is spawned.
 */
export function e2eConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    models: {
      e2e: { engine: "openrouter", id: "e2e/fake-model", track: "pinned", params: {} },
    },
    defaults: { coordinator: "e2e", subagent: "e2e", background: "e2e", securityCoordinator: "e2e" },
    openrouter: { maxCostPerSessionUsd: 5, maxCostPerDayUsd: 20 },
    delegation: { maxDepth: 2, pool: ["e2e"], confirmAboveUsd: 1 },
    mcp: { enabled: false },
    ...overrides,
  };
}

export async function writeProjectFile(world: E2eWorld, relPath: string, content: string): Promise<string> {
  const full = join(world.project, relPath);
  await mkdir(join(full, ".."), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

// ─────────────────────────────────────────────────────────────────────────────
// Running the CLI
// ─────────────────────────────────────────────────────────────────────────────

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** stdout + stderr, for assertions that don't care which stream carried it. */
  output: string;
}

interface ExecOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

function execFileCapture(command: string, args: string[], opts: ExecOptions): Promise<RunResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      // Never use a shell: argument quoting differs between cmd.exe and sh, and
      // these tests must behave identically everywhere.
      shell: false,
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, opts.timeoutMs ?? 60_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => (stdout += d));
    child.stderr.on("data", (d: string) => (stderr += d));

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(
          new Error(
            `e2e: "${command} ${args.join(" ")}" timed out after ${opts.timeoutMs ?? 60_000}ms\n` +
              `stdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
        return;
      }
      resolvePromise({ code: code ?? -1, stdout, stderr, output: stdout + stderr });
    });
  });
}

export interface RunBraidOptions {
  /** Fake OpenRouter base URL. Required for any command that talks to a model. */
  baseUrl?: string;
  /** Extra environment for the subprocess. */
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Override the working directory (defaults to the world's project dir). */
  cwd?: string;
  /**
   * Skip the network-redirect preload. Only for the opt-in live smoke test,
   * which is the one case that is allowed to reach the real API.
   */
  live?: boolean;
}

/**
 * Run `node dist/cli/index.js <args>` the way a user would, inside the world's
 * fake HOME and project directory.
 */
export async function runBraid(
  world: E2eWorld,
  args: string[],
  options: RunBraidOptions = {},
): Promise<RunResult> {
  await ensureBuilt();

  const env: NodeJS.ProcessEnv = { ...process.env };
  // Point every home-directory lookup at the temp world.
  env["HOME"] = world.home;
  env["USERPROFILE"] = world.home;
  delete env["HOMEDRIVE"];
  delete env["HOMEPATH"];
  delete env["XDG_CONFIG_HOME"];
  // A placeholder key: the engine refuses to send without one, and the fake
  // server does not check it (a test may assert it was forwarded).
  env["OPENROUTER_API_KEY"] = "e2e-fake-key-not-a-real-credential";
  if (options.baseUrl) env["BRAID_E2E_OPENROUTER_BASE"] = options.baseUrl;

  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }

  const nodeArgs = options.live
    ? [cliEntry, ...args]
    : ["--import", pathToFileURL(preloadPath).href, cliEntry, ...args];

  return execFileCapture(process.execPath, nodeArgs, {
    cwd: options.cwd ?? world.project,
    env,
    timeoutMs: options.timeoutMs ?? 60_000,
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// Reading back what the run left behind
// ─────────────────────────────────────────────────────────────────────────────

export interface TranscriptFile {
  path: string;
  projectHash: string;
  sessionId: string;
  records: Array<Record<string, unknown>>;
}

/** Every transcript under the world's fake `~/.braid/sessions`. */
export async function readTranscripts(world: E2eWorld): Promise<TranscriptFile[]> {
  const root = join(world.home, ".braid", "sessions");
  if (!existsSync(root)) return [];
  const out: TranscriptFile[] = [];
  for (const projectDir of await readdir(root, { withFileTypes: true })) {
    if (!projectDir.isDirectory()) continue;
    const dir = join(root, projectDir.name);
    for (const file of await readdir(dir)) {
      if (!file.endsWith(".jsonl")) continue;
      const path = join(dir, file);
      const text = await readFile(path, "utf8");
      const records = text
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      out.push({
        path,
        projectHash: projectDir.name,
        sessionId: file.slice(0, -".jsonl".length),
        records,
      });
    }
  }
  return out;
}

export function transcriptFor(files: TranscriptFile[], sessionId: string): TranscriptFile {
  const found = files.find((f) => f.sessionId === sessionId);
  if (!found) {
    throw new Error(
      `e2e: no transcript for session ${sessionId} (have: ${files.map((f) => f.sessionId).join(", ") || "none"})`,
    );
  }
  return found;
}

/** The `event` payloads of a transcript, in order. */
export function eventsOf(file: TranscriptFile): Array<Record<string, unknown>> {
  return file.records
    .filter((r) => r["kind"] === "event")
    .map((r) => r["event"] as Record<string, unknown>);
}

export interface LedgerRecord {
  ts: string;
  sessionId: string;
  parentSessionId?: string;
  label?: string;
  engine: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  costUsd?: number;
}

/** The world's fake `~/.braid/usage/ledger.jsonl`, parsed. */
export async function readLedger(world: E2eWorld): Promise<LedgerRecord[]> {
  const path = join(world.home, ".braid", "usage", "ledger.jsonl");
  if (!existsSync(path)) return [];
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as LedgerRecord);
}

/**
 * Parse the JSON document `--output-format json` prints on stdout. Fails with
 * the raw streams attached, because a malformed document is nearly always a
 * crash that printed to stderr.
 */
export function parseJsonOutput(result: RunResult): Record<string, unknown> {
  try {
    return JSON.parse(result.stdout) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `e2e: stdout was not valid JSON (${String(err)})\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
  }
}
