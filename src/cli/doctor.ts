/**
 * `braid doctor` — verify the environment before anything else fails mysteriously.
 *
 * Deliberately depends only on Node builtins so it keeps working even when a
 * subsystem is broken: doctor is what you run *because* something is broken.
 */

import { access, readFile, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

export interface CheckResult {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function which(cmd: string): Promise<string | undefined> {
  const isWin = platform() === "win32";
  const probe = isWin ? "where" : "which";
  return new Promise((resolve) => {
    const child = spawn(probe, [cmd], { shell: false });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", () => resolve(undefined));
    child.on("close", (code) => {
      const first = out.split(/\r?\n/).find((l) => l.trim().length > 0);
      resolve(code === 0 && first ? first.trim() : undefined);
    });
  });
}

/**
 * Read a persisted (non-process) environment variable.
 *
 * On Windows, `setx` writes to HKCU\Environment; processes started earlier keep
 * their original block, so `process.env` can lack a value the user genuinely
 * set. We read the registry to distinguish "never set" from "set but stale
 * process". Returns undefined on non-Windows or when absent.
 */
async function readPersistedEnv(name: string): Promise<string | undefined> {
  if (platform() !== "win32") return undefined;
  return new Promise((resolve) => {
    const child = spawn("reg", ["query", "HKCU\\Environment", "/v", name], { shell: false });
    let out = "";
    child.stdout.on("data", (d) => (out += String(d)));
    child.on("error", () => resolve(undefined));
    child.on("close", () => {
      // Output line looks like:  NAME    REG_SZ    value
      const line = out.split(/\r?\n/).find((l) => l.includes(name) && l.includes("REG_"));
      if (!line) return resolve(undefined);
      const parts = line.trim().split(/\s{2,}/);
      const value = parts[parts.length - 1];
      resolve(value && value !== name ? value.trim() : undefined);
    });
  });
}

async function countSkills(dir: string): Promise<number> {
  try {
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(dir, { withFileTypes: true });
    let n = 0;
    for (const e of entries) {
      if (e.isDirectory() && (await exists(join(dir, e.name, "SKILL.md")))) n++;
    }
    return n;
  } catch {
    return 0;
  }
}

export async function runDoctor(cwd: string): Promise<CheckResult[]> {
  const home = homedir();
  const checks: CheckResult[] = [];

  // Runtime
  const [major] = process.versions.node.split(".");
  checks.push({
    name: "node",
    status: Number(major) >= 20 ? "ok" : "fail",
    detail: `v${process.versions.node}${Number(major) >= 20 ? "" : " (requires >= 20)"}`,
  });

  // OpenRouter auth — needed by the OpenRouter engine only.
  const orKey = process.env["OPENROUTER_API_KEY"];
  if (orKey) {
    checks.push({
      name: "OPENROUTER_API_KEY",
      status: "ok",
      detail: `set (${orKey.slice(0, 8)}…, ${orKey.length} chars)`,
    });
  } else {
    // Windows-specific trap: `setx` persists the variable but does not update
    // already-running processes, so a user who just set it sees "not set" and
    // reasonably concludes it failed. Detect the persisted value and say so.
    const persisted = await readPersistedEnv("OPENROUTER_API_KEY");
    checks.push({
      name: "OPENROUTER_API_KEY",
      status: "warn",
      detail: persisted
        ? `set in your user environment (${persisted.length} chars) but NOT visible to this process — ` +
          `restart the terminal, or run: $env:OPENROUTER_API_KEY = ` +
          `[Environment]::GetEnvironmentVariable('OPENROUTER_API_KEY','User')`
        : "not set — OpenRouter models (flash, kimi) cannot run. Anthropic models are unaffected.",
    });
  }

  // Anthropic auth is owned by the claude CLI; braid never handles it.
  const claudeBin = await which("claude");
  checks.push({
    name: "claude CLI",
    status: claudeBin ? "ok" : "warn",
    detail: claudeBin
      ? `${claudeBin} (subscription auth stays inside this client)`
      : "not found — Anthropic-engine models (fable, opus, sonnet) unavailable",
  });

  // Ripgrep: bundled, but confirm the binary actually resolves.
  let rgDetail = "not resolved";
  let rgStatus: CheckResult["status"] = "warn";
  try {
    const mod = (await import("@vscode/ripgrep")) as { rgPath?: string };
    if (mod.rgPath && (await exists(mod.rgPath))) {
      rgDetail = `bundled: ${mod.rgPath}`;
      rgStatus = "ok";
    } else if (mod.rgPath) {
      rgDetail = `declared but missing on disk: ${mod.rgPath}`;
      rgStatus = "fail";
    }
  } catch (e) {
    rgDetail = `@vscode/ripgrep not loadable: ${(e as Error).message}`;
    rgStatus = "fail";
  }
  const systemRg = await which("rg");
  checks.push({
    name: "ripgrep",
    status: rgStatus,
    detail: rgDetail + (systemRg ? ` (system rg also at ${systemRg})` : " (no system rg on PATH)"),
  });

  // Shared knowledge sources — these are consumed in place, not copied.
  const userSkills = join(home, ".claude", "skills");
  const projectSkills = join(cwd, ".claude", "skills");
  const userSkillCount = await countSkills(userSkills);
  const projectSkillCount = await countSkills(projectSkills);
  checks.push({
    name: "skills",
    status: userSkillCount + projectSkillCount > 0 ? "ok" : "warn",
    detail: `${userSkillCount} user, ${projectSkillCount} project (plugin skills counted at load)`,
  });

  const settings = join(home, ".claude", "settings.json");
  const localSettings = join(home, ".claude", "settings.local.json");
  let ruleCount = 0;
  let defaultMode: string | undefined;
  for (const p of [settings, localSettings]) {
    if (!(await exists(p))) continue;
    try {
      const parsed = JSON.parse(await readFile(p, "utf8")) as {
        permissions?: { allow?: string[]; deny?: string[]; ask?: string[]; defaultMode?: string };
      };
      const perms = parsed.permissions ?? {};
      ruleCount += (perms.allow?.length ?? 0) + (perms.deny?.length ?? 0) + (perms.ask?.length ?? 0);
      if (perms.defaultMode) defaultMode = perms.defaultMode;
    } catch {
      /* reported below as a parse warning by the evaluator itself */
    }
  }
  checks.push({
    name: "permissions",
    status: (await exists(settings)) || (await exists(localSettings)) ? "ok" : "warn",
    detail:
      (await exists(settings)) || (await exists(localSettings))
        ? `${ruleCount} rule(s) from ~/.claude/settings*.json (shared with Claude Code)`
        : "no ~/.claude/settings.json — every tool call defaults to 'ask'",
  });

  // Honesty over convenience: braid enforces allow/deny/ask only. Rather than
  // guess what a mode like "auto" should mean and risk silently widening
  // permissions, say plainly that it is not honored and what applies instead.
  if (defaultMode && defaultMode !== "default") {
    checks.push({
      name: "permissions mode",
      status: "warn",
      detail:
        `settings set permissions.defaultMode="${defaultMode}", which braid does not honor. ` +
        `Unmatched tool calls fall back to 'ask' (denied in headless runs). ` +
        `Use --allow <rule> or --dangerously-allow-all for this run.`,
    });
  }

  // MCP servers come from Claude Code's own config.
  const claudeJson = join(home, ".claude.json");
  let mcpDetail = "no ~/.claude.json";
  let mcpStatus: CheckResult["status"] = "warn";
  if (await exists(claudeJson)) {
    try {
      const raw = await readFile(claudeJson, "utf8");
      const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
      const names = Object.keys(parsed.mcpServers ?? {});
      mcpDetail = names.length ? `${names.length} server(s): ${names.join(", ")}` : "none configured";
      mcpStatus = names.length ? "ok" : "warn";
    } catch (e) {
      mcpDetail = `unparseable: ${(e as Error).message}`;
      mcpStatus = "fail";
    }
  }
  checks.push({ name: "mcp servers", status: mcpStatus, detail: mcpDetail });

  const authCache = join(home, ".claude", "mcp-needs-auth-cache.json");
  if (await exists(authCache)) {
    try {
      const raw = JSON.parse(await readFile(authCache, "utf8")) as unknown;
      const pending = Array.isArray(raw) ? raw.length : Object.keys(raw as object).length;
      if (pending > 0) {
        checks.push({
          name: "mcp auth",
          status: "warn",
          detail: `${pending} server(s) need interactive authorization — authorize them in Claude Code; braid cannot run an OAuth flow`,
        });
      }
    } catch {
      /* non-fatal */
    }
  }

  // Braid's own state directory.
  const braidHome = join(home, ".braid");
  let stateDetail = "not created yet (will be created on first run)";
  if (await exists(braidHome)) {
    const ledger = join(braidHome, "usage", "ledger.jsonl");
    if (await exists(ledger)) {
      const s = await stat(ledger);
      stateDetail = `${braidHome} (ledger ${s.size} bytes)`;
    } else {
      stateDetail = `${braidHome} (no ledger yet)`;
    }
  }
  checks.push({ name: "braid state", status: "ok", detail: stateDetail });

  return checks;
}

export function formatDoctor(checks: CheckResult[]): string {
  const icon = { ok: "PASS", warn: "WARN", fail: "FAIL" } as const;
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map((c) => `  ${icon[c.status]}  ${c.name.padEnd(width)}  ${c.detail}`);
  const failed = checks.filter((c) => c.status === "fail").length;
  const warned = checks.filter((c) => c.status === "warn").length;
  const summary =
    failed > 0
      ? `\n${failed} failure(s), ${warned} warning(s) — braid will not run correctly until failures are fixed.`
      : warned > 0
        ? `\nNo failures, ${warned} warning(s) — some models or features are unavailable.`
        : `\nAll checks passed.`;
  return `braid doctor\n\n${lines.join("\n")}\n${summary}`;
}
