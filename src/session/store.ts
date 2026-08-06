/**
 * Session store: transcripts, listing, and resume (SPEC.md §6.8, redaction
 * per §8).
 *
 * Every session (coordinator or child) writes an append-only JSONL transcript
 * to `~/.braid/sessions/<projectHash>/<sessionId>.jsonl`: one record per
 * line, either the session header, a turn boundary, or a wrapped `AgentEvent`.
 * Children link to parents via `parentSessionId`/`spawnedBy` in the header so
 * a delegation tree is reconstructable from transcripts alone.
 *
 * `projectHash` uses the exact same algorithm as `engines/openrouter.ts`'s
 * internal `hashProject` (sha256 of the raw cwd string, first 12 hex chars,
 * no path normalization) so a session's `SessionRef.projectHash` always
 * matches the directory this module writes it to.
 *
 * Every record is redacted before it touches disk — see `redactValue`.
 */

import { createHash } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { AgentEvent, ContentBlock, StopReason, UserInput } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────────────────────────────────────

/** Short stable hash of an (unnormalized) absolute project path. Matches
 *  `engines/openrouter.ts`'s `hashProject` bit-for-bit. */
export function computeProjectHash(projectPath: string): string {
  return createHash("sha256").update(projectPath).digest("hex").slice(0, 12);
}

/** `~/.braid/sessions` */
export function sessionsRoot(homeDir: string = homedir()): string {
  return join(homeDir, ".braid", "sessions");
}

/** `~/.braid/sessions/<projectHash>/<sessionId>.jsonl` */
export function transcriptPath(projectHash: string, sessionId: string, homeDir: string = homedir()): string {
  return join(sessionsRoot(homeDir), projectHash, `${sessionId}.jsonl`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Record shapes
// ─────────────────────────────────────────────────────────────────────────────

export interface SessionHeaderRecord {
  kind: "header";
  sessionId: string;
  projectHash: string;
  model: string;
  cwd: string;
  parentSessionId?: string;
  /** Tool-call id in the parent that spawned this session (SessionRef.spawnedBy). */
  spawnedBy?: string;
  label?: string;
  startedAt: string;
}

export interface TurnStartRecord {
  kind: "turn_start";
  ts: string;
  input: UserInput;
}

export interface TurnEndRecord {
  kind: "turn_end";
  ts: string;
  stopReason: StopReason;
}

export interface EventRecord {
  kind: "event";
  ts: string;
  event: AgentEvent;
}

export type TranscriptRecord = SessionHeaderRecord | TurnStartRecord | TurnEndRecord | EventRecord;

// ─────────────────────────────────────────────────────────────────────────────
// Redaction (SPEC §8) — applied to every record before it is written
// ─────────────────────────────────────────────────────────────────────────────

const REDACTED = "[redacted]";

/** Key names that make a value secret regardless of its shape (env-var style:
 *  apiKey, AUTH_TOKEN, clientSecret, DB_PASSWORD, ...). */
const SENSITIVE_KEY = /key|token|secret|password/i;

/** Env-var NAMEs that mark their VALUE as secret regardless of its shape
 *  (`OPENROUTER_API_KEY`, `DB_PASSWORD`, `AWS_SECRET_ACCESS_KEY`, ...). */
const AMBIENT_SECRET_NAME = /key|token|secret|password|credential/i;

interface AmbientSecrets {
  values: string[];
  /** Length of the shortest collected secret, to short-circuit the scrub. */
  shortest: number;
}

let ambientSecrets: AmbientSecrets | null = null;
let ambientFingerprint: string | null = null;

/**
 * Why-env-values: the realistic transcript leak is the operator's own key
 * pasted verbatim into a Bash command or tool result — a shape no regex like
 * the ones below can recognize, but `process.env` can. Env values are process
 * input (the operator's shell), not attacker-controlled transcript text, so a
 * false positive can only over-redact a transcript string into `[redacted]` —
 * never under-redact. Over-redaction is the safe direction.
 *
 * Computed once per process: instead of re-scanning on every call we cache,
 * and only re-derive when the relevant env entries actually changed (the
 * calling process editing its own env — what `vi.stubEnv` does in tests; it
 * never happens in normal operation). Longest values are sorted first so a
 * longer secret scrubs before its own substrings could be matched.
 */
function secretEnvValues(): AmbientSecrets {
  const relevant = Object.entries(process.env)
    .filter(([name]) => AMBIENT_SECRET_NAME.test(name))
    .map(([name, value]) => `${name}=${value ?? ""}`)
    .sort();
  const fingerprint = relevant.join("\u0000");
  if (ambientSecrets !== null && ambientFingerprint === fingerprint) return ambientSecrets;
  ambientFingerprint = fingerprint;
  const values = relevant
    .map((pair) => pair.slice(pair.indexOf("=") + 1))
    .filter(isPlausibleSecret)
    .sort((a, b) => b.length - a.length);
  ambientSecrets = {
    values,
    shortest: values.reduce((min, v) => (v.length < min ? v.length : min), Number.MAX_SAFE_INTEGER),
  };
  return ambientSecrets;
}

/** An env value long enough to be a key, and not obviously a path/flag. */
function isPlausibleSecret(value: string): boolean {
  if (value.length < 8) return false;
  if (/^(true|false|yes|no|on|off|null|undefined|-?\d+(\.\d+)?)$/i.test(value)) return false; // booleans/numbers
  if (value.includes("/") && /^[A-Za-z0-9_./~-]+$/.test(value)) return false; // slash-y path chars only
  return true;
}

/** Substrings that look like a credential no matter which field they're in —
 *  covers a secret pasted inline into a longer string, e.g. a Bash command.
 *
 *  Exported so the security audit log (usage/audit.ts) can redact its subjects
 *  with the exact same rules transcripts use — one credential pattern map, not
 *  two that drift apart. */
export function redactString(value: string): string {
  let out = value;
  out = out.replace(/sk-[A-Za-z0-9_-]{10,}/g, REDACTED); // OpenAI/Anthropic-style secret keys
  out = out.replace(/ghp_[A-Za-z0-9]{20,}/g, REDACTED); // GitHub personal access tokens
  out = out.replace(/xox[baprs]-[A-Za-z0-9-]{10,}/g, REDACTED); // Slack tokens
  out = out.replace(/AKIA[0-9A-Z]{12,}/g, REDACTED); // AWS access key IDs
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{20,}/g, `Bearer ${REDACTED}`); // long bearer tokens
  const ambient = secretEnvValues();
  // Skip the split/join pass entirely when no input this short could hold any
  // collected secret; the fingerprint check itself is a couple of string ops.
  if (ambient.values.length > 0 && value.length >= ambient.shortest) {
    for (const secret of ambient.values) out = out.split(secret).join(REDACTED); // plain, literal replacement
  }
  return out;
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactValue(v);
    }
    return out;
  }
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Append
// ─────────────────────────────────────────────────────────────────────────────

