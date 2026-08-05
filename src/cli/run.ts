/**
 * Run pipeline dispatch.
 *
 * Integration seam. Subsystems land independently (engines, tools, config,
 * models, context, permissions, usage, session, mcp), so this module resolves
 * them dynamically and reports precisely which are present rather than failing
 * with an opaque module-not-found. As each lands, its branch below is wired to
 * the real implementation.
 */

import type { ParsedArgs } from "./args.js";

/** Subsystems this pipeline needs, in dependency order. */
const SUBSYSTEMS: ReadonlyArray<{ id: string; specifier: string; purpose: string }> = [
  { id: "config", specifier: "../config/load.js", purpose: "load + merge braid config" },
  { id: "models", specifier: "../models/registry.js", purpose: "resolve model aliases to live slugs" },
  { id: "permissions", specifier: "../permissions/evaluator.js", purpose: "gate every tool call" },
  { id: "tools", specifier: "../tools/index.js", purpose: "Read/Write/Edit/Glob/Grep/Shell" },
  { id: "context", specifier: "../context/assemble.js", purpose: "assemble the system context" },
  { id: "mcp", specifier: "../mcp/index.js", purpose: "MCP server tools" },
  { id: "usage", specifier: "../usage/ledger.js", purpose: "token/cost ledger" },
  { id: "session", specifier: "../session/store.js", purpose: "transcripts + resume" },
  { id: "engines", specifier: "../engines/index.js", purpose: "OpenRouter / Anthropic engines" },
];

export interface SubsystemStatus {
  id: string;
  purpose: string;
  present: boolean;
  exports?: string[];
  error?: string;
}

/**
 * Probe which subsystems are importable. Uses a variable specifier so an
 * absent module is a runtime miss rather than a compile error — this file must
 * stay compilable while the rest of the tree is still being built.
 */
export async function probeSubsystems(): Promise<SubsystemStatus[]> {
  const results: SubsystemStatus[] = [];
  for (const s of SUBSYSTEMS) {
    const specifier = s.specifier;
    try {
      const mod: unknown = await import(specifier);
      results.push({
        id: s.id,
        purpose: s.purpose,
        present: true,
        exports: Object.keys(mod as Record<string, unknown>).sort(),
      });
    } catch (e) {
      results.push({
        id: s.id,
        purpose: s.purpose,
        present: false,
        error: (e as Error).message.split("\n")[0] ?? "import failed",
      });
    }
  }
  return results;
}

function formatStatus(statuses: SubsystemStatus[]): string {
  const width = Math.max(...statuses.map((s) => s.id.length));
  const lines = statuses.map((s) => {
    const mark = s.present ? "ready  " : "pending";
    const detail = s.present ? `exports: ${(s.exports ?? []).join(", ") || "(none)"}` : s.purpose;
    return `  ${mark}  ${s.id.padEnd(width)}  ${detail}`;
  });
  const ready = statuses.filter((s) => s.present).length;
  return [
    `braid build status — ${ready}/${statuses.length} subsystems ready`,
    "",
    ...lines,
    "",
    ready === statuses.length
      ? "All subsystems present. Run pipeline can be wired."
      : "Run pipeline not yet wired; pending subsystems are still being implemented.",
  ].join("\n");
}

export async function dispatch(args: ParsedArgs, version: string): Promise<number> {
  const statuses = await probeSubsystems();
  const allReady = statuses.every((s) => s.present);

  if (!allReady) {
    // Report honestly rather than failing with a module-resolution stack trace.
    if (args.outputFormat === "json") {
      process.stdout.write(JSON.stringify({ version, ready: false, subsystems: statuses }, null, 2) + "\n");
    } else {
      process.stderr.write(formatStatus(statuses) + "\n");
    }
    return 1;
  }

  // TODO(integration): wire config -> registry -> permissions -> context ->
  // tools + mcp -> engine -> session, then execute `args.command`.
  process.stdout.write(formatStatus(statuses) + "\n");
  return 0;
}
