#!/usr/bin/env node
/**
 * braid CLI entry point.
 *
 * Dispatch is intentionally split: `help`, `version`, and `doctor` depend only
 * on Node builtins so they work even when a subsystem is misconfigured or
 * mid-build. Everything else lazily imports the run pipeline, so a broken
 * subsystem surfaces as a clear error from one command rather than a failure
 * to start at all.
 */

import { parseArgs, helpText } from "./args.js";
import { runDoctor, formatDoctor } from "./doctor.js";

const VERSION = "0.1.0";

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), process.cwd());

  switch (args.command) {
    case "help":
      process.stdout.write(helpText());
      return 0;

    case "version":
      process.stdout.write(`braid ${VERSION}\n`);
      return 0;

    case "doctor": {
      const checks = await runDoctor(args.cwd);
      if (args.outputFormat === "json") {
        process.stdout.write(JSON.stringify({ version: VERSION, checks }, null, 2) + "\n");
      } else {
        process.stdout.write(formatDoctor(checks) + "\n");
      }
      return checks.some((c) => c.status === "fail") ? 1 : 0;
    }

    case "audit": {
      const { runAudit } = await import("./audit.js");
      await runAudit(args);
      return 0;
    }

    case "inspect": {
      const { runInspect } = await import("./inspect.js");
      return runInspect(args);
    }

    default: {
      // The run pipeline (config -> registry -> context -> tools -> engine) is
      // imported lazily so that `doctor` stays usable when it is broken.
      const { dispatch } = await import("./run.js");
      return dispatch(args, VERSION);
    }
  }
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`braid: ${message}\n`);
    if (process.env["BRAID_DEBUG"] && err instanceof Error && err.stack) {
      process.stderr.write(err.stack + "\n");
    }
    process.exitCode = 1;
  });
