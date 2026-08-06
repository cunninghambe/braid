/**
 * Read tool — Claude Code parity: `cat -n` style line-numbered output.
 *
 * This file also owns `confinePath`, the shared path-confinement helper used
 * by every tool in this module that takes a path parameter (write.ts,
 * edit.ts, glob.ts, grep.ts import it from here). It lives here rather than
 * in index.ts to avoid a circular import between index.ts (which composes
 * the handlers) and the handler modules themselves.
 */
import { stat, readFile, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import * as path from "node:path";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Path confinement
// ─────────────────────────────────────────────────────────────────────────────

export interface ConfinedPath {
  ok: boolean;
  /** Canonicalized absolute path. Empty string when `ok` is false. */
  path: string;
  error?: string;
}

/**
 * Security policy for every path parameter a tool receives, since those
 * parameters are untrusted model output.
 *
 * - Relative paths are resolved against `root` (the session's cwd) and must
 *   not escape it via `..` traversal (e.g. "../../etc/passwd" is rejected).
 * - Absolute paths are accepted as-is (after canonicalization). Claude Code's
 *   own tools freely address any absolute path the OS user can reach — a
 *   config file in the home directory, a sibling project, etc. — so pinning
 *   absolute paths to `root` would break normal, legitimate usage. The
 *   session's permission layer (ToolContext.permissions) is the backstop for
 *   deciding *which* absolute paths a given session should actually be
 *   allowed to touch; this helper only defends against disguised traversal.
 *
 * Either branch runs the input through `path.resolve` so "." / ".."
 * segments can't be used to disguise an escape. Returns a result object
 * rather than throwing, per the "never throw on expected failures" contract
 * on ToolHandler.run.
 */
export function confinePath(root: string, p: string): ConfinedPath {
  if (typeof p !== "string" || p.length === 0) {
    return { ok: false, path: "", error: "Path must be a non-empty string." };
  }
  if (p.includes("\0")) {
    return { ok: false, path: "", error: "Path contains a null byte." };
  }

  const resolvedRoot = path.resolve(root);

  if (path.isAbsolute(p)) {
    return { ok: true, path: path.resolve(p) };
  }

  const resolved = path.resolve(resolvedRoot, p);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))) {
    return {
      ok: false,
      path: "",
      error: `Path "${p}" resolves outside the working directory root (${resolvedRoot}).`,
    };
  }
  return { ok: true, path: resolved };
}

/**
 * Best-effort resolution of symlinks: fs.realpath of the path itself, or — when
 * the leaf does not exist yet (a Write target) — of the nearest existing
 * ancestor, with the unresolved remainder re-appended. Never throws; returns
 * the input unchanged when nothing can be resolved.
 *
 * This is the basis of the second, deny-only permission check in
 * createToolExecutor (tools/index.ts). The evaluator matches the path
 * *spelling* — §6.5 — and `confinePath` above only `path.resolve`s, so a
 * symlink `link -> real` spells one path while naming another. A deny rule
 * written against `real` silently misses every call the model made through its
 * link, and a malicious repository can ship `docs/config -> ~/.ssh/config`
 * and ask to have it reviewed. Resolving here makes the real target visible to
 * the rules before the handler ever touches the file.
 *
 * A non-existent leaf is not a failure, it is a Write target: the deepest
 * ancestor that does exist is resolved and the missing remainder re-appended
 * unchanged, because the tool is about to create exactly that name and the
 * deny rule protecting its parent must still see the name being written.
 */
export async function resolveRealPath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    // The leaf (or the first component for a brand-new path) does not exist
    // yet — walk up to the nearest existing ancestor and re-append the rest.
    return (await realpathNearestExistingAncestor(p)) ?? p;
  }
}