const ensuredDirs = new Set<string>();

async function appendRecord(
  projectHash: string,
  sessionId: string,
  record: TranscriptRecord,
  homeDir: string = homedir(),
): Promise<void> {
  const file = transcriptPath(projectHash, sessionId, homeDir);
  try {
    const dir = dirname(file);
    if (!ensuredDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    const redacted = redactValue(record);
    await appendFile(file, `${JSON.stringify(redacted)}\n`, "utf8");
  } catch (err) {
    console.warn(`[braid] session transcript: failed to append record: ${errorMessage(err)}`);
  }
}

export interface WriteSessionHeaderOpts {
  sessionId: string;
  projectHash: string;
  model: string;
  cwd: string;
  parentSessionId?: string;
  spawnedBy?: string;
  label?: string;
  /** Defaults to now. */
  startedAt?: string;
  homeDir?: string;
}

/** Writes the session header — must be the first record in a transcript. */
export async function writeSessionHeader(opts: WriteSessionHeaderOpts): Promise<void> {
  const record: SessionHeaderRecord = {
    kind: "header",
    sessionId: opts.sessionId,
    projectHash: opts.projectHash,
    model: opts.model,
    cwd: opts.cwd,
    parentSessionId: opts.parentSessionId,
    spawnedBy: opts.spawnedBy,
    label: opts.label,
    startedAt: opts.startedAt ?? new Date().toISOString(),
  };
  await appendRecord(opts.projectHash, opts.sessionId, record, opts.homeDir);
}

export async function appendTurnStart(
  projectHash: string,
  sessionId: string,
  input: UserInput,
  homeDir?: string,
): Promise<void> {
  const record: TurnStartRecord = { kind: "turn_start", ts: new Date().toISOString(), input };
  await appendRecord(projectHash, sessionId, record, homeDir);
}

export async function appendTurnEnd(
  projectHash: string,
  sessionId: string,
  stopReason: StopReason,
  homeDir?: string,
): Promise<void> {
  const record: TurnEndRecord = { kind: "turn_end", ts: new Date().toISOString(), stopReason };
  await appendRecord(projectHash, sessionId, record, homeDir);
}

export async function appendEvent(
  projectHash: string,
  sessionId: string,
  event: AgentEvent,
  homeDir?: string,
): Promise<void> {
  const record: EventRecord = { kind: "event", ts: new Date().toISOString(), event };
  await appendRecord(projectHash, sessionId, record, homeDir);
}

// ─────────────────────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────────────────────

function parseTranscriptText(text: string, filePath: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      records.push(JSON.parse(trimmed) as TranscriptRecord);
    } catch {
      console.warn(`[braid] session transcript: skipping malformed line in ${filePath}`);
    }
  }
  return records;
}

