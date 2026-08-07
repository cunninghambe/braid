/**
 * MCP server identity pins (`~/.braid/mcp-pins.json`).
 *
 * The MCP surface is a supply chain: a server named in `~/.claude.json`
 * returns tool descriptions and results that land directly in the model's
 * context. Config files are now write-protected, but nothing notices when a
 * server's IDENTITY changes — a package update swapping a binary, a tampered
 * `command`/`args`, or tool descriptions that drift between sessions. This
 * module is the tripwire for that: it pins each server's identity on first
 * use and warns on drift.
 *
 * This is a TRIPWIRE, not authentication: it detects that something changed,
 * it cannot prove intent. A legitimate package update and a tampered config
 * look identical here — the value is that either one is surfaced to a human
 * instead of changing the model's tool surface silently.
 *
 * Two kinds of drift are pinned:
 *   - config identity (command/args/url) — checked in index.ts during
 *     registry assembly, before anything connects;
 *   - tool-description surface (hash of the sorted name+description list) —
 *     checked in index.ts after a server connects and lists its tools.
 *
 * File shape: `{ [serverName]: { command, args, url?, toolDescriptionHash,
 * pinnedAt } }`. Writes are atomic-ish (tmp + rename in the same dir) and
 * reads are tolerant (absent/corrupt → fresh pins with a warning), mirroring
 * ledger.ts/audit.ts. IO problems are always a warning, never a crash:
 * availability wins, so a broken pin store must never stop servers loading.
 */

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { McpServerConfigResolved } from "./config.js";

export interface McpServerPin {
  command: string;
  args: string[];
  url?: string;
  toolDescriptionHash: string;
  pinnedAt: string;
}

export type McpPins = Record<string, McpServerPin>;

/**
 * Sentinel meaning "this server has never connected through braid yet": the
 * tool surface is unknown until the first successful listTools, so an empty
 * hash is recorded (and later filled in) silently, establishing the first-use
 * baseline rather than warning about an impossible mismatch.
 */
const UNCONNECTED = "";

/** `~/.braid/mcp-pins.json` */
export function pinPath(homeDir: string): string {
  return join(homeDir, ".braid", "mcp-pins.json");
}

/** Directories we've already `mkdir -p`'d this process (hot-path coinflip
 *  avoidance, same trick as ledger.ts/audit.ts). */
const ensuredDirs = new Set<string>();

/**
 * Atomic-ish write: exact tmp file in the same dir, then rename over the real
 * one, so a crash mid-write never leaves a half-written file that would read
 * back as "all pins corrupt" (a rename is atomic on POSIX within a dir).
 * Never throws — an un-writable pin store must not stop MCP from loading, so
 * failures are warned about and the in-memory pins are still used this run.
 */
