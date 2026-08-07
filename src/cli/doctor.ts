/**
 * `braid doctor` — verify the environment before anything else fails mysteriously.
 *
 * Deliberately depends only on Node builtins so it keeps working even when a
 * subsystem is broken: doctor is what you run *because* something is broken.
 * One deliberate exception: the sandbox check reuses the shell tool's bwrap
 * probe and plan resolution (../tools/shell.js). Doctor and the tool must
 * measure the *same* reality here — a probe implemented twice would drift,
 * and a probe's answer is exactly what we must not disagree on.
 */

import { access, readFile, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { probeBwrap, resolveSandboxPlan } from "../tools/shell.js";

export interface CheckResult {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  /**
   * Copy-pasteable remediation for a non-ok check, printed as `  fix: …`
   * indented directly beneath the check line. Every WARN/FAIL check carries
   * one; `ok` checks never do, so the fix line is the answer to "what do I
   * do about this?" rather than decoration.
   */
  fix?: string;
}

/**
 * A command-prefix rule (`Tool(prefix:*)`) that can only ever match when its
 * prefix is followed by whitespace, so a prefix ending mid-path is silently
 * dead: `Bash(rm -rf /home/brad/.ssh:*)` never fires on
 * `rm -rf /home/brad/.ssh/id_rsa` because the char after the prefix is `/`,
 * not a space.
 */
export interface InertPrefixRule {
  /** The offending rule as written in the settings file. */
  rule: string;
  /** The equivalent glob spelling (colon dropped) that actually matches paths. */
  suggestion: string;
}

/**
 * A `Tool(prefix:*)` rule whose prefix must end in a non-space character.
 * Command prefix boundaries are whitespace-only, so a prefix ending in
 * whitespace is already open-ended (matches anything after it) — only a
 * space-terminated boundary is the trap.
 */
const INERT_PREFIX_RULE = /^(Bash|Shell|PowerShell|Pwsh)\((.+(?<![\s])):\*\)$/;

/**
 * Finds command-prefix rules whose prefix names a path. Such a rule can only
 * match when the path is followed by whitespace — never when it continues
 * (`~/.ssh` followed by `/id_rsa`) — which is almost never what the author of
 * a path rule intended. Returns the glob spelling as the fix. Handles each
 * distinct rule string once, regardless of how many files list it.
 */
export function findInertPrefixRules(rules: Iterable<string>): InertPrefixRule[] {
  const found: InertPrefixRule[] = [];
  const seen = new Set<string>();
  for (const raw of rules) {
    const rule = raw.trim();
    if (rule.length === 0 || seen.has(rule)) continue;
    seen.add(rule);
    const match = INERT_PREFIX_RULE.exec(rule);
    if (!match) continue;
    const tool = match[1] as string;
    const prefix = match[2] as string;
    if (!prefix.includes("/")) continue;
    found.push({ rule, suggestion: `${tool}(${prefix}*)` });
  }
  return found;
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
  const nodeOk = Number(major) >= 20;
  checks.push({
    name: "node",
    status: nodeOk ? "ok" : "fail",
    detail: `v${process.versions.node}${nodeOk ? "" : " (requires >= 20)"}`,
    ...(nodeOk
      ? {}
      : { fix: "install Node >= 20 — https://nodejs.org — then re-run braid doctor" }),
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
      fix: persisted
        ? "restart the terminal so this process picks up the persisted value, or run the $env:OPENROUTER_API_KEY line above"
        : "export OPENROUTER_API_KEY=… (get a key at openrouter.ai/keys), then re-run braid doctor",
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
    ...(claudeBin ? {} : { fix: "run `claude` once to log in" }),
  });

  // Ripgrep: bundled, but confirm the binary actually resolves.
  let rgDetail = "not resolved";
  let rgStatus: CheckResult["status"] = "warn";
  let rgFix: string | undefined = "npm install restores the bundled ripgrep; otherwise install it on PATH (e.g. sudo apt install ripgrep)";
  try {
    const mod = (await import("@vscode/ripgrep")) as { rgPath?: string };
    if (mod.rgPath && (await exists(mod.rgPath))) {
      rgDetail = `bundled: ${mod.rgPath}`;
      rgStatus = "ok";
      rgFix = undefined;
    } else if (mod.rgPath) {
      rgDetail = `declared but missing on disk: ${mod.rgPath}`;
      rgStatus = "fail";
      rgFix = "npm install (or npm rebuild @vscode/ripgrep) to restore the bundled binary";
    }
  } catch (e) {
    rgDetail = `@vscode/ripgrep not loadable: ${(e as Error).message}`;
    rgStatus = "fail";
    rgFix = "npm install to restore the @vscode/ripgrep package";
  }
  const systemRg = await which("rg");
  checks.push({
    name: "ripgrep",
    status: rgStatus,
    detail: rgDetail + (systemRg ? ` (system rg also at ${systemRg})` : " (no system rg on PATH)"),
    ...(rgFix ? { fix: rgFix } : {}),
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
    ...(userSkillCount + projectSkillCount > 0
      ? {}
      : { fix: "add a skill dir with a SKILL.md — e.g. ~/.claude/skills/<name>/SKILL.md" }),
  });

  const settings = join(home, ".claude", "settings.json");
  const localSettings = join(home, ".claude", "settings.local.json");
  let ruleCount = 0;
  let defaultMode: string | undefined;
  const permissionRules: string[] = [];
  for (const p of [settings, localSettings]) {
    if (!(await exists(p))) continue;
    try {
      const parsed = JSON.parse(await readFile(p, "utf8")) as {
        permissions?: { allow?: string[]; deny?: string[]; ask?: string[]; defaultMode?: string };
      };
      const perms = parsed.permissions ?? {};
      ruleCount += (perms.allow?.length ?? 0) + (perms.deny?.length ?? 0) + (perms.ask?.length ?? 0);
      permissionRules.push(
        ...(perms.allow ?? []),
        ...(perms.deny ?? []),
        ...(perms.ask ?? []),
      );
      if (perms.defaultMode) defaultMode = perms.defaultMode;
    } catch {
      /* reported below as a parse warning by the evaluator itself */
    }
  }
  const hasSettings = (await exists(settings)) || (await exists(localSettings));
  checks.push({
    name: "permissions",
    status: hasSettings ? "ok" : "warn",
    detail: hasSettings
      ? `${ruleCount} rule(s) from ~/.claude/settings*.json (shared with Claude Code)`
      : "no ~/.claude/settings.json — every tool call defaults to 'ask'",
    ...(hasSettings
      ? {}
      : { fix: "create ~/.claude/settings.json with a permissions block, or pass --allow \"Tool(rule)\" for this run" }),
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
      fix:
        "remove permissions.defaultMode from your settings file, or pass --allow <rule> / --dangerously-allow-all for this run",
    });
  }

  // A command-prefix rule whose prefix ends mid-path is silently dead: command
  // prefix boundaries are whitespace-only, so `Bash(rm -rf ~/.ssh:*)` never
  // fires on `rm -rf ~/.ssh/id_rsa` (the char after the prefix is `/`, not a
  // space). Authors reach for this shape by analogy with the documented
  // `Bash(ssh:*)` form; name it and offer the glob spelling that matches.
  for (const { rule, suggestion } of findInertPrefixRules(permissionRules)) {
    checks.push({
      name: "permissions rules",
      status: "warn",
      detail:
        `rule "${rule}" is inert for path continuations — command prefix boundaries ` +
        `are whitespace-only, so it only ever matches when the path is followed by ` +
        `a space. Use the glob spelling instead: "${suggestion}"`,
      fix: `rewrite the rule as the glob spelling — ${suggestion}`,
    });
  }

  // Sandbox — the OS-level second wall behind the textual permission matcher
  // (README "Sandbox (Linux)"). The important subtlety this reports is that
  // bwrap's *presence* says nothing about whether it *functions*: on Ubuntu
  // ≥23.10 unprivileged user namespaces are gated behind AppArmor, and a
  // present-but-blocked bwrap silently means "unsandboxed" — the worst kind of
  // false confidence. Doctor names it and gives the pointer.
  if (platform() === "linux") {
    const bwrapBin = await which("bwrap");
    const bwrapWorks = await probeBwrap();
    const plan = await resolveSandboxPlan(cwd);

    if (!bwrapBin) {
      checks.push({
        name: "sandbox",
        status: "warn",
        detail:
          "bwrap not found — the shell tool runs unsandboxed (OS sandbox is off). " +
          "Install bubblewrap: sudo apt install bubblewrap",
        fix: "sudo apt install bubblewrap",
      });
    } else if (!bwrapWorks) {
      checks.push({
        name: "sandbox",
        status: "warn",
        detail:
          `${bwrapBin} present, but a functional probe failed — the shell tool runs unsandboxed. ` +
          `On Ubuntu ≥23.10 this is usually AppArmor restricting unprivileged user namespaces ` +
          `(kernel.apparmor_restrict_unprivileged_userns=1). A kernel/sysctl change that permits ` +
          `unprivileged userns (e.g. sysctl -w kernel.apparmor_restrict_unprivileged_userns=0), or ` +
          `an AppArmor userns profile, would enable it — a pointer, not a blanket instruction: ` +
          `weigh the broader unprivileged-namespace risk before changing it system-wide.`,
        fix:
          "permit unprivileged userns — e.g. sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 — or add an AppArmor userns profile (weigh the risk first; see the detail)",
      });
    } else {
      checks.push({
        name: "sandbox",
        status: "ok",
        detail:
          plan.mode === "off"
            ? `${bwrapBin} works, but sandbox is off by config (sandbox.mode: "off") — the shell tool runs unsandboxed deliberately`
            : `${bwrapBin} works; auto mode: ${plan.protect.length} protected, ` +
              `${plan.hide.length} hidden, network ${plan.network === "deny" ? "denied" : "allowed"}`,
      });
    }
  } else {
    checks.push({
      name: "sandbox",
      status: "ok",
      detail: "not applicable — bubblewrap sandboxing is Linux-only",
    });
  }

  // MCP servers come from Claude Code's own config.
  const claudeJson = join(home, ".claude.json");
  let mcpDetail = "no ~/.claude.json";
  let mcpStatus: CheckResult["status"] = "warn";
  let mcpFix: string | undefined =
    "optional — register a server with `claude mcp add <name> -- <command>` (or edit ~/.claude.json mcpServers)";
  if (await exists(claudeJson)) {
    try {
      const raw = await readFile(claudeJson, "utf8");
      const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
      const names = Object.keys(parsed.mcpServers ?? {});
      if (names.length) {
        mcpDetail = `${names.length} server(s): ${names.join(", ")}`;
        mcpStatus = "ok";
        mcpFix = undefined;
      } else {
        mcpDetail = "none configured";
        mcpStatus = "warn";
      }
    } catch (e) {
      mcpDetail = `unparseable: ${(e as Error).message}`;
      mcpStatus = "fail";
      mcpFix = "repair the JSON in ~/.claude.json (a parse error here is a hard failure)";
    }
  }
  checks.push({
    name: "mcp servers",
    status: mcpStatus,
    detail: mcpDetail,
    ...(mcpFix ? { fix: mcpFix } : {}),
  });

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
          fix: "run `claude` and complete each server's authorization — braid reuses it on later runs",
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
  const lines: string[] = [];
  for (const c of checks) {
    lines.push(`  ${icon[c.status]}  ${c.name.padEnd(width)}  ${c.detail}`);
    // Remediation is the point of doctor: it must be readable and indented
    // directly under its check, not buried at the end where a long FAIL row
    // would separate the two.
    if (c.status !== "ok" && c.fix) {
      lines.push(`  fix: ${c.fix}`);
    }
  }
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
