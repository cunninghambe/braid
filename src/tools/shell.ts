/**
 * Shell tool - PowerShell on Windows, bash elsewhere. Captures combined
 * stdout+stderr, reports a non-zero exit code in the output text, kills the
 * process tree on timeout, and persists the working directory across calls
 * within a session by mutating ToolContext.cwd in place (the executor is
 * expected to reuse one ToolContext per session, so this propagates to every
 * subsequent tool call - including path confinement roots for Read/Write/
 * Edit/Glob/Grep - exactly like a real interactive shell's cwd would).
 *
 * On Linux, bash runs under a bubblewrap OS-sandbox when a functional `bwrap`
 * is available (see README "Sandbox (Linux)"). This is the second wall behind
 * the textual permission matcher: the matcher is a text compare on the command
 * line and can never be complete, so a sandbox gives the model-run Bash a
 * mount-namespaced environment where braid's own config and Claude Code's
 * permission settings are read-only and, on request, the network is gone and
 * chosen paths are invisible. Absence or failure of bwrap degrades to today's
 * unsandboxed behavior - never to a broken shell; `braid doctor` reports it.
 */
import { spawn, execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";
import { loadConfig } from "../config/load.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
// Distinctive marker used to smuggle the post-command cwd out through stdout
// without disturbing the model-facing output (stripped before returning).
const CWD_MARKER = "@@BRAID_CWD@@";

interface ShellInput {
  command: string;
  timeout: number;
  description?: string;
}

function parseInput(input: unknown): ShellInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const command = obj["command"];
  if (typeof command !== "string" || command.length === 0) {
    return { error: "command must be a non-empty string." };
  }

  const timeoutRaw = obj["timeout"];
  let timeout = DEFAULT_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0) {
      return { error: "timeout must be a positive number of milliseconds." };
    }
    timeout = Math.min(timeoutRaw, MAX_TIMEOUT_MS);
  }

  const descriptionRaw = obj["description"];
  if (descriptionRaw !== undefined && typeof descriptionRaw !== "string") {
    return { error: "description must be a string." };
  }

  const result: ShellInput = { command, timeout };
  if (descriptionRaw !== undefined) result.description = descriptionRaw;
  return result;
}

