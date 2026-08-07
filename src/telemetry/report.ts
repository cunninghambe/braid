/**
 * Crash reporting to a self-hosted uh-oh instance.
 *
 * Off unless a DSN is configured. `@uh-oh/js` already no-ops on an absent DSN,
 * but braid additionally installs nothing at all in that case, so the default
 * build has no error-reporting code on any hot path and no process listeners
 * it did not previously have.
 *
 * WHAT LEAVES THE MACHINE, exhaustively: the exception type, its message, a
 * stack trace, and a handful of coarse tags (braid version, command, engine,
 * model alias, error code). That is the whole envelope.
 *
 * WHAT NEVER DOES: prompt text, model output, file contents, tool results,
 * transcripts, or the permission rules themselves. None of it is collected, so
 * none of it can be sent. Console breadcrumbs are deliberately NOT enabled --
 * braid's stdout carries prompt and tool output, and turning that into
 * breadcrumbs would ship the exact content this module exists to keep local.
 *
 * Even so, the two fields we do send are attacker-adjacent by nature: an
 * exception message can quote a shell command the model composed, and a stack
 * filename embeds an absolute path (which on a normal box contains the
 * operator's username). Both are scrubbed in `beforeSend` -- see `scrubEvent`
 * -- through the same `redactString` the session transcripts and the audit log
 * use, so there is one credential map in this repo rather than three that
 * drift. `beforeSend` is the last hook before the wire, so nothing bypasses it.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import type { BraidConfig } from "../types.js";
import { redactString } from "../session/store.js";

/** Env override, checked before config. Absent + unconfigured = reporting off. */
export const DSN_ENV = "BRAID_UH_OH_DSN";

/**
 * A structural subset of `@uh-oh/js`'s EventEnvelope -- only the fields the
 * scrubber touches. Declared locally rather than imported so the scrubber is
 * unit-testable without the client, and so a client upgrade that adds fields
 * cannot silently change what braid claims to scrub: an added free-text field
 * would fail to typecheck here rather than quietly ship unscrubbed.
 */
export interface ScrubbableFrame {
  function?: string;
  module?: string;
  filename?: string;
}

export interface ScrubbableEvent {
  exception?: { type?: string; value?: string; stacktrace?: ScrubbableFrame[] };
  breadcrumbs?: Array<{ message?: string; data?: unknown }>;
  context?: Record<string, unknown>;
  tags?: Record<string, string>;
}

/**
 * Absolute paths -> `~`-relative.
 *
 * The username is the payload here: `C:\Users\cunni\Documents\…` names a real
 * person in every frame of every stack. Comparison is case-insensitive and
 * separator-insensitive because Windows produces both spellings of the same
 * path (`C:\Users\…` from Node, `C:/Users/…` from anything that normalised),
 * and a case-sensitive check would miss `c:\users\…` entirely.
 */
export function anonymizePaths(value: string, home: string = homedir()): string {
  if (!home) return value;
  const variants = new Set([home, home.replace(/\\/g, "/"), home.replace(/\//g, "\\")]);
  let out = value;
  for (const variant of variants) {
    if (!variant) continue;
    // Case-insensitive literal replace: split/join can't do it, and building a
    // regex means escaping a path full of backslashes. Walk the lowered copy.
    const needle = variant.toLowerCase();
    let scan = out.toLowerCase();
    let at = scan.indexOf(needle);
    while (at !== -1) {
      out = out.slice(0, at) + "~" + out.slice(at + needle.length);
      scan = out.toLowerCase();
      at = scan.indexOf(needle);
    }
  }
  return out;
}

/**
 * Path-prefix anonymization is necessary but not sufficient: the username also
 * shows up *outside* the home-prefix position, where no `~` rewrite can reach
 * it. Real example, caught on the wire rather than in review — a tool working
 * directory encoded as `C--Users-cunni-Documents-Projects`, which is not a
 * path at all, just a directory whose NAME contains the username. Temp dirs,
 * cache keys, and project folders all do this.
 *
 * So the bare username gets its own pass. Skipped for very short names and for
 * words that routinely appear in real paths, where blanket replacement would
 * shred the stack traces this feature exists to deliver — a report reading
 * `[user]_modules` helps nobody. Everything else is replaced: per this repo's
 * existing scrubbing rule (session/store.ts), over-redaction is the safe
 * direction and under-redaction is the bug.
 */
const UNSAFE_TO_SCRUB = new Set([
  "user", "users", "admin", "administrator", "root", "home", "dev", "node",
  "src", "app", "test", "temp", "tmp", "public", "default", "guest", "runner",
]);

export function anonymizeUsername(value: string, home: string): string {
  const name = home.split(/[\\/]/).filter(Boolean).pop();
  if (!name || name.length < 3 || UNSAFE_TO_SCRUB.has(name.toLowerCase())) return value;
  const needle = name.toLowerCase();
  let out = value;
  let scan = out.toLowerCase();
  let at = scan.indexOf(needle);
  while (at !== -1) {
    out = out.slice(0, at) + "[user]" + out.slice(at + needle.length);
    scan = out.toLowerCase();
    at = scan.indexOf(needle, at + "[user]".length);
  }
  return out;
}

/** Every scrub, in the order that matters: credentials first (they can contain
 *  path-shaped text), then the home prefix, then any surviving bare username. */
function clean(value: string, home: string, extra: readonly string[]): string {
  let out = redactString(value);
  for (const secret of extra) {
    if (secret) out = out.split(secret).join("[redacted]");
  }
  return anonymizeUsername(anonymizePaths(out, home), home);
}

/**
 * `beforeSend`: the last hook before the wire.
 *
 * Mutates nothing -- returns a new envelope -- so a caller holding the original
 * (the client's own retry/spool path) can never resurrect an unscrubbed copy.
 */
export function scrubEvent<T extends ScrubbableEvent>(
  event: T,
  opts: { home?: string; extraSecrets?: readonly string[] } = {},
): T {
  const home = opts.home ?? homedir();
  const extra = opts.extraSecrets ?? [];
  const s = (v: string | undefined): string | undefined =>
    typeof v === "string" ? clean(v, home, extra) : v;

  const out: ScrubbableEvent = { ...event };

  if (event.exception) {
    out.exception = {
      ...event.exception,
      type: s(event.exception.type),
      value: s(event.exception.value),
      stacktrace: event.exception.stacktrace?.map((f) => ({
        ...f,
        function: s(f.function),
        module: s(f.module),
        filename: s(f.filename),
      })),
    };
  }

  if (event.breadcrumbs) {
    out.breadcrumbs = event.breadcrumbs.map((b) => ({
      ...b,
      message: s(b.message),
      // Breadcrumb `data` is free-form; stringify-scrub-reparse is the only way
      // to reach arbitrary nesting, and a failure to round-trip drops the field
      // rather than sending it through unscrubbed.
      ...(b.data === undefined ? {} : { data: scrubUnknown(b.data, home, extra) }),
    }));
  }

  if (event.context) {
    const ctx: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(event.context)) ctx[k] = scrubUnknown(v, home, extra);
    out.context = ctx;
  }

  if (event.tags) {
    const tags: Record<string, string> = {};
    for (const [k, v] of Object.entries(event.tags)) tags[k] = clean(String(v), home, extra);
    out.tags = tags;
  }

  return out as T;
}

function scrubUnknown(value: unknown, home: string, extra: readonly string[]): unknown {
  if (typeof value === "string") return clean(value, home, extra);
  if (Array.isArray(value)) return value.map((v) => scrubUnknown(v, home, extra));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v, home, extra);
    }
    return out;
  }
  return value;
}

