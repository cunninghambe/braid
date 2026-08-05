/**
 * Knowledge assembly primitives (SPEC.md §6.6, items 5-7):
 *
 *  - CLAUDE.md / AGENTS.md chain, user-level -> project root -> cwd-relative,
 *    same precedence as Claude Code.
 *  - MEMORY.md from a (caller-supplied, configurable) memory directory.
 *  - The environment block: cwd, platform, git state, and today's date.
 *
 * The environment block's date is the one volatile element in the whole
 * assembled context (SPEC.md §6.3 — prompt-cache stability). Every function
 * here that needs "now" takes it as a parameter rather than calling
 * `new Date()` internally, so a caller assembles it exactly once per session
 * and the result is fully deterministic and testable.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Project root / git detection
// ─────────────────────────────────────────────────────────────────────────────

export interface ProjectRootResult {
  /** Highest directory walked up to that contains a `.git` entry, or `cwd` if none was found. */
  root: string;
  isGitRepo: boolean;
}

/** Walks up from `cwd` looking for a `.git` entry (dir or file, for worktrees/submodules). */
export async function findProjectRoot(cwd: string): Promise<ProjectRootResult> {
  let dir = path.resolve(cwd);
  for (;;) {
    if (await pathExists(path.join(dir, ".git"))) {
      return { root: dir, isGitRepo: true };
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      // Hit the filesystem root without finding a repo.
      return { root: path.resolve(cwd), isGitRepo: false };
    }
    dir = parent;
  }
}

async function readGitBranch(root: string): Promise<string | undefined> {
  try {
    const gitPath = path.join(root, ".git");
    const st = await fs.stat(gitPath);
    let gitDir = gitPath;
    if (st.isFile()) {
      // Worktree/submodule: ".git" is a file containing "gitdir: <path>".
      const content = await fs.readFile(gitPath, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
      const pointer = match?.[1];
      if (pointer === undefined) return undefined;
      gitDir = path.isAbsolute(pointer) ? pointer : path.resolve(root, pointer);
    }
    const head = await fs.readFile(path.join(gitDir, "HEAD"), "utf8");
    const refMatch = /^ref:\s*refs\/heads\/(.+?)\s*$/m.exec(head);
    const branch = refMatch?.[1];
    return branch !== undefined && branch.length > 0 ? branch : undefined;
  } catch {
    // Detached HEAD, unreadable HEAD, or any other surprise: branch is simply unknown.
    return undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// CLAUDE.md / AGENTS.md chain
// ─────────────────────────────────────────────────────────────────────────────

export interface ClaudeMdChainResult {
  /** File contents, in precedence order: user-level first, deepest-cwd last. */
  chain: string[];
  /** Matching absolute paths, same order as `chain`. */
  paths: string[];
  warnings: string[];
}

function dirChain(root: string, cwd: string): string[] {
  const rel = path.relative(root, cwd);
  if (rel === "" || rel.startsWith("..")) return [root];
  const parts = rel.split(path.sep).filter((p) => p.length > 0);
  const dirs = [root];
  let acc = root;
  for (const part of parts) {
    acc = path.join(acc, part);
    dirs.push(acc);
  }
  return dirs;
}

/**
 * Loads the CLAUDE.md/AGENTS.md chain: `~/.claude/CLAUDE.md` first (lowest
 * precedence), then CLAUDE.md and AGENTS.md (in that order) at every
 * directory level from the project root down to `cwd` inclusive.
 */
export async function loadClaudeMdChain(cwd: string, homeDir: string): Promise<ClaudeMdChainResult> {
  const warnings: string[] = [];
  const chain: string[] = [];
  const paths: string[] = [];

  async function tryRead(p: string): Promise<void> {
    if (!(await pathExists(p))) return;
    try {
      const content = await fs.readFile(p, "utf8");
      chain.push(content);
      paths.push(p);
    } catch (err) {
      warnings.push(`knowledge: failed to read ${p}: ${(err as Error).message}`);
    }
  }

  await tryRead(path.join(homeDir, ".claude", "CLAUDE.md"));

  const { root } = await findProjectRoot(cwd);
  for (const dir of dirChain(root, path.resolve(cwd))) {
    await tryRead(path.join(dir, "CLAUDE.md"));
    await tryRead(path.join(dir, "AGENTS.md"));
  }

  return { chain, paths, warnings };
}

// ─────────────────────────────────────────────────────────────────────────────
// Memory index
// ─────────────────────────────────────────────────────────────────────────────

export interface MemoryIndexResult {
  /** MEMORY.md content, verbatim, when present. */
  content?: string;
  path?: string;
  warnings: string[];
}

/** Reads MEMORY.md from `memoryDir` if present; absence is normal, not a warning. */
export async function loadMemoryIndex(memoryDir: string): Promise<MemoryIndexResult> {
  const warnings: string[] = [];
  const p = path.join(memoryDir, "MEMORY.md");
  if (!(await pathExists(p))) {
    return { warnings };
  }
  try {
    const content = await fs.readFile(p, "utf8");
    return { content, path: p, warnings };
  } catch (err) {
    warnings.push(`knowledge: failed to read ${p}: ${(err as Error).message}`);
    return { warnings };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Environment block
// ─────────────────────────────────────────────────────────────────────────────

export interface EnvInfo {
  cwd: string;
  platform: string;
  isGitRepo: boolean;
  gitBranch?: string;
  /** YYYY-MM-DD, derived from the injected `now` in UTC (never machine-timezone-dependent). */
  date: string;
}

function formatUtcDate(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Builds the environment block. `now` is injected (never read from the
 * system clock here) so a caller can assemble it once per session and reuse
 * it — see the module docstring on prompt-cache stability.
 */
export async function buildEnvInfo(cwd: string, now: Date): Promise<EnvInfo> {
  const absCwd = path.resolve(cwd);
  const { root, isGitRepo } = await findProjectRoot(absCwd);
  const gitBranch = isGitRepo ? await readGitBranch(root) : undefined;
  return {
    cwd: absCwd,
    platform: process.platform,
    isGitRepo,
    gitBranch,
    date: formatUtcDate(now),
  };
}