/** Realpath of the deepest existing ancestor of `p`; the missing tail is re-appended verbatim. */
async function realpathNearestExistingAncestor(p: string): Promise<string | undefined> {
  try {
    return await realpath(p);
  } catch {
    const parent = path.dirname(p);
    if (parent === p) return undefined; // nothing left to resolve
    const resolvedParent = await realpathNearestExistingAncestor(parent);
    if (resolvedParent === undefined) return undefined;
    return path.join(resolvedParent, path.basename(p));
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────────────────────

const MAX_READ_BYTES = 10 * 1024 * 1024; // ~10MB
const DEFAULT_LIMIT = 2000;
const MAX_LINE_LENGTH = 2000;

interface ReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
}

function parseInput(input: unknown): ReadInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const file_path = obj["file_path"];
  if (typeof file_path !== "string" || file_path.length === 0) {
    return { error: "file_path must be a non-empty string." };
  }

  const offsetRaw = obj["offset"];
  if (
    offsetRaw !== undefined &&
    (typeof offsetRaw !== "number" || !Number.isFinite(offsetRaw) || offsetRaw < 1)
  ) {
    return { error: "offset must be a positive number (1-based line number)." };
  }

  const limitRaw = obj["limit"];
  if (
    limitRaw !== undefined &&
    (typeof limitRaw !== "number" || !Number.isFinite(limitRaw) || limitRaw < 1)
  ) {
    return { error: "limit must be a positive number." };
  }

  const result: ReadInput = { file_path };
  if (offsetRaw !== undefined) result.offset = offsetRaw;
  if (limitRaw !== undefined) result.limit = limitRaw;
  return result;
}

function formatLine(lineNumber: number, content: string): string {
  const truncated = content.length > MAX_LINE_LENGTH ? content.slice(0, MAX_LINE_LENGTH) : content;
  return `${String(lineNumber).padStart(6, " ")}\t${truncated}`;
}

export const readTool: ToolHandler = {
  definition: {
    name: "Read",
    description:
      "Reads a file from the local filesystem and returns its content with cat -n style line numbers " +
      "(line number, a tab, then the line). file_path must be absolute. For large files, use offset " +
      "(1-based starting line) and limit (default 2000 lines). Lines over 2000 characters are truncated.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "The absolute path to the file to read." },
        offset: {
          type: "number",
          description: "The 1-based line number to start reading from. Only needed for large files.",
        },
        limit: {
          type: "number",
          description: "The number of lines to read. Defaults to 2000.",
        },
      },
      required: ["file_path"],
    },
    readOnly: true,
  },

  async run(input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = parseInput(input);
    if ("error" in parsed) {
      return { output: parsed.error, isError: true };
    }

    const confined = confinePath(ctx.cwd, parsed.file_path);
    if (!confined.ok) {
      return { output: confined.error ?? "Invalid path.", isError: true };
    }
    const target = confined.path;

    let st: Stats;
    try {
      st = await stat(target);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { output: `File does not exist: ${target}`, isError: true };
      }
      return { output: `Failed to read ${target}: ${(err as Error).message}`, isError: true };
    }

    if (st.isDirectory()) {
      return { output: `Cannot read ${target}: it is a directory, not a file.`, isError: true };
    }
    if (!st.isFile()) {
      return { output: `Cannot read ${target}: not a regular file.`, isError: true };
    }
    if (st.size > MAX_READ_BYTES) {
      const mb = (st.size / (1024 * 1024)).toFixed(1);
      const limitMb = MAX_READ_BYTES / (1024 * 1024);
      return {
        output:
          `File is too large to read (${mb}MB; limit is ${limitMb}MB): ${target}. ` +
          `Use Grep to search within it, or read a subset with a Shell command instead.`,
        isError: true,
      };
    }

    let raw: string;
    try {
      raw = await readFile(target, "utf-8");
    } catch (err) {
      return { output: `Failed to read ${target}: ${(err as Error).message}`, isError: true };
    }

    if (raw.length === 0) {
      return {
        output: "<system-reminder>Warning: the file exists but has empty contents</system-reminder>",
        isError: false,
        meta: { file_path: target, lineCount: 0 },
      };
    }

    // Splitting on "\n" leaves a trailing empty element when the file ends
    // with a newline; drop it so a trailing newline doesn't produce a phantom
    // numbered blank line, matching `cat -n` behavior.
    const lines = raw.split("\n");
    if (raw.endsWith("\n")) {
      lines.pop();
    }

    const offset = parsed.offset ?? 1;
    const limit = parsed.limit ?? DEFAULT_LIMIT;
    const startIdx = offset - 1;

    if (startIdx >= lines.length) {
      return {
        output: `(offset ${offset} is past the end of the file; it has ${lines.length} line(s))`,
        isError: false,
        meta: { file_path: target, lineCount: lines.length },
      };
    }

    const endIdx = Math.min(lines.length, startIdx + limit);
    const out: string[] = [];
    for (let i = startIdx; i < endIdx; i++) {
      out.push(formatLine(i + 1, lines[i] ?? ""));
    }

    return {
      output: out.join("\n"),
      isError: false,
      meta: { file_path: target, lineCount: lines.length, linesReturned: out.length },
    };
  },
};
