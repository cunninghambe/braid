/**
 * `braid audit` — the security audit log (see `src/usage/audit.ts` for the
 * log itself; this file is only the command shell that queries and prints it).
 *
 * Thin on purpose: everything testable lives in `usage/audit.ts` — the
 * `formatAuditLine`/`formatAudit` pure functions and the tolerant reader — so
 * this file is just arg plumbing and stdout.
 */

import { homedir } from "node:os";
import { readAudit, formatAudit } from "../usage/audit.js";
import type { ParsedArgs } from "./args.js";

export async function runAudit(args: ParsedArgs, homeDir: string = homedir()): Promise<void> {
  const records = await readAudit(
    {
      today: args.scope === "today",
      verdict: args.auditVerdict,
      tool: args.auditTool,
      limit: args.auditLimit,
    },
    homeDir,
  );

  if (args.outputFormat === "json") {
    process.stdout.write(JSON.stringify(records, null, 2) + "\n");
    return;
  }
  process.stdout.write(formatAudit(records) + "\n");
}