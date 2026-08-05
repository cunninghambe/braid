/**
 * OpenRouter catalog fetch, disk cache, and slug resolution.
 *
 * See SPEC.md §6.10 "Dynamic model resolution". This module is pure plumbing +
 * pure functions; `registry.ts` wires it to a BraidConfig and produces
 * ResolvedModel entries. Kept free of BraidConfig/ResolvedModel-shaped inputs
 * where possible so the resolution algorithm (the part that most needs tests)
 * is trivially unit-testable without touching the filesystem or network.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { ModelPricing } from "../types.js";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

export function defaultCachePath(): string {
  return join(homedir(), ".braid", "cache", "openrouter-models.json");
}

/** Shape of a single model entry from OpenRouter's `GET /api/v1/models`. */
export interface OpenRouterModelInfo {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: {
    prompt?: string;
    completion?: string;
    input_cache_read?: string;
    input_cache_write?: string;
    [key: string]: string | undefined;
  };
  [key: string]: unknown;
}

export interface CachedCatalog {
  fetchedAt: string; // ISO-8601
  models: OpenRouterModelInfo[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Fetch
// ─────────────────────────────────────────────────────────────────────────────

interface RawOpenRouterModelsResponse {
  data?: unknown;
}

/** Fetch the live catalog. Throws on network failure or an unexpected response shape. */
export async function fetchOpenRouterCatalog(): Promise<OpenRouterModelInfo[]> {
  const res = await fetch(OPENROUTER_MODELS_URL);
  if (!res.ok) {
    throw new Error(`OpenRouter catalog request failed: ${res.status} ${res.statusText}`);
  }
  const json = (await res.json()) as RawOpenRouterModelsResponse;
  if (!json || !Array.isArray(json.data)) {
    throw new Error('OpenRouter catalog response missing a "data" array');
  }
  return json.data as OpenRouterModelInfo[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Disk cache
// ─────────────────────────────────────────────────────────────────────────────

export async function readCatalogCache(cachePath: string): Promise<CachedCatalog | undefined> {
  let text: string;
  try {
    text = await readFile(cachePath, "utf8");
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as Partial<CachedCatalog>;
    if (typeof parsed.fetchedAt !== "string" || !Array.isArray(parsed.models)) {
      return undefined;
    }
    return { fetchedAt: parsed.fetchedAt, models: parsed.models };
  } catch {
    return undefined; // corrupt cache file: treat as absent
  }
}

export async function writeCatalogCache(cachePath: string, catalog: CachedCatalog): Promise<void> {
  await mkdir(dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify(catalog, null, 2), "utf8");
}

// ─────────────────────────────────────────────────────────────────────────────
// Orchestration: cache-first, TTL-gated, network fallback to stale cache
// ─────────────────────────────────────────────────────────────────────────────

export interface LoadCatalogOptions {
  cachePath: string;
  ttlHours: number;
  /** Injectable clock for tests. Defaults to `new Date()`. */
  now?: Date;
}

export interface LoadCatalogResult {
  models: OpenRouterModelInfo[];
  warnings: string[];
}

/**
 * Resolve the model catalog to use for this session: fresh cache if within TTL,
 * else a live fetch (refreshing the cache on success), else the last-good cache
 * with a warning, else an empty catalog with a warning (callers degrade to
 * configured ids, unresolved).
 */
export async function loadCatalog(options: LoadCatalogOptions): Promise<LoadCatalogResult> {
  const warnings: string[] = [];
  const now = options.now ?? new Date();
  const cached = await readCatalogCache(options.cachePath);

  if (cached) {
    const fetchedAtMs = new Date(cached.fetchedAt).getTime();
    const ageMs = now.getTime() - fetchedAtMs;
    const ttlMs = options.ttlHours * 60 * 60 * 1000;
    if (Number.isFinite(fetchedAtMs) && ageMs >= 0 && ageMs < ttlMs) {
      return { models: cached.models, warnings };
    }
  }

  try {
    const models = await fetchOpenRouterCatalog();
    const fresh: CachedCatalog = { fetchedAt: now.toISOString(), models };
    try {
      await writeCatalogCache(options.cachePath, fresh);
    } catch (err) {
      warnings.push(`failed to write model catalog cache to ${options.cachePath}: ${errorMessage(err)}`);
    }
    return { models, warnings };
  } catch (err) {
    if (cached) {
      warnings.push(
        `OpenRouter catalog fetch failed (${errorMessage(err)}); serving cached catalog from ${cached.fetchedAt}`,
      );
      return { models: cached.models, warnings };
    }
    warnings.push(
      `OpenRouter catalog fetch failed (${errorMessage(err)}) and no cache is available; configured model ids will be used unresolved`,
    );
    return { models: [], warnings };
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// ─────────────────────────────────────────────────────────────────────────────
// Track resolution — the core "pinned" vs "latest" algorithm
// ─────────────────────────────────────────────────────────────────────────────

export interface TrackResolution {
  id: string;
  drifted: boolean;
  warning?: string;
}

/**
 * Resolve a configured id + track against the set of ids present in the catalog.
 *
 * - "pinned" (or unset): use `configuredId` verbatim, never drifts.
 * - "latest": prefer a rolling alias for the family (`~<configuredId>-latest`, the
 *   convention OpenRouter uses for rolling aliases) if the catalog has one;
 *   otherwise the newest dated/numbered snapshot sharing `configuredId` as its
 *   base slug (ids like `<configuredId>-0731`); otherwise fall back to
 *   `configuredId` itself with a warning (nothing better was found).
 */
export function resolveTrack(
  configuredId: string,
  track: "pinned" | "latest" | undefined,
  catalogIds: readonly string[],
): TrackResolution {
  if (track !== "latest") {
    return { id: configuredId, drifted: false };
  }

  const rollingAlias = `~${configuredId}-latest`;
  if (catalogIds.includes(rollingAlias)) {
    return { id: rollingAlias, drifted: rollingAlias !== configuredId };
  }

  const prefix = `${configuredId}-`;
  let bestId: string | undefined;
  let bestSuffix: string | undefined;
  for (const id of catalogIds) {
    if (!id.startsWith(prefix)) continue;
    const suffix = id.slice(prefix.length);
    // Snapshot suffixes are a single trailing date/number segment (e.g. "0731"),
    // never containing another "-" — that would mean the id is actually a
    // different model sharing a text prefix (e.g. "...-flash-pro-0731" is the
    // "flash-pro" model, not a snapshot of "flash"). Also reject anything
    // that looks like a deeper/unrelated slug or another rolling alias.
    if (suffix.length === 0 || suffix.includes("/") || suffix.includes("-") || suffix.startsWith("~")) continue;
    if (bestSuffix === undefined || compareSnapshotSuffix(suffix, bestSuffix) > 0) {
      bestSuffix = suffix;
      bestId = id;
    }
  }

  if (bestId !== undefined) {
    return { id: bestId, drifted: bestId !== configuredId };
  }

  return {
    id: configuredId,
    drifted: false,
    warning: `track:"latest" configured for "${configuredId}" but no rolling alias (${rollingAlias}) or newer dated snapshot was found in the catalog; using the configured id as-is`,
  };
}

/** Compare two snapshot suffixes ("0731" vs "0423", or arbitrary strings). Positive if `a` is newer. */
function compareSnapshotSuffix(a: string, b: string): number {
  const isNumericA = /^\d+$/.test(a);
  const isNumericB = /^\d+$/.test(b);
  if (isNumericA && isNumericB) {
    const na = Number(a);
    const nb = Number(b);
    if (na !== nb) return na - nb;
    return a.length - b.length; // tie-break: more digits (e.g. finer precision) wins
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pricing
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Parse a catalog entry's pricing block into ModelPricing. OpenRouter reports
 * `prompt`/`completion`/`input_cache_read` as decimal USD-per-token strings
 * (NOT per-million) — Number() them directly.
 */
export function parsePricing(pricing: OpenRouterModelInfo["pricing"]): ModelPricing | undefined {
  if (!pricing) return undefined;
  const promptUsd = parseUsdString(pricing.prompt);
  const completionUsd = parseUsdString(pricing.completion);
  if (promptUsd === undefined || completionUsd === undefined) return undefined;

  const cachedInputUsd = parseUsdString(pricing.input_cache_read);
  const result: ModelPricing = { promptUsd, completionUsd };
  if (cachedInputUsd !== undefined) {
    result.cachedInputUsd = cachedInputUsd;
  }
  return result;
}

function parseUsdString(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// Fuzzy suggestions for unknown / missing slugs
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Return up to `limit` candidates most similar to `target`, best match first.
 * Combines a substring bonus with inverse Levenshtein distance — simple, but
 * good enough for "did you mean" suggestions on model slugs/aliases.
 */
export function findCloseMatches(target: string, candidates: readonly string[], limit = 3): string[] {
  const targetLower = target.toLowerCase();
  const scored = candidates
    .map((candidate) => ({ candidate, score: similarityScore(targetLower, candidate.toLowerCase()) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.candidate);
  return scored;
}

function similarityScore(a: string, b: string): number {
  if (a === b) return 1000;
  const substringBonus = b.includes(a) || a.includes(b) ? 100 : 0;
  const distance = levenshtein(a, b);
  const maxLen = Math.max(a.length, b.length, 1);
  const closeness = 1 - distance / maxLen; // in [-inf, 1], typically [0, 1]
  return substringBonus + closeness * 50;
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp: number[][] = [];
  for (let i = 0; i <= m; i++) {
    dp.push(new Array<number>(n + 1).fill(0));
  }
  for (let i = 0; i <= m; i++) dp[i]![0] = i;
  for (let j = 0; j <= n; j++) dp[0]![j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(
        dp[i - 1]![j]! + 1, // deletion
        dp[i]![j - 1]! + 1, // insertion
        dp[i - 1]![j - 1]! + cost, // substitution
      );
    }
  }
  return dp[m]![n]!;
}
