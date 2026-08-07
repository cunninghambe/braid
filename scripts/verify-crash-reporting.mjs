#!/usr/bin/env node
/**
 * One-shot live verification of the uh-oh crash-reporting integration.
 *
 *   BRAID_UH_OH_DSN="https://<publicKey>@err.autogeny.ai" node scripts/verify-crash-reporting.mjs
 *
 * Sends a single synthetic exception carrying two things that MUST NOT survive
 * the trip: a credential-shaped string and an absolute path containing the
 * operator's username. Prints the scrubbed payload locally first, so you can
 * see exactly what left the machine before you go look at the dashboard.
 *
 * Deliberately synthetic: the error is tagged `verification: "true"` and its
 * message says so, so the resulting issue is obvious to close.
 *
 * Requires `npm run build` first (it drives the built dist, not the sources,
 * so it verifies the artefact that actually ships).
 */

import { homedir } from "node:os";

const dsn = process.env["BRAID_UH_OH_DSN"];
if (!dsn) {
  console.error("BRAID_UH_OH_DSN is not set — nothing to verify against.");
  console.error('Usage: BRAID_UH_OH_DSN="https://<publicKey>@<host>" node scripts/verify-crash-reporting.mjs');
  process.exit(2);
}

const { initErrorReporting, reportError, flushErrorReporting, scrubEvent } = await import(
  "../dist/telemetry/report.js"
);

const home = homedir();
const message =
  `braid crash-reporting verification (synthetic, safe to close) — ` +
  `pretended to read ${home}/.ssh/id_rsa with sk-not-a-real-key-000000`;

// Show what the scrubber does to this exact text, using the same function the
// client calls in beforeSend. If anything sensitive appears below, it would
// have appeared on the wire too.
const preview = scrubEvent(
  { exception: { type: "Error", value: message, stacktrace: [{ filename: `${home}/braid/x.ts` }] } },
  { home, extraSecrets: [dsn] },
);

console.log("scrubbed message :", preview.exception.value);
console.log("scrubbed filename:", preview.exception.stacktrace[0].filename);

const blob = JSON.stringify(preview);
const leaks = [];
if (blob.includes("sk-not-a-real-key-000000")) leaks.push("credential");
if (blob.includes(home)) leaks.push("home path");
const user = home.split(/[\\/]/).filter(Boolean).pop();
if (user && blob.includes(user)) leaks.push(`username (${user})`);

if (leaks.length > 0) {
  console.error(`\nFAIL: ${leaks.join(", ")} survived scrubbing. Not sending.`);
  process.exit(1);
}
console.log("\nlocal scrub check: clean (no credential, home path, or username)");

const started = await initErrorReporting({
  dsn,
  environment: "live-verify",
  release: "0.1.0",
  spoolDir: "",
});
if (!started) {
  console.error("FAIL: reporting did not start — check the DSN shape.");
  process.exit(1);
}

await reportError(new Error(message), { verification: "true", command: "verify-script" });
await flushErrorReporting(8000);

let host = dsn;
try {
  host = new URL(dsn).host;
} catch {
  /* keep the raw value */
}
console.log(`sent one synthetic event to ${host}`);
console.log("Now check the dashboard: the issue should appear, group under its own");
console.log("fingerprint, and show the scrubbed text above — not the raw values.");
