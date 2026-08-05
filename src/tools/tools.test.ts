import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionDecision, PermissionEvaluator, SessionRef, ToolContext } from "../types.js";
import {
  builtinTools,
  createToolExecutor,
  readTool,
  writeTool,
  editTool,
  globTool,
  grepTool,
  shellTool,
} from "./index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────────

function allowAll(): PermissionEvaluator {
  const evaluator: PermissionEvaluator = {
    check: () => ({ verdict: "allow" }),
    intersect: () => evaluator,
  };
  return evaluator;
}

function fixedVerdict(verdict: PermissionDecision["verdict"], rule: string): PermissionEvaluator {
  const evaluator: PermissionEvaluator = {
    check: () => ({ verdict, rule }),
    intersect: () => evaluator,
  };
  return evaluator;
}

const sessionRef: SessionRef = { sessionId: "test-session", projectHash: "test-project" };

function makeCtx(cwd: string, permissions: PermissionEvaluator = allowAll()): ToolContext {
  return { cwd, permissions, sessionRef };
}

/** fast-glob returns forward-slash paths even on Windows; normalize before comparing to path.join output. */
function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "braid-tools-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────────────────────

describe("Read", () => {
  it("returns cat -n style line-numbered output", async () => {
    const file = join(dir, "a.txt");
    await writeFile(file, "alpha\nbeta\ngamma", "utf-8");
    const ctx = makeCtx(dir);

    const result = await readTool.run({ file_path: file }, ctx);

    expect(result.isError).toBe(false);
    expect(result.output).toBe("     1\talpha\n     2\tbeta\n     3\tgamma");
  });

  it("supports offset and limit", async () => {
    const file = join(dir, "b.txt");
    const lines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
    await writeFile(file, lines.join("\n"), "utf-8");
    const ctx = makeCtx(dir);

    const result = await readTool.run({ file_path: file, offset: 3, limit: 2 }, ctx);

    expect(result.isError).toBe(false);
    expect(result.output).toBe("     3\tline3\n     4\tline4");
  });

  it("returns isError (not a throw) for a missing file", async () => {
    const ctx = makeCtx(dir);

    const result = await readTool.run({ file_path: join(dir, "missing.txt") }, ctx);

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/does not exist/i);
  });

  it("returns isError (not a throw) for a directory", async () => {
    const sub = join(dir, "subdir");
    await mkdir(sub);
    const ctx = makeCtx(dir);

    const result = await readTool.run({ file_path: sub }, ctx);

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/directory/i);
  });

  it("flags an empty file without treating it as an error", async () => {
    const file = join(dir, "empty.txt");
    await writeFile(file, "", "utf-8");
    const ctx = makeCtx(dir);

    const result = await readTool.run({ file_path: file }, ctx);

    expect(result.isError).toBe(false);
    expect(result.output).toContain("empty contents");
  });

  it("rejects a relative path that escapes the working directory root", async () => {
    const ctx = makeCtx(dir);

    const result = await readTool.run({ file_path: "../../outside.txt" }, ctx);

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/outside the working directory root/i);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Write
// ─────────────────────────────────────────────────────────────────────────────

describe("Write", () => {
  it("creates parent directories and writes content", async () => {
    const target = join(dir, "nested", "deeper", "out.txt");
    const ctx = makeCtx(dir);

    const result = await writeTool.run({ file_path: target, content: "hello" }, ctx);

    expect(result.isError).toBe(false);
    expect(await readFile(target, "utf-8")).toBe("hello");
  });

  it("overwrites an existing file", async () => {
    const target = join(dir, "over.txt");
    await writeFile(target, "old", "utf-8");
    const ctx = makeCtx(dir);

    const result = await writeTool.run({ file_path: target, content: "new" }, ctx);

    expect(result.isError).toBe(false);
    expect(await readFile(target, "utf-8")).toBe("new");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Edit
// ─────────────────────────────────────────────────────────────────────────────

describe("Edit", () => {
  it("fails when old_string is not found", async () => {
    const file = join(dir, "e1.txt");
    await writeFile(file, "hello world", "utf-8");
    const ctx = makeCtx(dir);

    const result = await editTool.run({ file_path: file, old_string: "nope", new_string: "x" }, ctx);

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/not found/i);
    expect(await readFile(file, "utf-8")).toBe("hello world");
  });

  it("fails and reports the match count when old_string is not unique", async () => {
    const file = join(dir, "e2.txt");
    await writeFile(file, "foo foo foo", "utf-8");
    const ctx = makeCtx(dir);

    const result = await editTool.run({ file_path: file, old_string: "foo", new_string: "bar" }, ctx);

    expect(result.isError).toBe(true);
    expect(result.output).toContain("3");
    expect(await readFile(file, "utf-8")).toBe("foo foo foo");
  });

  it("replaces a unique match", async () => {
    const file = join(dir, "e3.txt");
    await writeFile(file, "hello world", "utf-8");
    const ctx = makeCtx(dir);

    const result = await editTool.run({ file_path: file, old_string: "world", new_string: "there" }, ctx);

    expect(result.isError).toBe(false);
    expect(await readFile(file, "utf-8")).toBe("hello there");
  });

  it("replaces every occurrence when replace_all is true", async () => {
    const file = join(dir, "e4.txt");
    await writeFile(file, "foo foo foo", "utf-8");
    const ctx = makeCtx(dir);

    const result = await editTool.run(
      { file_path: file, old_string: "foo", new_string: "bar", replace_all: true },
      ctx,
    );

    expect(result.isError).toBe(false);
    expect(await readFile(file, "utf-8")).toBe("bar bar bar");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Glob
// ─────────────────────────────────────────────────────────────────────────────

describe("Glob", () => {
  it("sorts matches by modification time, newest first", async () => {
    const fileA = join(dir, "a.ts");
    const fileB = join(dir, "b.ts");
    const fileC = join(dir, "c.ts");
    await writeFile(fileA, "a", "utf-8");
    await writeFile(fileB, "b", "utf-8");
    await writeFile(fileC, "c", "utf-8");

    const base = new Date("2024-01-01T00:00:00Z").getTime();
    await utimes(fileA, base / 1000, (base + 1000) / 1000);
    await utimes(fileB, base / 1000, (base + 3000) / 1000);
    await utimes(fileC, base / 1000, (base + 2000) / 1000);

    const ctx = makeCtx(dir);
    const result = await globTool.run({ pattern: "*.ts" }, ctx);

    expect(result.isError).toBe(false);
    const returned = result.output.split("\n").map(normalizeSlashes);
    expect(returned).toEqual([fileB, fileC, fileA].map(normalizeSlashes));
  });

  it("returns a clear message when nothing matches", async () => {
    const ctx = makeCtx(dir);

    const result = await globTool.run({ pattern: "*.nonexistent" }, ctx);

    expect(result.isError).toBe(false);
    expect(result.output).toBe("No files found");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Grep
// ─────────────────────────────────────────────────────────────────────────────

describe("Grep", () => {
  async function setupFixture(): Promise<void> {
    await writeFile(join(dir, "one.txt"), "hello world\nfoo bar\nHELLO again\n", "utf-8");
    await writeFile(join(dir, "two.txt"), "nothing here\n", "utf-8");
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "sub", "three.txt"), "hello from sub\n", "utf-8");
  }

  it("files_with_matches (default mode) lists matching files only", async () => {
    await setupFixture();
    const ctx = makeCtx(dir);

    const result = await grepTool.run({ pattern: "hello" }, ctx);

    expect(result.isError).toBe(false);
    const files = result.output.split("\n").map(normalizeSlashes);
    expect(files).toContain(normalizeSlashes(join(dir, "one.txt")));
    expect(files).toContain(normalizeSlashes(join(dir, "sub", "three.txt")));
    expect(files).not.toContain(normalizeSlashes(join(dir, "two.txt")));
  });

  it("content mode returns matching lines, honoring -n", async () => {
    await setupFixture();
    const ctx = makeCtx(dir);

    const result = await grepTool.run(
      { pattern: "hello", path: join(dir, "one.txt"), output_mode: "content", "-n": true },
      ctx,
    );

    expect(result.isError).toBe(false);
    expect(result.output).toContain(":1:hello world");
  });

  it("count mode reports matching-line counts per file, honoring -i", async () => {
    await setupFixture();
    const ctx = makeCtx(dir);

    const result = await grepTool.run(
      { pattern: "hello", path: join(dir, "one.txt"), output_mode: "count", "-i": true },
      ctx,
    );

    expect(result.isError).toBe(false);
    // "hello world" and "HELLO again" both match case-insensitively.
    expect(result.output).toContain(":2");
  });

  it("returns a clear message when there are no matches", async () => {
    await setupFixture();
    const ctx = makeCtx(dir);

    const result = await grepTool.run({ pattern: "zzz_not_present_anywhere" }, ctx);

    expect(result.isError).toBe(false);
    expect(result.output).toBe("No matches found");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Shell
// ─────────────────────────────────────────────────────────────────────────────

describe("Shell", () => {
  it("captures stdout", async () => {
    const ctx = makeCtx(dir);

    const result = await shellTool.run({ command: "Write-Output hello-braid" }, ctx);

    expect(result.isError).toBe(false);
    expect(result.output).toContain("hello-braid");
  }, 15000);

  it("reports a non-zero exit code in the output", async () => {
    const ctx = makeCtx(dir);

    const result = await shellTool.run({ command: 'node -e "process.exit(4)"' }, ctx);

    expect(result.output).toContain("[exit code: 4]");
  }, 15000);

  it("kills the process tree and reports a timeout", async () => {
    const ctx = makeCtx(dir);
    const sleepCmd = process.platform === "win32" ? "Start-Sleep -Seconds 5" : "sleep 5";

    const start = Date.now();
    const result = await shellTool.run({ command: sleepCmd, timeout: 300 }, ctx);
    const elapsed = Date.now() - start;

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/timed out/i);
    expect(elapsed).toBeLessThan(5000);
  }, 15000);

  it("persists the working directory across calls via ctx.cwd", async () => {
    const sub = join(dir, "child");
    await mkdir(sub);
    const ctx = makeCtx(dir);
    const cdCmd = process.platform === "win32" ? `Set-Location "${sub}"` : `cd "${sub}"`;

    const result = await shellTool.run({ command: cdCmd }, ctx);

    expect(result.isError).toBe(false);
    expect(normalizeSlashes(ctx.cwd)).toBe(normalizeSlashes(sub));
  }, 15000);
});

// ─────────────────────────────────────────────────────────────────────────────
// createToolExecutor / permissions
// ─────────────────────────────────────────────────────────────────────────────

describe("createToolExecutor", () => {
  it("short-circuits on a deny verdict without running the handler", async () => {
    const ctx = makeCtx(dir, fixedVerdict("deny", "Write(*)"));
    const exec = createToolExecutor(builtinTools, ctx);
    const target = join(dir, "should-not-exist.txt");

    const result = await exec("Write", { file_path: target, content: "nope" });

    expect(result.isError).toBe(true);
    expect(result.output).toContain("Permission denied");
    expect(result.output).toContain("Write(*)");
    await expect(readFile(target, "utf-8")).rejects.toThrow();
  });

  it("treats an ask verdict as a deny with an interactive-approval message", async () => {
    const ctx = makeCtx(dir, fixedVerdict("ask", "Bash(*)"));
    const exec = createToolExecutor(builtinTools, ctx);

    const result = await exec("Bash", { command: "Write-Output hi" });

    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/interactive approval/i);
  });

  it("runs the handler when the verdict is allow", async () => {
    const ctx = makeCtx(dir, allowAll());
    const exec = createToolExecutor(builtinTools, ctx);
    const target = join(dir, "ok.txt");

    const result = await exec("Write", { file_path: target, content: "yes" });

    expect(result.isError).toBe(false);
    expect(await readFile(target, "utf-8")).toBe("yes");
  });

  it("returns isError for an unknown tool name", async () => {
    const ctx = makeCtx(dir, allowAll());
    const exec = createToolExecutor(builtinTools, ctx);

    const result = await exec("NotATool", {});

    expect(result.isError).toBe(true);
    expect(result.output).toContain("Unknown tool");
  });
});
