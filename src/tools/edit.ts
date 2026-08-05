/** Edit tool — exact-string replace with a uniqueness check, `replace_all` opt-in. */
import { readFile, writeFile, stat } from "node:fs/promises";
import type { Stats } from "node:fs";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";
import { confinePath } from "./read.js";

interface EditInput {
  file_path: string;
  old_string: string;
  new_string: string;
  replace_all: boolean;
}

function parseInput(input: unknown): EditInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const file_path = obj["file_path"];
  if (typeof file_path !== "string" || file_path.length === 0) {
    return { error: "file_path must be a non-empty string." };
  }

  const old_string = obj["old_string"];
  if (typeof old_string !== "string" || old_string.length === 0) {
    return { error: "old_string must be a non-empty string." };
  }

  const new_string = obj["new_string"];
  if (typeof new_string !== "string") {
    return { error: "new_string must be a string." };
  }

  if (old_string === new_string) {
    return { error: "old_string and new_string must be different." };
  }

  const replaceAllRaw = obj["replace_all"];
  const replace_all = replaceAllRaw === undefined ? false : replaceAllRaw;
  if (typeof replace_all !== "boolean") {
    return { error: "replace_all must be a boolean." };
  }

  return { file_path, old_string, new_string, replace_all };
}

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = 0;
  for (;;) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

function replaceAllOccurrences(haystack: string, needle: string, replacement: string): string {
  return haystack.split(needle).join(replacement);
}

export const editTool: ToolHandler = {
  definition: {
    name: "Edit",
    description:
      "Performs an exact string replacement in a file. old_string must appear exactly once in the file " +
      "unless replace_all is set to true; the call fails (reporting the match count) when the match is " +
      "missing or not unique.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "The absolute path to the file to edit." },
        old_string: { type: "string", description: "The exact text to replace." },
        new_string: { type: "string", description: "The text to replace it with." },
        replace_all: {
          type: "boolean",
          description: "Replace every occurrence instead of requiring a unique match. Default false.",
        },
      },
      required: ["file_path", "old_string", "new_string"],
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
      return { output: `Cannot edit ${target}: it is a directory.`, isError: true };
    }

    let content: string;
    try {
      content = await readFile(target, "utf-8");
    } catch (err) {
      return { output: `Failed to read ${target}: ${(err as Error).message}`, isError: true };
    }

    const matches = countOccurrences(content, parsed.old_string);
    if (matches === 0) {
      return {
        output: `old_string not found in ${target}. No changes made.`,
        isError: true,
      };
    }
    if (matches > 1 && !parsed.replace_all) {
      return {
        output:
          `old_string is not unique in ${target}: found ${matches} matches. ` +
          `Provide more surrounding context to uniquely identify the occurrence to replace, ` +
          `or pass replace_all: true to replace all ${matches} occurrences.`,
        isError: true,
      };
    }

    const updated = parsed.replace_all
      ? replaceAllOccurrences(content, parsed.old_string, parsed.new_string)
      : content.replace(parsed.old_string, parsed.new_string);

    try {
      await writeFile(target, updated, "utf-8");
    } catch (err) {
      return { output: `Failed to write ${target}: ${(err as Error).message}`, isError: true };
    }

    const replacedCount = parsed.replace_all ? matches : 1;
    return {
      output: `The file ${target} has been edited. Replaced ${replacedCount} occurrence(s) of the given string.`,
      isError: false,
      meta: { file_path: target, replacedCount },
    };
  },
};
