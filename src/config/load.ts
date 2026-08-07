/**
 * Config loading: built-in defaults -> ~/.braid/config.jsonc -> <project>/braid.config.jsonc,
 * later wins. See SPEC.md §6.10.
 *
 * Parsing uses jsonc-parser so comments and trailing commas are allowed. A file that fails to
 * parse is reported (file + line + column) and skipped entirely — the loader falls back to
 * whatever was accumulated from lower-precedence sources rather than crashing or partially
 * applying a broken file. Missing files are normal and produce no warning.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser";

import type { BraidConfig } from "../types.js";
import { defaultConfig } from "./defaults.js";

export interface LoadConfigResult {
  config: BraidConfig;
  /** Sources that actually contributed, in merge order, starting with "<built-in defaults>". */
  sources: string[];
  warnings: string[];
}

/** Path to the user-level config file: ~/.braid/config.jsonc */
export function userConfigPath(): string {
  return join(homedir(), ".braid", "config.jsonc");
}

/** Path to the project-level config file: <project>/braid.config.jsonc */
export function projectConfigPath(cwd: string): string {
  return join(cwd, "braid.config.jsonc");
}

/**
 * Load and merge Braid config for a given project directory.
 *
 * `cwd` is the project root to look for `braid.config.jsonc` in (typically
 * `process.cwd()`, passed explicitly so this stays testable).
 */
export async function loadConfig(cwd: string): Promise<LoadConfigResult> {
  const warnings: string[] = [];
  const sources: string[] = ["<built-in defaults>"];
  let config: BraidConfig = defaultConfig;

  const userPath = userConfigPath();
  const userValue = await readJsoncFile(userPath, warnings);
  if (userValue !== undefined) {
    config = mergeBraidConfig(config, userValue);
    sources.push(userPath);
  }

  const projectPath = projectConfigPath(cwd);
  const projectValue = await readJsoncFile(projectPath, warnings);
  if (projectValue !== undefined) {
    config = mergeBraidConfig(config, projectValue);
    sources.push(projectPath);
  }

  validateConfig(config, warnings);

  return { config, sources, warnings };
}

/**
 * Read and parse a single .jsonc file. Returns `undefined` (with a warning pushed) when the
 * file is missing, unreadable, or fails to parse — callers should treat `undefined` as "skip
 * this layer, keep the lower-precedence result."
 */
async function readJsoncFile(path: string, warnings: string[]): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") {
      return undefined; // missing file is normal, not an error
    }
    warnings.push(`${path}: could not be read (${errorMessage(err)}); ignoring this config layer`);
    return undefined;
  }

  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
    allowEmptyContent: true,
  });

  if (errors.length > 0) {
    for (const e of errors) {
      const { line, column } = offsetToLineColumn(text, e.offset);
      warnings.push(`${path}:${line}:${column}: ${printParseErrorCode(e.error)}`);
    }
    warnings.push(`${path}: failed to parse; falling back to lower-precedence config`);
    return undefined;
  }

  if (value === undefined) {
    // Empty/whitespace-only file: nothing to merge, but not an error.
    return undefined;
  }

  return value;
}

