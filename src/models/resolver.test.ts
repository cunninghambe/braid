import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defaultConfig } from "../config/defaults.js";
import type { BraidConfig } from "../types.js";
import { createRegistry } from "./registry.js";
import {
  findCloseMatches,
  loadCatalog,
  parsePricing,
  readCatalogCache,
  resolveTrack,
  writeCatalogCache,
  type OpenRouterModelInfo,
} from "./resolver.js";

/**
 * Synthetic catalog matching the exact scenario SPEC.md §6.10 calls out as the reason
 * `track: "latest"` exists: the bare slug is a stale April snapshot, `-0731` is the
 * current dated snapshot, and a rolling `~...-latest` alias also exists.
 */
const SAMPLE_CATALOG: OpenRouterModelInfo[] = [
  {
    id: "deepseek/deepseek-v4-flash", // stale bare slug (pinned to old snapshot upstream)
    context_length: 1_000_000,
    pricing: { prompt: "0.00000009", completion: "0.00000018", input_cache_read: "0.000000018" },
  },
  {
    id: "deepseek/deepseek-v4-flash-0423", // older dated snapshot
    context_length: 1_000_000,
    pricing: { prompt: "0.00000009", completion: "0.00000018" },
  },
  {
    id: "deepseek/deepseek-v4-flash-0731", // current dated snapshot
    context_length: 1_000_000,
    pricing: { prompt: "0.00000009", completion: "0.00000018", input_cache_read: "0.000000018" },
  },
  {
    id: "~deepseek/deepseek-v4-flash-latest", // rolling alias for the family
    context_length: 1_000_000,
    pricing: { prompt: "0.00000009", completion: "0.00000018" },
  },
  {
    id: "moonshotai/kimi-k3",
    context_length: 1_000_000,
    pricing: { prompt: "0.000003", completion: "0.000015" },
  },
];

const CATALOG_IDS = SAMPLE_CATALOG.map((m) => m.id);

// ─────────────────────────────────────────────────────────────────────────────
// resolveTrack — the pinned/latest slug-resolution algorithm
// ─────────────────────────────────────────────────────────────────────────────