/**
 * Reads a transcript by session id, searching every project directory (a
 * session id is a globally unique identifier, so callers don't need to know
 * which project it belongs to).
 */
export async function readTranscript(sessionId: string, homeDir: string = homedir()): Promise<TranscriptRecord[]> {
  const root = sessionsRoot(homeDir);
  let projectDirs: string[];
  try {
    const entries = await readdir(root, { withFileTypes: true });
    projectDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return [];
    console.warn(`[braid] session store: could not list ${root}: ${errorMessage(err)}`);
    return [];
  }

  for (const projectHash of projectDirs) {
    const candidate = transcriptPath(projectHash, sessionId, homeDir);
    try {
      const text = await readFile(candidate, "utf8");
      return parseTranscriptText(text, candidate);
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") continue;
      console.warn(`[braid] session store: could not read ${candidate}: ${errorMessage(err)}`);
      continue;
    }
  }
  return [];
}

async function readHeader(filePath: string): Promise<SessionHeaderRecord | undefined> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    return undefined;
  }
  const [first] = parseTranscriptText(text, filePath);
  return first?.kind === "header" ? first : undefined;
}

export interface SessionListEntry {
  sessionId: string;
  projectHash: string;
  model?: string;
  cwd?: string;
  label?: string;
  parentSessionId?: string;
  startedAt?: string;
  /** File modification time, for recency ordering (`braid -c`). */
  mtimeMs: number;
  path: string;
}

/**
 * Lists sessions, most recently modified first. Scoped to one project when
 * `projectHash` is given, else across every project under `~/.braid/sessions`.
 */
export async function listSessions(projectHash?: string, homeDir: string = homedir()): Promise<SessionListEntry[]> {
  const root = sessionsRoot(homeDir);
  let projectDirs: string[];
  if (projectHash) {
    projectDirs = [projectHash];
  } else {
    try {
      const entries = await readdir(root, { withFileTypes: true });
      projectDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") return [];
      console.warn(`[braid] session store: could not list ${root}: ${errorMessage(err)}`);
      return [];
    }
  }

  const results: SessionListEntry[] = [];
  for (const ph of projectDirs) {
    const dir = join(root, ph);
    let files: string[];
    try {
      files = (await readdir(dir)).filter((f) => f.endsWith(".jsonl"));
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") continue;
      console.warn(`[braid] session store: could not list ${dir}: ${errorMessage(err)}`);
      continue;
    }
    for (const file of files) {
      const filePath = join(dir, file);
      const sessionId = file.slice(0, -".jsonl".length);
      let mtimeMs = 0;
      try {
        mtimeMs = (await stat(filePath)).mtimeMs;
      } catch {
        continue; // vanished between readdir and stat
      }
      const header = await readHeader(filePath);
      results.push({
        sessionId,
        projectHash: ph,
        mtimeMs,
        path: filePath,
        model: header?.model,
        cwd: header?.cwd,
        label: header?.label,
        parentSessionId: header?.parentSessionId,
        startedAt: header?.startedAt,
      });
    }
  }
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

/** The most recently modified session in a project, for `braid -c`. */
export async function mostRecent(projectHash: string, homeDir: string = homedir()): Promise<SessionListEntry | undefined> {
  const sessions = await listSessions(projectHash, homeDir);
  return sessions[0];
}

// ─────────────────────────────────────────────────────────────────────────────
// Resume: rebuild an OpenRouter-shaped message array from a transcript
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Mirrors the wire shape `engines/openrouter.ts` sends as `messages` (that
 * type is internal to the engine, so this is a structurally-compatible local
 * copy rather than a cross-subsystem import). Intentionally excludes the
 * leading system message: system context is always freshly reassembled at
 * session start (SPEC §6.6), never replayed from a transcript.
 */
export type OpenRouterContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface OpenRouterToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export type OpenRouterMessage =
  | { role: "user"; content: string | OpenRouterContentPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: OpenRouterToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

function userMessageFromInput(input: UserInput): OpenRouterMessage {
  if (input.type === "text") return { role: "user", content: input.text };
  return { role: "user", content: input.blocks.map(toContentPart) };
}

function toContentPart(block: ContentBlock): OpenRouterContentPart {
  if (block.type === "text") return { type: "text", text: block.text };
  return { type: "image_url", image_url: { url: `data:${block.mediaType};base64,${block.dataBase64}` } };
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "null";
  } catch {
    return "null";
  }
}

/** Placeholder content for a tool call whose result never made it into the transcript. */
const INTERRUPTED_TOOL_RESULT =
  "[no result recorded: the session was interrupted before this tool call finished]";

/**
 * Ensures every `tool_calls` entry on an assistant message is immediately
 * followed by a matching `role: "tool"` message.
 *
 * A transcript can end (or a turn can be abandoned) between a `tool_call`
 * event and its `tool_result` — most realistically because the process was
 * killed while a tool was still running. Replayed naively, that reconstructs
 * into an assistant message whose tool call has no response, which providers
 * reject outright on the very next request. Any such dangling call is
 * repaired with a synthetic tool message (rather than dropped) so the
 * resulting array is always valid to resend, and the model still sees what it
 * had asked for.
 *
 * Only the run of `tool` messages immediately following an assistant message
 * counts as satisfying it — tool-call ids are synthesized per-turn
 * (`call_<index>`) when the provider doesn't supply one, so they can repeat
 * across turns; matching against the whole transcript could wrongly pair a
 * dangling call with an unrelated later turn's result.
 */
function repairDanglingToolCalls(messages: OpenRouterMessage[]): OpenRouterMessage[] {
  const out: OpenRouterMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    out.push(msg);
    if (msg.role !== "assistant" || !msg.tool_calls || msg.tool_calls.length === 0) continue;

    const satisfied = new Set<string>();
    for (let j = i + 1; j < messages.length && messages[j]!.role === "tool"; j++) {
      satisfied.add((messages[j] as Extract<OpenRouterMessage, { role: "tool" }>).tool_call_id);
    }

    for (const call of msg.tool_calls) {
      if (satisfied.has(call.id)) continue;
      out.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: INTERRUPTED_TOOL_RESULT,
      });
    }
  }
  return out;
}