function buildWrappedCommand(command: string): string {
  if (process.platform === "win32") {
    return [
      command,
      "$__braid_exit = 0",
      "if ($LASTEXITCODE -ne $null) { $__braid_exit = $LASTEXITCODE }",
      "elseif (-not $?) { $__braid_exit = 1 }",
      `Write-Output "${CWD_MARKER}$($PWD.Path)"`,
      "exit $__braid_exit",
    ].join("\n");
  }
  return [
    command,
    "__braid_exit=$?",
    `printf '\\n${CWD_MARKER}%s\\n' "$PWD"`,
    "exit $__braid_exit",
  ].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Bubblewrap sandbox (Linux only)
// ─────────────────────────────────────────────────────────────────────────────

export type SandboxMode = "auto" | "off";
export type SandboxNetwork = "allow" | "deny";

/** Where a `sandbox.hide` path landed: directories become empty tmpfs, files
 *  are replaced by a /dev/null ro-bind. The caller (plan resolution) does the
 *  `stat` because this mapping is pure and must stay free of I/O. */
export interface SandboxHidePath {
  path: string;
  isDir: boolean;
}

/** The effective, fully-resolved sandbox plan for the shell tool. */
export interface SandboxPlan {
  mode: SandboxMode;
  network: SandboxNetwork;
  /** Absolute, existence-filtered paths layered read-only over the root. */
  protect: string[];
  /** Absolute, existence-filtered paths made inaccessible. */
  hide: SandboxHidePath[];
}

// Always read-only inside the sandbox: the permission settings and config the
// model runs under. Protecting them is integrity, not confidentiality — a
// ro-bind keeps them readable, but a model-driven `Bash` call can no longer
// rewrite the very rules it runs under (add an allow rule, edit the MCP server
// registry, ...) regardless of what the textual matcher happens to miss.
const SANDBOX_PROTECT_BUILTINS: readonly string[] = [
  "~/.claude/settings.json",
  "~/.claude/settings.local.json",
  "$PWD/.claude/settings.json",
  "$PWD/.claude/settings.local.json",
  "~/.braid/config.jsonc",
  "$PWD/braid.config.jsonc",
  "~/.claude.json",
];

/** Expand a leading `~` / `$HOME` against the process home. Relative entries
 *  (no expansion possible) are passed through and filtered later. */
function expandHome(path: string, home: string): string {
  if (path === "~" || path === "$HOME") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  if (path.startsWith("$HOME/")) return join(home, path.slice("$HOME/".length));
  return path;
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the effective sandbox plan for a project, once per process per cwd.
 *
 * The shell tool reaches config by resolving the plan itself rather than
 * receiving it through `ToolContext`: `ToolContext` deliberately carries no
 * config, and braid loads config once at startup anyway. Failing loudly here
 * would contradict the cardinal rule (never break a working setup), so the run
 * path wraps this in try/catch and degrades to the unsandboxed spawn.
 *
 * `cwd` defaults to `process.cwd()`; doctor passes the project dir it was
 * given so its reporting matches what the tool will do.
 */
export async function resolveSandboxPlan(cwd?: string): Promise<SandboxPlan> {
  const projectCwd = cwd ?? process.cwd();
  if (sandboxPlanCache?.cwd === projectCwd) return sandboxPlanCache.plan;
  const plan = computeSandboxPlan(projectCwd);
  sandboxPlanCache = { cwd: projectCwd, plan };
  return plan;
}

let sandboxPlanCache: { cwd: string; plan: Promise<SandboxPlan> } | undefined;

async function computeSandboxPlan(projectCwd: string): Promise<SandboxPlan> {
  const home = homedir();
  const { config } = await loadConfig(projectCwd);
  const sandbox = config.sandbox;

  const protect: string[] = [];
  const seenProtect = new Set<string>();
  const protectSources = SANDBOX_PROTECT_BUILTINS.map((p) =>
    p.replace("$PWD", projectCwd),
  ).concat(sandbox.protect ?? []);
  for (const raw of protectSources) {
    const p = expandHome(raw, home);
    // Nonexistent paths are skipped (they have nothing to protect) so that a
    // machine without ~/.claude.json does not build a bogus bwrap argument.
    if (seenProtect.has(p)) continue;
    if (await exists(p)) {
      seenProtect.add(p);
      protect.push(p);
    }
  }

  const hide: SandboxHidePath[] = [];
  const seenHide = new Set<string>();
  for (const raw of sandbox.hide ?? []) {
    const p = expandHome(raw, home);
    if (seenHide.has(p)) continue;
    let info;
    try {
      info = await stat(p);
    } catch {
      continue; // nonexistent path: nothing to hide
    }
    seenHide.add(p);
    hide.push({ path: p, isDir: info.isDirectory() });
  }

  return { mode: sandbox.mode ?? "auto", network: sandbox.network ?? "allow", protect, hide };
}

/**
 * Map a resolved plan to bwrap arguments. Pure and synchronous by design: the
 * caller has already expanded `~` and dropped nonexistent paths, and has
 * resolved each hide entry to dir-vs-file, so no I/O belongs here and the unit
 * tests can pin the exact argv.
 *
 * Order matters: `--dev-bind / /` establishes the writable root first, then
 * each later binding for the same mountpoint (ro-bind for protect, tmpfs or
 * /dev/null for hide) overrides it. `--unshare-net` comes last so it reads as
 * "with everything above, plus no network". `--die-with-parent` means the
 * whole subtree dies with braid rather than leaking.
 */
export function buildSandboxArgs(opts: {
  network: SandboxNetwork;
  protect: string[];
  hide: SandboxHidePath[];
}): string[] {
  const args: string[] = ["--die-with-parent", "--dev-bind", "/", "/"];
  for (const p of opts.protect) args.push("--ro-bind", p, p);
  for (const { path, isDir } of opts.hide) {
    // Directory -> an empty tmpfs (content unreachable); file -> a /dev/null
    // ro-bind (reads as empty, writes fail). Both make the path reasonably
    // inaccessible while keeping the mountpoint valid.
    if (isDir) args.push("--tmpfs", path);
    else args.push("--ro-bind", "/dev/null", path);
  }
  if (opts.network === "deny") args.push("--unshare-net");
  return args;
}

/**
 * Functional bwrap probe, cached per process.
 *
 * Presence is not function: Ubuntu ≥23.10 restricts unprivileged user
 * namespaces via AppArmor, so `which bwrap` can succeed while every sandbox
 * launch fails immediately. This spawns `bwrap --ro-bind / / /bin/true` — the
 * same operation the tool relies on — rather than trusting `--version`.
 */
export async function probeBwrap(): Promise<boolean> {
  if (bwrapProbeCache !== undefined) return bwrapProbeCache;
  bwrapProbeCache = await runBwrapProbe();
  return bwrapProbeCache;
}

let bwrapProbeCache: boolean | undefined;

const BWRAP_PROBE_TIMEOUT_MS = 10_000;

function runBwrapProbe(): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const child = spawn("bwrap", ["--ro-bind", "/", "/", "/bin/true"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const settle = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    // Never let a wedged bwrap hang the probe (and hence the first shell call).
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      settle(false);
    }, BWRAP_PROBE_TIMEOUT_MS);
    child.on("error", () => settle(false));
    child.on("close", (code) => settle(code === 0));
  });
}

// Test seams: injected implementations let the spawn-path unit tests drive the
// probe and plan without a bwrap on the machine. Default is the real code.
type ProbeImpl = () => Promise<boolean>;
type PlanImpl = (cwd?: string) => Promise<SandboxPlan>;
let probeImpl: ProbeImpl | undefined;
let planImpl: PlanImpl | undefined;

