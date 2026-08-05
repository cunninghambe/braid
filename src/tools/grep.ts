/**
 * Grep tool — ripgrep-backed. Uses the platform binary bundled by
 * @vscode/ripgrep (rgPath) since ripgrep is not on this machine's PATH.
 * The binary is spawned directly (argv array, no shell string) to avoid
 * quoting/injection issues with untrusted pattern/glob input.
 */
import { spawn } from "node:child_process";
import { rgPath } from "@vscode/ripgrep";
import { stat } from "node:fs/promises";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";
import { confinePath } from "./read.js";

type OutputMode = "content" | "files_with_matches" | "count";

interface GrepInput {
  pattern: string;
  path?: string;
  glob?: string;
  output_mode: OutputMode;
  caseInsensitive: boolean;
  showLineNumbers: boolean;
  context?: number;
  head_limit?: number;
}

function parseInput(input: unknown): GrepInput | { error: string } {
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

  const globParam = obj["glob"];
  if (globParam !== undefined && typeof globParam !== "string") {
    return { error: "glob must be a string." };
  }

  const outputModeRaw = obj["output_mode"];
  let output_mode: OutputMode = "files_with_matches";
  if (outputModeRaw !== undefined) {
    if (
      outputModeRaw !== "content" &&
      outputModeRaw !== "files_with_matches" &&
      outputModeRaw !== "count"
    ) {
      return { error: 'output_mode must be one of "content", "files_with_matches", "count".' };
    }
    output_mode = outputModeRaw;
  }

  const iRaw = obj["-i"];
  if (iRaw !== undefined && typeof iRaw !== "boolean") {
    return { error: "-i must be a boolean." };
  }

  const nRaw = obj["-n"];
  if (nRaw !== undefined && typeof nRaw !== "boolean") {
    return { error: "-n must be a boolean." };
  }

  const cRaw = obj["-C"];
  if (cRaw !== undefined && (typeof cRaw !== "number" || !Number.isFinite(cRaw) || cRaw < 0)) {
    return { error: "-C must be a non-negative number." };
  }

  const headLimitRaw = obj["head_limit"];
  if (
    headLimitRaw !== undefined &&
    (typeof headLimitRaw !== "number" || !Number.isFinite(headLimitRaw) || headLimitRaw < 1)
  ) {
    return { error: "head_limit must be a positive number." };
  }

  const result: GrepInput = {
    pattern,
    output_mode,
    caseInsensitive: iRaw === true,
    showLineNumbers: nRaw === true,
  };
  if (pathParam !== undefined) result.path = pathParam;
  if (globParam !== undefined) result.glob = globParam;
  if (cRaw !== undefined) result.context = cRaw;
  if (headLimitRaw !== undefined) result.head_limit = headLimitRaw;
  return result;
}

interface RgResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

function runRipgrep(args: string[], cwd: string): Promise<RgResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(rgPath, args, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.on("error", (err) => reject(err));
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

export const grepTool: ToolHandler = {
  definition: {
    name: "Grep",
    description:
      "Searches file contents using ripgrep. output_mode is one of files_with_matches (default), " +
      "content, or count. Supports case-insensitive search (-i), line numbers (-n, content mode), " +
      "context lines (-C, content mode), a glob filter, and head_limit to cap output lines.",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression pattern to search for." },
        path: {
          type: "string",
          description: "File or directory to search in. Defaults to the working directory.",
        },
        glob: { type: "string", description: 'Glob to filter files, e.g. "*.ts".' },
        output_mode: {
          type: "string",
          enum: ["content", "files_with_matches", "count"],
          description: 'Output mode. Defaults to "files_with_matches".',
        },
        "-i": { type: "boolean", description: "Case-insensitive search." },
        "-n": { type: "boolean", description: "Show line numbers (content mode only)." },
        "-C": {
          type: "number",
          description: "Lines of context before and after each match (content mode only).",
        },
        head_limit: { type: "number", description: "Limit output to the first N lines." },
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

    const searchTarget = parsed.path ?? ctx.cwd;
    const confined = confinePath(ctx.cwd, searchTarget);
    if (!confined.ok) {
      return { output: confined.error ?? "Invalid path.", isError: true };
    }

    try {
      await stat(confined.path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { output: `Search path does not exist: ${confined.path}`, isError: true };
      }
      return { output: `Failed to stat ${confined.path}: ${(err as Error).message}`, isError: true };
    }

    const args: string[] = ["--no-config", "--color", "never"];
    if (parsed.output_mode === "files_with_matches") {
      args.push("-l");
    } else if (parsed.output_mode === "count") {
      args.push("--count", "--with-filename");
    } else {
      args.push("--with-filename");
      if (parsed.showLineNumbers) args.push("-n");
      if (parsed.context !== undefined) args.push("-C", String(parsed.context));
    }
    if (parsed.caseInsensitive) args.push("-i");
    if (parsed.glob) args.push("--glob", parsed.glob);
    args.push("-e", parsed.pattern);
    args.push(confined.path);

    let result: RgResult;
    try {
      result = await runRipgrep(args, ctx.cwd);
    } catch (err) {
      return { output: `Failed to run ripgrep: ${(err as Error).message}`, isError: true };
    }

    if (result.code === 2) {
      return {
        output: `Grep error: ${result.stderr.trim() || "ripgrep exited with an error."}`,
        isError: true,
      };
    }

    if (result.code === 1 || result.stdout.trim().length === 0) {
      return { output: "No matches found", isError: false, meta: { matches: 0 } };
    }

    let lines = result.stdout.replace(/\r\n/g, "\n").replace(/\n+$/, "").split("\n");
    const totalLines = lines.length;
    if (parsed.head_limit !== undefined && lines.length > parsed.head_limit) {
      lines = lines.slice(0, parsed.head_limit);
    }

    return {
      output: lines.join("\n"),
      isError: false,
      meta: { totalLines, returnedLines: lines.length },
    };
  },
};
