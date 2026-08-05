/**
 * Shared tool runtime — composes the built-in handlers and wraps them with
 * the permission gate every call must pass through (§6.4/§6.5 of SPEC.md).
 */
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";
import { readTool, confinePath } from "./read.js";
import { writeTool } from "./write.js";
import { editTool } from "./edit.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { shellTool } from "./shell.js";
import { skillTool } from "./skill.js";

export { readTool, confinePath } from "./read.js";
export { writeTool } from "./write.js";
export { editTool } from "./edit.js";
export { globTool } from "./glob.js";
export { grepTool } from "./grep.js";
export { shellTool } from "./shell.js";
export { skillTool, createSkillTool } from "./skill.js";

export const builtinTools: ToolHandler[] = [readTool, writeTool, editTool, globTool, grepTool, shellTool, skillTool];

export type ToolExecutor = (name: string, input: unknown) => Promise<ToolResult>;

/**
 * Builds the per-session call surface: every invocation is checked against
 * ctx.permissions before the handler runs.
 *
 * - "deny"  → short-circuits with an isError result naming the matched rule;
 *             the handler never runs.
 * - "ask"   → this is the non-interactive build, so there is no one to ask;
 *             treated as a deny with a message explaining that interactive
 *             approval would be required.
 * - "allow" → the handler runs normally.
 */
export function createToolExecutor(handlers: ToolHandler[], ctx: ToolContext): ToolExecutor {
  const byName = new Map<string, ToolHandler>(handlers.map((h) => [h.definition.name, h]));

  return async (name: string, input: unknown): Promise<ToolResult> => {
    const handler = byName.get(name);
    if (!handler) {
      return { output: `Unknown tool: ${name}`, isError: true };
    }

    const decision = ctx.permissions.check(name, input);
    if (decision.verdict === "deny") {
      return { output: `Permission denied: ${decision.rule ?? name}`, isError: true };
    }
    if (decision.verdict === "ask") {
      return {
        output:
          `Permission denied: ${decision.rule ?? name} requires interactive approval, ` +
          `which is unavailable in this non-interactive run.`,
        isError: true,
      };
    }

    return handler.run(input, ctx);
  };
}