/** @internal test hook — swap the probe for a stub (or restore with undefined). */
export function setSandboxProbeForTesting(impl?: ProbeImpl): void {
  probeImpl = impl;
}

/** @internal test hook — swap the plan resolver for a stub (or restore with undefined). */
export function setSandboxPlanForTesting(impl?: PlanImpl): void {
  planImpl = impl;
}

/** @internal test hook — drop the cached probe result so tests can re-probe. */
export function resetSandboxProbeCacheForTesting(): void {
  bwrapProbeCache = undefined;
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {
      /* best-effort; process may have already exited */
    });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

/** Strips the trailing cwd marker line from combined output, if present. */
function extractCwdMarker(combined: string): { output: string; cwd?: string } {
  const idx = combined.lastIndexOf(CWD_MARKER);
  if (idx === -1) {
    return { output: combined.replace(/\n+$/, "") };
  }
  const before = combined.slice(0, idx);
  const after = combined.slice(idx + CWD_MARKER.length);
  const newlineIdx = after.indexOf("\n");
  const cwdLine = (newlineIdx === -1 ? after : after.slice(0, newlineIdx)).trim();
  const rest = newlineIdx === -1 ? "" : after.slice(newlineIdx + 1);
  const output = (before.replace(/\n$/, "") + rest).replace(/\n+$/, "");
  return { output, cwd: cwdLine.length > 0 ? cwdLine : undefined };
}

export const shellTool: ToolHandler = {
  definition: {
    // Named "Bash" for permission-rule parity with Claude Code, NOT because it
    // runs bash — on Windows it runs PowerShell. The name is the identifier
    // that `settings.json` rules like `Bash(git *)` match against, and sharing
    // one permission config across both harnesses is the whole point. Renaming
    // this to "Shell" silently voids every existing Bash(...) rule.
    name: "Bash",
    description:
      "Executes a shell command (PowerShell on Windows, bash elsewhere) and returns combined " +
      "stdout+stderr. Non-zero exit codes are reported in the output. The working directory persists " +
      "across calls within a session.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to execute." },
        timeout: {
          type: "number",
          description: "Timeout in milliseconds. Default 120000, max 600000.",
        },
        description: { type: "string", description: "Short human-readable description of the command." },
      },
      required: ["command"],
    },
  },

  async run(input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = parseInput(input);
    if ("error" in parsed) {
      return { output: parsed.error, isError: true };
    }

    const wrapped = buildWrappedCommand(parsed.command);
    const cwd = ctx.cwd;
    const isWindows = process.platform === "win32";

    // Decorate the spawn with bwrap (Linux only) when the plan says to and a
    // functional bwrap exists. Every failure here — plan resolution throwing,
    // probe failing or absent, mode "off" — degrades to the unsandboxed spawn
    // below, preserving today's behavior exactly. The sandbox is a second wall;
    // it must never become a reason the shell breaks.
    let bwrapArgs: string[] | undefined;
    if (!isWindows) {
      try {
        const plan = planImpl ? await planImpl() : await resolveSandboxPlan();
        if (plan.mode !== "off") {
          const probeOk = probeImpl ? await probeImpl() : await probeBwrap();
          if (probeOk) {
            bwrapArgs = buildSandboxArgs({
              network: plan.network,
              protect: plan.protect,
              hide: plan.hide,
            });
          }
        }
      } catch {
        // Any sandbox-side failure must be invisible to the shell call.
      }
    }

    const bin = isWindows ? "powershell.exe" : bwrapArgs !== undefined ? "bwrap" : "/bin/bash";
    const args = isWindows
      ? ["-NoProfile", "-NonInteractive", "-Command", wrapped]
      : bwrapArgs !== undefined
        ? [...bwrapArgs, "/bin/bash", "-c", wrapped]
        : ["-c", wrapped];

    return new Promise<ToolResult>((resolve) => {
      const child = spawn(bin, args, {
        cwd,
        windowsHide: true,
        detached: !isWindows,
      });

      let combined = "";
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) killTree(child.pid);
      }, parsed.timeout);

      child.stdout.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf-8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf-8");
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ output: `Failed to start shell: ${(err as Error).message}`, isError: true });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const { output, cwd: newCwd } = extractCwdMarker(combined);
        if (newCwd) {
          ctx.cwd = newCwd;
        }

        if (timedOut) {
          resolve({
            output: `${output}\n\n[Command timed out after ${parsed.timeout}ms and was terminated]`,
            isError: true,
            meta: { timedOut: true, exitCode: code, cwd: ctx.cwd },
          });
          return;
        }

        const exitCode = code ?? 0;
        const suffix = exitCode !== 0 ? `\n\n[exit code: ${exitCode}]` : "";
        resolve({
          output: `${output}${suffix}`,
          isError: false,
          meta: { exitCode, cwd: ctx.cwd },
        });
      });
    });
  },
};
