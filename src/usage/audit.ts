/**
 * Security audit log (SPEC.md §6.10).
 *
 * The complement of the usage ledger (`ledger.ts` costs, this logs
 * permission decisions): every tool call the shared runtime gates appends one
 * `AuditRecord` to an append-only JSONL file at `~/.braid/audit/log.jsonl` —
 * deny short-circuits, ask flows, and allows alike. The ledger records what a
 * session spent; the audit records what a session was allowed to do, so a
 * standing `allow: Write(**)` rule leaves a trail a human can actually check
 * instead of an audit hole exactly where the damage happens.
 *
 * Everything here mirrors ledger.ts deliberately: append-only file, best-effort
 * writes (a broken audit log must never take down an in-flight session), and a
 * tolerant read path that skips corrupt lines. Subjects are passed through the
 * shared `redactString` (session/store.ts) before they touch disk and capped in
 * length — the log must not itself become a credential store.
 *
 * Recorded "most relevant last": the file is append-only, reads preserve that
 * order, and `limit` takes from the tail.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { redactString } from "../session/store.js";

export type AuditVerdict = "allow" | "ask" | "deny";
export type AuditSource = "primary" | "resolved-path" | "protected-config";
export type AuditApproval = "granted" | "declined" | "remembered" | "unavailable";

export interface AuditRecord {
  ts: string;
  session: string;
  tool: string;
  /** The concrete subject decided on — same string shown to a human approver. */
  subject: string;
  verdict: AuditVerdict;
  /** The matched rule, when one matched. "braid:protected-config" for the
   *  Part E gate override. */
  rule?: string;
  source: AuditSource;
  /** Present only when the decision went through an approval flow. */
  approval?: AuditApproval;
}

// ─────────────────────────────────────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────────────────────────────────────

/** `~/.braid/audit/log.jsonl` */
export function auditPath(homeDir: string = homedir()): string {
  return join(homeDir, ".braid", "audit", "log.jsonl");
}

// ─────────────────────────────────────────────────────────────────────────────
// Append
// ─────────────────────────────────────────────────────────────────────────────

/** Directories we've already `mkdir -p`'d this process, so a hot append path
 *  costs exactly one `appendFile` call as required. */
const ensuredDirs = new Set<string>();

/** Subjects over this long are truncated before write, after redaction.
 *  A 5KB `Bash` command line is worth recording; 500 chars of it is enough. */
const MAX_SUBJECT = 500;

/**
 * Append one audit record. Redacts and caps the subject, then appends a single
 * newline-terminated JSON line. Never throws into the caller — audit failures
 * must never affect the tool call they describe.
 */
export async function appendAudit(record: AuditRecord, homeDir: string = homedir()): Promise<void> {
  const file = auditPath(homeDir);
  try {
    const dir = dirname(file);
    if (!ensuredDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    const redacted: AuditRecord = { ...record, subject: redactString(record.subject).slice(0, MAX_SUBJECT) };
    await appendFile(file, `${JSON.stringify(redacted)}\n`, "utf8");
  } catch (err) {
    console.warn(`[braid] audit log: failed to append record: ${errorMessage(err)}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────────────────────

export interface ReadAuditOptions {
  /** Keep only records from today (local date). */
  today?: boolean;
  /** Keep only records with this verdict ("allow" | "ask" | "deny"). */
  verdict?: string;
  /** Keep only records for this tool name (e.g. "Bash"). */
  tool?: string;
  /** Return at most this many — the most recent, since the log is ordered. */
  limit?: number;
}

const VERDICTS: ReadonlySet<string> = new Set(["allow", "ask", "deny"]);
const SOURCES: ReadonlySet<string> = new Set(["primary", "resolved-path", "protected-config"]);

/** A line that parsed but isn't shaped like an audit record (e.g. a future
 *  schema) is treated the same as a corrupt line: skipped, never fatal. */
function isAuditRecord(value: unknown): value is AuditRecord {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.ts === "string" &&
    typeof r.session === "string" &&
    typeof r.tool === "string" &&
    typeof r.subject === "string" &&
    typeof r.verdict === "string" &&
    VERDICTS.has(r.verdict) &&
    typeof r.source === "string" &&
    SOURCES.has(r.source)
  );
}

export async function readAudit(
  options: ReadAuditOptions = {},
  homeDir: string = homedir(),
): Promise<AuditRecord[]> {
  const file = auditPath(homeDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return [];
    console.warn(`[braid] audit log: could not read ${file}: ${errorMessage(err)}`);
    return [];
  }

  const today = options.today ? new Date().toISOString().slice(0, 10) : undefined;
  const records: AuditRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      console.warn(`[braid] audit log: skipping malformed line in ${file}`);
      continue;
    }
    if (!isAuditRecord(value)) continue;
    if (today !== undefined && value.ts.slice(0, 10) !== today) continue;
    if (options.verdict !== undefined && value.verdict !== options.verdict) continue;
    if (options.tool !== undefined && value.tool !== options.tool) continue;
    records.push(value);
  }

  if (options.limit !== undefined && options.limit > 0 && records.length > options.limit) {
    return records.slice(records.length - options.limit);
  }
  return records;
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatting — one human-readable line per record
// ─────────────────────────────────────────────────────────────────────────────

function clockTime(ts: string): string {
  const t = new Date(ts);
  if (Number.isNaN(t.getTime())) return "??:??:??";
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}`;
}

/** One record, human-readable: `12:03:11 deny  Bash  rm -rf /  (rule: ...,
 *  source: primary)`. Pure — easy to test and to reuse from any front end. */
export function formatAuditLine(record: AuditRecord): string {
  const meta = [
    record.rule ? `rule: ${record.rule}` : undefined,
    `source: ${record.source}`,
    record.approval ? `approval: ${record.approval}` : undefined,
  ]
    .filter((x): x is string => x !== undefined)
    .join(", ");
  return `${clockTime(record.ts)} ${record.verdict}  ${record.tool}  ${record.subject}  (${meta})`;
}

export function formatAudit(records: AuditRecord[]): string {
  return records.map(formatAuditLine).join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}