function offsetToLineColumn(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let lastNewlineIndex = -1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i++) {
    if (text[i] === "\n") {
      line++;
      lastNewlineIndex = i;
    }
  }
  const column = offset - lastNewlineIndex;
  return { line, column };
}

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─────────────────────────────────────────────────────────────────────────────
// Deep merge
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deep-merge a parsed override (of unknown shape, from JSONC) onto a base BraidConfig.
 * Plain objects merge key-by-key, recursively (this is what makes `models` merge
 * per-alias, and per-alias entries merge per-field, "for free" — no special-casing
 * needed for the `models` map since it's just nested plain objects).
 * Arrays and primitives in the override replace the base value wholesale.
 */
export function mergeBraidConfig(base: BraidConfig, override: unknown): BraidConfig {
  const merged = deepMerge(base, override) as BraidConfig;

  // sandbox.protect/hide are additive lists, the one place arrays DO NOT
  // replace wholesale: a project layer must not silently throw away the
  // user's global `protect`/`hide` when both name the field. Concatenate
  // user-then-project, deduped (first occurrence wins). Every other array in
  // the config keeps the wholesale-replace semantics above.
  const overrideSandbox =
    isPlainObject(override) ? override["sandbox"] : undefined;
  if (isPlainObject(overrideSandbox)) {
    const baseSandbox = base.sandbox;
    const baseProtect = Array.isArray(baseSandbox.protect) ? baseSandbox.protect : [];
    const baseHide = Array.isArray(baseSandbox.hide) ? baseSandbox.hide : [];
    if (Array.isArray(overrideSandbox["protect"])) {
      merged.sandbox = {
        ...merged.sandbox,
        protect: dedupe([...baseProtect, ...overrideSandbox["protect"]]),
      };
    }
    if (Array.isArray(overrideSandbox["hide"])) {
      merged.sandbox = {
        ...merged.sandbox,
        hide: dedupe([...baseHide, ...overrideSandbox["hide"]]),
      };
    }
  }

  return merged;
}

function dedupe(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter((v) => (seen.has(v) ? false : (seen.add(v), true)));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return base;
  if (!isPlainObject(override) || !isPlainObject(base)) {
    // Arrays, primitives, null, or a type mismatch: override wins outright.
    return override;
  }
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    result[key] = deepMerge(base[key], override[key]);
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Light post-merge validation — never throws, only warns. The resolver does the
// authoritative validation of individual model entries; this catches obviously
// malformed user config early so a typo doesn't surface as a confusing failure
// three layers down.
// ─────────────────────────────────────────────────────────────────────────────

function validateConfig(config: BraidConfig, warnings: string[]): void {
  for (const [alias, entry] of Object.entries(config.models)) {
    if (entry.engine !== "anthropic" && entry.engine !== "openrouter") {
      warnings.push(`models.${alias}.engine: expected "anthropic" or "openrouter", got ${JSON.stringify(entry.engine)}`);
    }
    if (typeof entry.id !== "string" || entry.id.length === 0) {
      warnings.push(`models.${alias}.id: expected a non-empty string`);
    }
  }

  // A typo'd sandbox value should surface at load, not as an ugly surprise in
  // doctor or — worse — as a sandbox that silently never activates.
  const sandbox = config.sandbox;
  if (sandbox.mode !== undefined && sandbox.mode !== "auto" && sandbox.mode !== "off") {
    warnings.push(`sandbox.mode: expected "auto" or "off", got ${JSON.stringify(sandbox.mode)}`);
  }
  if (sandbox.network !== undefined && sandbox.network !== "allow" && sandbox.network !== "deny") {
    warnings.push(`sandbox.network: expected "allow" or "deny", got ${JSON.stringify(sandbox.network)}`);
  }
  for (const list of ["protect", "hide"] as const) {
    const value = sandbox[list];
    if (value !== undefined && (!Array.isArray(value) || value.some((p) => typeof p !== "string"))) {
      warnings.push(`sandbox.${list}: expected an array of path strings`);
    }
  }

  // A typo'd taintGating should surface at load rather than silently flipping
  // destructive-tool gating off — boolean scalar, same shape as the checks above.
  if (config.taintGating !== undefined && typeof config.taintGating !== "boolean") {
    warnings.push(`taintGating: expected a boolean, got ${JSON.stringify(config.taintGating)}`);
  }

  // A typo'd injectionScreen should surface at load rather than silently
  // flipping the screen state. warn-and-ignore: any value other than "off"
  // enables screening, so a bad value would otherwise be interpreted as the
  // default-on "flag" state — drop it so wire.ts sees the clean default.
  if (
    config.injectionScreen !== undefined &&
    config.injectionScreen !== "off" &&
    config.injectionScreen !== "flag"
  ) {
    warnings.push(
      `injectionScreen: expected "off" or "flag", got ${JSON.stringify(config.injectionScreen)}; ignoring`,
    );
    delete (config as Partial<BraidConfig>).injectionScreen;
  }

  // errorReporting. warn-and-drop the whole block on a malformed dsn: the value
  // becomes a network destination, and a half-understood one is worse than
  // none. Dropping leaves reporting off, which is the safe direction.
  const reporting = config.errorReporting;
  if (reporting !== undefined) {
    if (typeof reporting !== "object" || reporting === null || Array.isArray(reporting)) {
      warnings.push(`errorReporting: expected an object, got ${JSON.stringify(reporting)}; ignoring`);
      delete (config as Partial<BraidConfig>).errorReporting;
    } else {
      if (reporting.enabled !== undefined && typeof reporting.enabled !== "boolean") {
        warnings.push(
          `errorReporting.enabled: expected a boolean, got ${JSON.stringify(reporting.enabled)}; ignoring`,
        );
        delete reporting.enabled;
      }
      if (reporting.dsn !== undefined) {
        const bad =
          typeof reporting.dsn !== "string" || (reporting.dsn.trim() !== "" && !isDsn(reporting.dsn));
        if (bad) {
          warnings.push(
            `errorReporting.dsn: expected http(s)://<publicKey>@<host>[:port], got ` +
              `${JSON.stringify(reporting.dsn)}; ignoring (reporting stays off)`,
          );
          delete reporting.dsn;
        }
      }
    }
  }

  // Compaction tuning. Unlike the scalar checks above (which preserve the bad
  // value for `doctor` to report), a bad `context` value is forwarded straight
  // into the OpenRouter engine, so this level must warn AND drop the field —
  // otherwise e.g. `compactAtFraction: 1.5` sails past the engine's per-field
  // `positive()` guard and breaks the compaction budget math. Fractions must be
  // in [0, 1], counts positive integers, the switch a boolean.
  const context = config.context;
  if (context === undefined) {
    // nothing configured — engine defaults apply
  } else if (typeof context !== "object" || context === null || Array.isArray(context)) {
    warnings.push(`context: expected an object of compaction-tuning fields, got ${JSON.stringify(context)}; ignoring`);
    delete (config as Partial<BraidConfig>).context;
  } else {
    for (const key of ["compactAtFraction", "microcompactAtFraction", "tailFraction", "minReclaimFraction"] as const) {
      const value = context[key];
      if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1)) {
        warnings.push(`context.${key}: expected a number in [0, 1], got ${JSON.stringify(value)}; ignoring`);
        delete context[key];
      }
    }
    for (const key of ["keepRecentToolResults", "keepRecentTurns", "keepRecentMessages"] as const) {
      const value = context[key];
      if (value !== undefined && !(typeof value === "number" && Number.isInteger(value) && value > 0)) {
        warnings.push(`context.${key}: expected a positive integer, got ${JSON.stringify(value)}; ignoring`);
        delete context[key];
      }
    }
    if (context.compactOnOverflow !== undefined && typeof context.compactOnOverflow !== "boolean") {
      warnings.push(`context.compactOnOverflow: expected a boolean, got ${JSON.stringify(context.compactOnOverflow)}; ignoring`);
      delete context.compactOnOverflow;
    }
  }
}

/** A DSN carries the ingest key in the userinfo slot; a URL without one points
 *  at a server that cannot attribute the event, so it is not a usable DSN. */
function isDsn(value: string): boolean {
  try {
    const u = new URL(value);
    return (u.protocol === "http:" || u.protocol === "https:") && u.username !== "";
  } catch {
    return false;
  }
}
