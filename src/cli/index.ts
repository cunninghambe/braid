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

/**
 * Wire crash reporting, if and only if a DSN is configured.
 *
 * Loading config can itself throw (that is one of the failures worth
 * reporting), so this is wrapped: a broken config must still produce braid's
 * normal error, never a crash inside the crash reporter. Errors thrown before
 * this resolves are reported by the `.catch` below only if it won the race —
 * which is the honest trade for not paying config-load latency on `--help`.
 */
async function initReporting(cwd: string): Promise<void> {
  try {
    const [{ loadConfig }, telemetry] = await Promise.all([
      import("../config/load.js"),
      import("../telemetry/report.js"),
    ]);
    const { config } = await loadConfig(cwd);
    await telemetry.initErrorReporting(telemetry.resolveReporting(config, VERSION));
  } catch {
    // Reporting is never the reason braid fails to start.
  }
}

async function cli(): Promise<number> {
  const command = process.argv[2];
  // `help` and `version` are pure and must stay instant; they also cannot fail
  // in a way worth reporting, so they skip config load entirely.
  if (command !== "--help" && command !== "-h" && command !== "--version" && command !== "-v") {
    await initReporting(process.cwd());
  }
  return main();
}

cli()
  .then(async (code) => {
    process.exitCode = code;
    const { flushErrorReporting } = await import("../telemetry/report.js");
    await flushErrorReporting();
  })
  .catch(async (err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`braid: ${message}\n`);
    if (process.env["BRAID_DEBUG"] && err instanceof Error && err.stack) {
      process.stderr.write(err.stack + "\n");
    }
    process.exitCode = 1;
    try {
      const { reportError, flushErrorReporting } = await import("../telemetry/report.js");
      await reportError(err, { command: process.argv[2] ?? "run", braid: VERSION });
      await flushErrorReporting();
    } catch {
      // The reporter must not replace braid's own error with one of its own.
    }
  });