export async function writePins(pins: McpPins, homeDir: string, warnings: string[]): Promise<void> {
  const file = pinPath(homeDir);
  const tmp = `${file}.tmp`;
  try {
    const dir = dirname(file);
    if (!ensuredDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    await writeFile(tmp, `${JSON.stringify(pins, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  } catch (err) {
    warnings.push(`mcp: could not write pin file ${file}: ${errorMessage(err)}`);
  }
}

/**
 * Tolerant read, mirroring ledger.ts/audit.ts: a missing file is normal (no
 * pins yet), a file that exists but is corrupt or unshaped is discarded with
 * a warning and the store starts fresh. Malformed individual entries are
 * dropped one at a time so one bad line doesn't discard every other pin.
 */
export async function loadPins(homeDir: string, warnings: string[]): Promise<McpPins> {
  const file = pinPath(homeDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return {};
    warnings.push(`mcp: could not read pin file ${file}: ${errorMessage(err)}; starting pin store fresh`);
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warnings.push(`mcp: pin file ${file} is corrupt (not valid JSON); discarding it and starting fresh`);
    return {};
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    warnings.push(`mcp: pin file ${file} does not contain a JSON object; discarding it and starting fresh`);
    return {};
  }

  const pins: McpPins = {};
  for (const [name, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (isPin(raw)) {
      pins[name] = raw;
    } else {
      warnings.push(`mcp: pin file ${file} server "${name}" is malformed; dropping that pin`);
    }
  }
  return pins;
}

/**
 * Deterministic fingerprint of a server's tool surface: SHA-256 over the
 * sorted `name<NUL>description` lines. Sorting keeps the hash stable across
 * reconnects (a server is not required to list tools in a fixed order) while
 * still changing if names or descriptions drift. Descriptions are hashed RAW,
 * before the untrusted marker is prefixed — that marker is deterministic
 * braid framing, so hashing the prefixed text would only add constant noise.
 */
export function toolDescriptionHash(tools: readonly { name: string; description?: string }[]): string {
  const lines = tools
    .map((t) => `${t.name}\u0000${t.description ?? ""}`)
    .sort()
    .join("\n");
  return createHash("sha256").update(lines).digest("hex");
}

/**
 * Compare every resolved server config against its stored pin:
 *   - no pin → record one (silent first-use trust);
 *   - config drift (command/args/url) → warn once, naming the server, the old
 *     and new command, and the pin file path, then re-pin to the new config so
 *     the SAME drift is warned about once, not every session;
 *   - otherwise → nothing.
 *
 * Returns the (possibly updated) pin map for the connect stage to extend with
 * description hashes. Pin-file IO failures are warnings, never fatal.
 */
export async function verifyConfigPins(
  servers: readonly McpServerConfigResolved[],
  homeDir: string,
  warnings: string[],
): Promise<McpPins> {
  const pins = await loadPins(homeDir, warnings);
  const file = pinPath(homeDir);
  let changed = false;

  for (const server of servers) {
    const command = server.command ?? "";
    const args = server.args ?? [];
    const url = server.url;

    const existing = pins[server.name];
    if (!existing) {
      pins[server.name] = {
        command,
        args,
        ...(url === undefined ? {} : { url }),
        toolDescriptionHash: UNCONNECTED,
        pinnedAt: new Date().toISOString(),
      };
      changed = true;
      continue; // first use: pin silently, this is the human's trust decision
    }

    const commandChanged = existing.command !== command;
    const argsChanged = !arraysEqual(existing.args, args);
    // For a remote server the URL *is* its identity — a command/args pair
    // does not exist, so drift means the endpoint moved. The pin (and the
    // description pin below) therefore detects description/content drift, not
    // endpoint spoofing: because TLS/DNS handshake against the URL is the real
    // root of trust, an attacker who can make us connect to a different
    // endpoint than the URL names is attacking the transport layer, which
    // this tripwire is not designed to catch. What it does catch is the
    // endpoint's *surface* changing between sessions (tampered config that
    // rewrites the URL, or a server whose tool catalog drifts).
    const urlChanged = (existing.url ?? undefined) !== url;
    if (!commandChanged && !argsChanged && !urlChanged) continue;

    const drift = describeDrift(existing, { command, args, url }, commandChanged, argsChanged, urlChanged);
    warnings.push(
      `mcp: server "${server.name}" has changed since it was last pinned ` +
        `(${drift}); re-pinning in ${file} — possibly an expected package update, ` +
        `or a sign of tampering.`,
    );

    existing.command = command;
    existing.args = args;
    if (url === undefined) delete existing.url;
    else existing.url = url;
    existing.pinnedAt = new Date().toISOString();
    changed = true;
  }

  if (changed) await writePins(pins, homeDir, warnings);
  return pins;
}

/**
 * Called after a server connects and lists its tools. Compares the hashed
 * tool surface against the pin: first connect fills the (empty) baseline
 * silently; a later change warns once and re-pins so the same drift is never
 * reported twice. Synchronous by design — it only mutates the in-memory pins
 * and pushes warnings, while the caller batches the single disk write after
 * the parallel connect pass, so concurrent servers can't clobber each other's
 * hashes via interleaved tmp/rename cycles.
 *
 * Returns true when the pin changed (i.e. a write is warranted).
 */
export function verifyToolDescriptionPin(
  serverName: string,
  tools: readonly { name: string; description?: string }[],
  pins: McpPins,
  homeDir: string,
  warnings: string[],
): boolean {
  let current = pins[serverName];
  if (!current) {
    // Config-stage pinning normally precedes connect for a discovered server;
    // a missing one here means the earlier write failed, so record silently
    // rather than piling a second warning onto the same IO trouble.
    current = { command: "", args: [], toolDescriptionHash: UNCONNECTED, pinnedAt: new Date().toISOString() };
    pins[serverName] = current;
  }

  const hash = toolDescriptionHash(tools);
  if (current.toolDescriptionHash === hash) return false;

  if (current.toolDescriptionHash !== UNCONNECTED) {
    warnings.push(
      `mcp: server "${serverName}" tool descriptions have changed since they were pinned ` +
        `(description hash ${current.toolDescriptionHash.slice(0, 12)}... -> ${hash.slice(0, 12)}...); ` +
        `re-pinning in ${pinPath(homeDir)} — possibly an expected update, or a sign of tampering.`,
    );
  }
  current.toolDescriptionHash = hash;
  current.pinnedAt = new Date().toISOString();
  return true;
}

/** True when two arg arrays are identical, treating empty vs undefined as equal. */
function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function describeDrift(
  existing: McpServerPin,
  next: { command: string; args: string[]; url: string | undefined },
  commandChanged: boolean,
  argsChanged: boolean,
  urlChanged: boolean,
): string {
  if (commandChanged) {
    return `command "${existing.command}" -> "${next.command}"`;
  }
  if (urlChanged) {
    return `url "${existing.url ?? ""}" -> "${next.url ?? ""}"`;
  }
  return `arguments [${existing.args.join(", ")}] -> [${next.args.join(", ")}]`;
}

/** Parse-tolerance guard for a pin entry: must carry the identity fields that
 *  drift detection compares. `toolDescriptionHash`/`pinnedAt` are not required
 *  here — a pin without them is still comparable, and repair-on-write fills the
 *  gap rather than discarding a usable identity. */
function isPin(value: unknown): value is McpServerPin {
  if (typeof value !== "object" || value === null) return false;
  const p = value as Record<string, unknown>;
  if (typeof p.command !== "string") return false;
  if (!Array.isArray(p.args) || !p.args.every((a) => typeof a === "string")) return false;
  if (p.url !== undefined && typeof p.url !== "string") return false;
  return true;
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