describe("resolveTrack", () => {
  it('"pinned" uses the configured id verbatim, regardless of catalog contents', () => {
    expect(resolveTrack("deepseek/deepseek-v4-flash", "pinned", CATALOG_IDS)).toEqual({
      id: "deepseek/deepseek-v4-flash",
      drifted: false,
    });
  });

  it('an unset track behaves exactly like "pinned"', () => {
    expect(resolveTrack("deepseek/deepseek-v4-flash", undefined, CATALOG_IDS)).toEqual({
      id: "deepseek/deepseek-v4-flash",
      drifted: false,
    });
  });

  it('"pinned" never moves even when the catalog has a newer snapshot and a rolling alias', () => {
    // Same fixture that makes "latest" drift below — pinned must ignore all of it.
    const r1 = resolveTrack("deepseek/deepseek-v4-flash", "pinned", CATALOG_IDS);
    const r2 = resolveTrack("deepseek/deepseek-v4-flash", "pinned", CATALOG_IDS);
    expect(r1).toEqual(r2);
    expect(r1.id).toBe("deepseek/deepseek-v4-flash");
  });

  it('"latest" prefers the rolling alias over any dated snapshot when one exists', () => {
    const r = resolveTrack("deepseek/deepseek-v4-flash", "latest", CATALOG_IDS);
    expect(r.id).toBe("~deepseek/deepseek-v4-flash-latest");
    expect(r.drifted).toBe(true);
  });

  it('"latest" falls back to the newest dated snapshot when there is no rolling alias', () => {
    const idsWithoutRollingAlias = CATALOG_IDS.filter((id) => !id.startsWith("~"));
    const r = resolveTrack("deepseek/deepseek-v4-flash", "latest", idsWithoutRollingAlias);
    expect(r.id).toBe("deepseek/deepseek-v4-flash-0731");
    expect(r.drifted).toBe(true);
  });

  it('"latest" does not pick the stale bare slug over a newer dated snapshot', () => {
    const idsWithoutRollingAlias = CATALOG_IDS.filter((id) => !id.startsWith("~"));
    const r = resolveTrack("deepseek/deepseek-v4-flash", "latest", idsWithoutRollingAlias);
    expect(r.id).not.toBe("deepseek/deepseek-v4-flash");
  });

  it('"latest" falls back to the configured id with a warning when nothing better is in the catalog', () => {
    const r = resolveTrack("deepseek/deepseek-v4-flash", "latest", ["moonshotai/kimi-k3"]);
    expect(r.id).toBe("deepseek/deepseek-v4-flash");
    expect(r.drifted).toBe(false);
    expect(r.warning).toBeDefined();
  });

  it("does not match a snapshot suffix belonging to a different/deeper slug", () => {
    const ids = ["deepseek/deepseek-v4-flash-pro-0731"]; // shares the prefix but is a different model
    const r = resolveTrack("deepseek/deepseek-v4-flash", "latest", ids);
    expect(r.id).toBe("deepseek/deepseek-v4-flash"); // no valid snapshot found -> fallback
    expect(r.warning).toBeDefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// parsePricing
// ─────────────────────────────────────────────────────────────────────────────

describe("parsePricing", () => {
  it("parses decimal USD-per-token strings with Number(), not per-million", () => {
    const pricing = parsePricing({
      prompt: "0.00000009",
      completion: "0.00000018",
      input_cache_read: "0.000000018",
    });
    expect(pricing).toEqual({
      promptUsd: 0.00000009,
      completionUsd: 0.00000018,
      cachedInputUsd: 0.000000018,
    });
  });

  it("omits cachedInputUsd when the provider doesn't price cache reads separately", () => {
    const pricing = parsePricing({ prompt: "0.000003", completion: "0.000015" });
    expect(pricing).toEqual({ promptUsd: 0.000003, completionUsd: 0.000015 });
    expect(pricing?.cachedInputUsd).toBeUndefined();
  });

  it("returns undefined when the pricing block is absent", () => {
    expect(parsePricing(undefined)).toBeUndefined();
  });

  it("returns undefined when prompt/completion are missing or unparseable", () => {
    expect(parsePricing({})).toBeUndefined();
    expect(parsePricing({ prompt: "not-a-number", completion: "0.1" })).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// findCloseMatches
// ─────────────────────────────────────────────────────────────────────────────

describe("findCloseMatches", () => {
  const aliases = ["fable", "opus", "sonnet", "haiku", "kimi", "flash"];

  it("suggests the intended alias for a typo", () => {
    expect(findCloseMatches("flassh", aliases)[0]).toBe("flash");
  });

  it("suggests via substring containment", () => {
    expect(findCloseMatches("deepseek/deepseek-v4-pro", ["deepseek/deepseek-v4-flash"])[0]).toBe(
      "deepseek/deepseek-v4-flash",
    );
  });

  it("returns an empty array when nothing is close", () => {
    expect(findCloseMatches("zzzzzzzzzzzzzzzzzz", aliases)).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Disk cache + TTL orchestration (mocked fetch, temp cache dir — no network)
// ─────────────────────────────────────────────────────────────────────────────

describe("loadCatalog", () => {
  let cacheDir: string;
  let cachePath: string;
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "braid-cache-"));
    cachePath = join(cacheDir, "openrouter-models.json");
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(cacheDir, { recursive: true, force: true });
  });

  it("fetches and writes the cache on a cold start (no cache file yet)", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: SAMPLE_CATALOG }), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await loadCatalog({ cachePath, ttlHours: 24 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.models).toEqual(SAMPLE_CATALOG);
    expect(result.warnings).toEqual([]);

    const cached = await readCatalogCache(cachePath);
    expect(cached?.models).toEqual(SAMPLE_CATALOG);
  });

  it("reuses a fresh cache within the TTL without calling fetch", async () => {
    const now = new Date("2026-08-05T12:00:00Z");
    await writeCatalogCache(cachePath, {
      fetchedAt: new Date(now.getTime() - 60_000).toISOString(), // 1 minute old
      models: SAMPLE_CATALOG,
    });
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await loadCatalog({ cachePath, ttlHours: 24, now });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.models).toEqual(SAMPLE_CATALOG);
  });

  it("refetches once the cache is older than catalogTtlHours", async () => {
    const now = new Date("2026-08-05T12:00:00Z");
    await writeCatalogCache(cachePath, {
      fetchedAt: new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString(), // 25h old, TTL is 24h
      models: [],
    });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: SAMPLE_CATALOG }), { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const result = await loadCatalog({ cachePath, ttlHours: 24, now });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.models).toEqual(SAMPLE_CATALOG);
  });

  it("serves the last-good cache and warns when the network fetch fails", async () => {
    const now = new Date("2026-08-05T12:00:00Z");
    const staleFetchedAt = new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString();
    await writeCatalogCache(cachePath, { fetchedAt: staleFetchedAt, models: SAMPLE_CATALOG });
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await loadCatalog({ cachePath, ttlHours: 24, now });

    expect(result.models).toEqual(SAMPLE_CATALOG);
    expect(result.warnings.some((w) => w.includes("network down"))).toBe(true);
  });

  it("degrades to an empty catalog with a warning when there is no cache and the network fails", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;

    const result = await loadCatalog({ cachePath, ttlHours: 24 });

    expect(result.models).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it("treats an HTTP error status as a fetch failure", async () => {
    globalThis.fetch = vi.fn(
      async () => new Response("server error", { status: 500, statusText: "Internal Server Error" }),
    ) as unknown as typeof fetch;

    const result = await loadCatalog({ cachePath, ttlHours: 24 });

    expect(result.models).toEqual([]);
    expect(result.warnings.some((w) => w.includes("500"))).toBe(true);
  });
});

describe("readCatalogCache", () => {
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "braid-cache-read-"));
  });

  afterEach(async () => {
    await rm(cacheDir, { recursive: true, force: true });
  });

  it("returns undefined for a missing file", async () => {
    expect(await readCatalogCache(join(cacheDir, "missing.json"))).toBeUndefined();
  });

  it("returns undefined for a corrupt cache file rather than throwing", async () => {
    const p = join(cacheDir, "corrupt.json");
    await writeFile(p, "{ not valid json", "utf8");
    expect(await readCatalogCache(p)).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// createRegistry — end-to-end: config -> catalog -> resolved models
// ─────────────────────────────────────────────────────────────────────────────

describe("createRegistry", () => {
  let cacheDir: string;
  let cachePath: string;
  const originalFetch = globalThis.fetch;

  function configWithModels(models: BraidConfig["models"], allowUnregistered = false): BraidConfig {
    return {
      ...defaultConfig,
      models,
      delegation: { ...defaultConfig.delegation, allowUnregistered },
    };
  }

  beforeEach(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), "braid-registry-"));
    cachePath = join(cacheDir, "openrouter-models.json");
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ data: SAMPLE_CATALOG }), { status: 200 })) as unknown as typeof fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(cacheDir, { recursive: true, force: true });
  });

  it("resolves a track:latest alias to the rolling alias and marks it drifted", async () => {
    const config = configWithModels({
      flash: { engine: "openrouter", id: "deepseek/deepseek-v4-flash", track: "latest" },
    });
    const registry = await createRegistry(config, { cachePath });

    const flash = registry.resolve("flash");
    expect(flash.id).toBe("~deepseek/deepseek-v4-flash-latest");
    expect(flash.configuredId).toBe("deepseek/deepseek-v4-flash");
    expect(flash.drifted).toBe(true);
    expect(flash.contextLength).toBe(1_000_000);
    expect(flash.pricing).toEqual({ promptUsd: 0.00000009, completionUsd: 0.00000018 });
    expect(registry.warnings.some((w) => w.includes("flash"))).toBe(true);
  });

  it("resolves a track:pinned alias verbatim and never marks it drifted", async () => {
    const config = configWithModels({
      kimi: { engine: "openrouter", id: "moonshotai/kimi-k3", track: "pinned" },
    });
    const registry = await createRegistry(config, { cachePath });

    const kimi = registry.resolve("kimi");
    expect(kimi.id).toBe("moonshotai/kimi-k3");
    expect(kimi.drifted).toBe(false);
    expect(kimi.pricing).toEqual({ promptUsd: 0.000003, completionUsd: 0.000015 });
  });

  it("bypasses the catalog for anthropic-engine models: no pricing, id used verbatim", async () => {
    const config = configWithModels({
      fable: { engine: "anthropic", id: "claude-fable-5" },
    });
    const registry = await createRegistry(config, { cachePath });

    const fable = registry.resolve("fable");
    expect(fable.id).toBe("claude-fable-5");
    expect(fable.pricing).toBeUndefined();
    expect(fable.drifted).toBe(false);
  });

  it("list() returns every registered alias resolved", async () => {
    const config = configWithModels({
      flash: { engine: "openrouter", id: "deepseek/deepseek-v4-flash", track: "latest" },
      kimi: { engine: "openrouter", id: "moonshotai/kimi-k3", track: "pinned" },
      fable: { engine: "anthropic", id: "claude-fable-5" },
    });
    const registry = await createRegistry(config, { cachePath });
    expect(registry.list().map((m) => m.alias).sort()).toEqual(["fable", "flash", "kimi"]);
  });

  it("throws a clear error with close-match suggestions for an unknown alias", async () => {
    const config = configWithModels({
      flash: { engine: "openrouter", id: "deepseek/deepseek-v4-flash", track: "latest" },
    });
    const registry = await createRegistry(config, { cachePath });

    expect(() => registry.resolve("flassh")).toThrow(/flash/);
  });

  it("rejects explicit refs when allowUnregistered is false", async () => {
    const config = configWithModels(
      { flash: { engine: "openrouter", id: "deepseek/deepseek-v4-flash", track: "latest" } },
      false,
    );
    const registry = await createRegistry(config, { cachePath });

    expect(() => registry.resolve("openrouter:deepseek/deepseek-v4-flash-0731")).toThrow(/allowUnregistered/);
  });

  it("resolves explicit refs when allowUnregistered is true, harvesting metadata when the id is in the catalog", async () => {
    const config = configWithModels({}, true);
    const registry = await createRegistry(config, { cachePath });

    const model = registry.resolve("openrouter:deepseek/deepseek-v4-flash-0731");
    expect(model.engine).toBe("openrouter");
    expect(model.id).toBe("deepseek/deepseek-v4-flash-0731");
    expect(model.pricing).toBeDefined();

    const anthropicModel = registry.resolve("anthropic:claude-opus-5");
    expect(anthropicModel.engine).toBe("anthropic");
    expect(anthropicModel.id).toBe("claude-opus-5");
    expect(anthropicModel.pricing).toBeUndefined();
  });

  it("degrades gracefully (unresolved, warned) when the catalog is totally unavailable", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;

    const config = configWithModels({
      flash: { engine: "openrouter", id: "deepseek/deepseek-v4-flash", track: "latest" },
    });
    const registry = await createRegistry(config, { cachePath });

    const flash = registry.resolve("flash");
    expect(flash.id).toBe("deepseek/deepseek-v4-flash"); // configured id, unresolved
    expect(flash.pricing).toBeUndefined();
    expect(flash.contextLength).toBeUndefined();
    expect(registry.warnings.length).toBeGreaterThan(0);
  });
});