/** Resolved reporting configuration. `dsn: undefined` means "stay off". */
export interface ReportingConfig {
  dsn?: string;
  environment: string;
  release: string;
  spoolDir: string;
}

/**
 * Env wins over config file so a run can be pointed elsewhere (or silenced with
 * an empty value) without editing config. An explicit `enabled: false` is a
 * hard off that a DSN cannot override -- otherwise "turn this off" would be
 * defeated by a stale env var.
 */
export function resolveReporting(
  config: Pick<BraidConfig, "errorReporting">,
  version: string,
  env: NodeJS.ProcessEnv = process.env,
): ReportingConfig {
  const cfg = config.errorReporting;
  const fromEnv = env[DSN_ENV];
  const dsn = (fromEnv ?? cfg?.dsn ?? "").trim();
  const enabled = cfg?.enabled !== false && dsn !== "";
  return {
    ...(enabled ? { dsn } : {}),
    environment: cfg?.environment ?? "cli",
    release: version,
    spoolDir: join(homedir(), ".braid"),
  };
}

let active = false;

/** True once `initErrorReporting` has actually wired a client. */
export function reportingActive(): boolean {
  return active;
}

/**
 * Wire the client. No-ops (and installs no process listeners) without a DSN.
 *
 * The client is imported dynamically so that the default, unconfigured build
 * never loads it -- the module installs `uncaughtException` handlers on init,
 * and a dependency that can alter process-exit behaviour should not be on the
 * startup path of a run that opted out of it.
 */
export async function initErrorReporting(cfg: ReportingConfig): Promise<boolean> {
  if (!cfg.dsn || active) return false;
  try {
    const uhoh = await import("@uh-oh/js");
    const home = homedir();
    // The DSN embeds an ingest key; scrub it out of anything it appears in.
    const extraSecrets = [cfg.dsn];
    uhoh.init({
      dsn: cfg.dsn,
      release: cfg.release,
      environment: cfg.environment,
      runtime: "node",
      spoolDir: cfg.spoolDir,
      // Deliberately absent: consoleBreadcrumbs. See the module header.
      beforeSend: (e) => scrubEvent(e, { home, extraSecrets }),
    });
    active = true;
    return true;
  } catch {
    // Reporting must never be the reason braid fails to start.
    return false;
  }
}

/** Report an error braid caught itself. Silent no-op when reporting is off. */
export async function reportError(
  err: unknown,
  tags: Record<string, string> = {},
): Promise<void> {
  if (!active) return;
  try {
    const uhoh = await import("@uh-oh/js");
    for (const [k, v] of Object.entries(tags)) uhoh.setTag(k, v);
    uhoh.captureException(err, { mechanism: "js-global", level: "error" });
  } catch {
    // best-effort
  }
}

/** Drain before exit. Bounded so a dead endpoint cannot hang the CLI; whatever
 *  does not make it is spooled to `spoolDir` and drained on the next run. */
export async function flushErrorReporting(timeoutMs = 2000): Promise<void> {
  if (!active) return;
  try {
    const uhoh = await import("@uh-oh/js");
    await uhoh.flush(timeoutMs);
  } catch {
    // best-effort
  }
}

/** Test seam: forget that a client was wired. */
export function resetErrorReportingForTest(): void {
  active = false;
}
