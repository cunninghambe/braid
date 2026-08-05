/** Glob tool — fast-glob backed, results sorted by mtime (newest first). */
import fg from "fast-glob";
import { stat } from "node:fs/promises";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";
import { confinePath } from "./read.js";

interface GlobInput {
  pattern: string;
  path?: string;
}

function parseInput(input: unknown): GlobInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const pattern = obj["pattern"];
  if (typeof pattern !== "string" || pattern.length === 0) {
    return { error: "pattern must be a non-empty string." };
  }

  const pathParam = obj["path"];
  if (pathParam !== undefined && typeof pathParam !== "string") {
    return { error: "path must be a string." };
  }

  const result: GlobInput = { pattern };
  if (pathParam !== undefined) result.path = pathParam;
  return result;
}

export const globTool: ToolHandler = {
  definition: {
    name: "Glob",
    description:
      "Fast file pattern matching (e.g. \"**/*.ts\"). Returns matching absolute file paths sorted by " +
      "modification time, newest first, one per line.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: 'Glob pattern, e.g. "src/**/*.ts".' },
        path: { type: "string", description: "Directory to search in. Defaults to the working directory." },
      },
      required: ["pattern"],
    },
    readOnly: true,
  },

  async run(input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = parseInput(input);
    if ("error" in parsed) {
      return { output: parsed.error, isError: true };
    }

    const searchRoot = parsed.path ?? ctx.cwd;
    const confined = confinePath(ctx.cwd, searchRoot);
    if (!confined.ok) {
      return { output: confined.error ?? "Invalid path.", isError: true };
    }

    let st;
    try {
      st = await stat(confined.path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { output: `Search path does not exist: ${confined.path}`, isError: true };
      }
      return { output: `Failed to stat ${confined.path}: ${(err as Error).message}`, isError: true };
    }
    if (!st.isDirectory()) {
      return { output: `Search path is not a directory: ${confined.path}`, isError: true };
    }

    let entries: fg.Entry[];
    try {
      entries = await fg(parsed.pattern, {
        cwd: confined.path,
        absolute: true,
        onlyFiles: true,
        dot: true,
        stats: true,
        suppressErrors: true,
      });
    } catch (err) {
      return { output: `Glob failed: ${(err as Error).message}`, isError: true };
    }

    if (entries.length === 0) {
      return { output: "No files found", isError: false, meta: { count: 0 } };
    }

    entries.sort((a, b) => {
      const am = a.stats?.mtimeMs ?? 0;
      const bm = b.stats?.mtimeMs ?? 0;
      return bm - am;
    });

    return {
      output: entries.map((e) => e.path).join("\n"),
      isError: false,
      meta: { count: entries.length },
    };
  },
};
