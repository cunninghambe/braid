/** Write tool — creates parent directories as needed, overwrites existing files. */
import { mkdir, writeFile, stat } from "node:fs/promises";
import * as path from "node:path";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";
import { confinePath } from "./read.js";

interface WriteInput {
  file_path: string;
  content: string;
}

function parseInput(input: unknown): WriteInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const file_path = obj["file_path"];
  if (typeof file_path !== "string" || file_path.length === 0) {
    return { error: "file_path must be a non-empty string." };
  }

  const content = obj["content"];
  if (typeof content !== "string") {
    return { error: "content must be a string." };
  }

  return { file_path, content };
}

export const writeTool: ToolHandler = {
  definition: {
    name: "Write",
    description:
      "Writes content to a file, creating parent directories as needed. Overwrites the file if it " +
      "already exists.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "The absolute path to the file to write." },
        content: { type: "string", description: "The full content to write to the file." },
      },
      required: ["file_path", "content"],
    },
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

    try {
      const existing = await stat(target).catch(() => null);
      if (existing && existing.isDirectory()) {
        return { output: `Cannot write ${target}: it is a directory.`, isError: true };
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, parsed.content, "utf-8");
    } catch (err) {
      return { output: `Failed to write ${target}: ${(err as Error).message}`, isError: true };
    }

    const bytes = Buffer.byteLength(parsed.content, "utf-8");
    return {
      output: `File written successfully: ${target} (${bytes} bytes)`,
      isError: false,
      meta: { file_path: target, bytes },
    };
  },
};