/**
 * Pure replay of a transcript's records into an OpenRouter message array.
 * Assistant text and tool calls accumulate turn-by-turn and flush into one
 * `assistant` message per `tool_result`/`done`/`turn_end` boundary, mirroring
 * how `OpenRouterSession` builds its own history live. The result always
 * passes `repairDanglingToolCalls` before returning, so it is safe to resend
 * even when the transcript captured an interrupted turn.
 *
 * Tool-call `arguments` are re-serialized from the already-parsed `input` on
 * the `tool_call` event (the original raw JSON string the model emitted
 * isn't preserved in `AgentEvent`) — semantically equivalent, not
 * byte-identical to the original wire arguments.
 */
export function messagesFromRecords(records: TranscriptRecord[]): OpenRouterMessage[] {
  const messages: OpenRouterMessage[] = [];
  let pendingText = "";
  let pendingToolCalls: OpenRouterToolCall[] = [];

  const flushAssistant = (): void => {
    if (pendingText.length === 0 && pendingToolCalls.length === 0) return;
    const msg: OpenRouterMessage = {
      role: "assistant",
      content: pendingText.length > 0 ? pendingText : null,
    };
    if (pendingToolCalls.length > 0) msg.tool_calls = pendingToolCalls;
    messages.push(msg);
    pendingText = "";
    pendingToolCalls = [];
  };

  for (const record of records) {
    if (record.kind === "header") continue;

    if (record.kind === "turn_start") {
      flushAssistant(); // defensive: a well-formed transcript never has pending state here
      messages.push(userMessageFromInput(record.input));
      continue;
    }

    if (record.kind === "turn_end") {
      flushAssistant();
      continue;
    }

    const event = record.event;
    switch (event.type) {
      case "text_delta":
        pendingText += event.text;
        break;
      case "tool_call":
        pendingToolCalls.push({
          id: event.id,
          type: "function",
          function: { name: event.name, arguments: safeStringify(event.input) },
        });
        break;
      case "tool_result":
        flushAssistant();
        messages.push({
          role: "tool",
          tool_call_id: event.id,
          name: event.name,
          content: event.output,
        });
        break;
      case "done":
        flushAssistant();
        break;
      default:
        // thinking_delta, usage, notice, error: no effect on message history.
        break;
    }
  }
  flushAssistant();
  return repairDanglingToolCalls(messages);
}

/** Reads a session's transcript and rebuilds its OpenRouter message array for resume. */
export async function rebuildMessages(sessionId: string, homeDir: string = homedir()): Promise<OpenRouterMessage[]> {
  const records = await readTranscript(sessionId, homeDir);
  return messagesFromRecords(records);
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
