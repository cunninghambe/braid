/**
 * Model registry: alias -> ResolvedModel.
 *
 * `createRegistry` performs the one-time-per-session async warm-up (fetch/cache
 * the OpenRouter catalog, resolve every configured alias against it) and
 * returns a registry whose `resolve()` is synchronous from then on — a session
 * runs its whole life on the slug resolved at start (SPEC.md §6.10: "Resolution
 * is per-session, not per-request").
 */

import type { BraidConfig, EngineId, ModelConfigEntry, ResolvedModel } from "../types.js";
import {
  defaultCachePath,
  findCloseMatches,
  loadCatalog,
  parsePricing,
  resolveTrack,
  type OpenRouterModelInfo,
} from "./resolver.js";

export interface ModelRegistry {
  /**
   * Resolve a selector: a registered alias ("flash"), or — when
   * `config.delegation.allowUnregistered` is true — an explicit ref
   * ("openrouter:vendor/model", "anthropic:claude-x").
   * Throws a clear error (with close-match suggestions) for anything else.
   */
  resolve(selector: string): ResolvedModel;
  /** All registered (alias-backed) models, resolved. */
  list(): ResolvedModel[];
  /** Warnings accumulated during warm-up: catalog fallback, drift, missing slugs, etc. */
  readonly warnings: string[];
}

export interface CreateRegistryOptions {
  /** Override the on-disk catalog cache path. Defaults to ~/.braid/cache/openrouter-models.json. */
  cachePath?: string;
  /** Injectable clock for TTL checks, for tests. */
  now?: Date;
}

const EXPLICIT_REF_ENGINES: Record<string, EngineId> = {
  openrouter: "openrouter",
  anthropic: "anthropic",
};

export async function createRegistry(
  config: BraidConfig,
  options: CreateRegistryOptions = {},
): Promise<ModelRegistry> {
  const warnings: string[] = [];
  const aliasEntries = Object.entries(config.models);
  const needsCatalog =
    aliasEntries.some(([, entry]) => entry.engine === "openrouter") || config.delegation.allowUnregistered;

  let catalogModels: OpenRouterModelInfo[] = [];
  if (needsCatalog) {
    const cachePath = options.cachePath ?? defaultCachePath();
    const result = await loadCatalog({
      cachePath,
      ttlHours: config.openrouter.catalogTtlHours,
      now: options.now,
    });
    catalogModels = result.models;
    warnings.push(...result.warnings);
  }

  const catalogById = new Map(catalogModels.map((m) => [m.id, m] as const));
  const catalogIds = catalogModels.map((m) => m.id);

  const resolved = new Map<string, ResolvedModel>();
  for (const [alias, entry] of aliasEntries) {
    resolved.set(alias, resolveConfiguredEntry(alias, entry, catalogById, catalogIds, warnings));
  }

  const registeredAliases = [...resolved.keys()];

  function resolveExplicitRef(selector: string): ResolvedModel {
    if (!config.delegation.allowUnregistered) {
      throw new Error(
        `Unregistered model ref "${selector}" is not allowed (delegation.allowUnregistered is false). ` +
          `Add it to config.models, or set delegation.allowUnregistered: true to permit ad-hoc refs.`,
      );
    }
    const sep = selector.indexOf(":");
    const prefix = sep === -1 ? selector : selector.slice(0, sep);
    const engine = EXPLICIT_REF_ENGINES[prefix];
    if (sep === -1 || engine === undefined) {
      throw new Error(
        `Unrecognized model selector "${selector}": expected a registered alias, or an explicit ` +
          `ref of the form "openrouter:<vendor/model>" or "anthropic:<model-id>".`,
      );
    }
    const id = selector.slice(sep + 1);
    if (id.length === 0) {
      throw new Error(`Explicit model ref "${selector}" is missing a model id after "${prefix}:".`);
    }

    if (engine === "anthropic") {
      // Anthropic bypasses the OpenRouter catalog entirely: subscription flat-rate, no pricing.
      const model: ResolvedModel = {
        alias: selector,
        engine: "anthropic",
        id,
        configuredId: id,
        params: {},
        drifted: false,
      };
      return model;
    }

    const catalogEntry = catalogById.get(id);
    if (!catalogEntry) {
      const suggestions = findCloseMatches(id, catalogIds);
      const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      warnings.push(`[${selector}] explicit ref "${id}" not found in the OpenRouter catalog.${hint}`);
    }
    const model: ResolvedModel = {
      alias: selector,
      engine: "openrouter",
      id,
      configuredId: id,
      params: {},
      contextLength: catalogEntry?.context_length,
      pricing: parsePricing(catalogEntry?.pricing),
      drifted: false,
    };
    return model;
  }

  return {
    warnings,
    list(): ResolvedModel[] {
      return [...resolved.values()];
    },
    resolve(selector: string): ResolvedModel {
      const existing = resolved.get(selector);
      if (existing) return existing;

      if (selector.includes(":")) {
        return resolveExplicitRef(selector);
      }

      const suggestions = findCloseMatches(selector, registeredAliases);
      const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
      throw new Error(`Unknown model alias "${selector}".${hint}`);
    },
  };
}

function resolveConfiguredEntry(
  alias: string,
  entry: ModelConfigEntry,
  catalogById: Map<string, OpenRouterModelInfo>,
  catalogIds: string[],
  warnings: string[],
): ResolvedModel {
  const base: ResolvedModel = {
    alias,
    engine: entry.engine,
    id: entry.id,
    configuredId: entry.id,
    params: entry.params ?? {},
    card: entry.card,
    role: entry.role,
    domains: entry.domains,
    excludedDomains: entry.excludedDomains,
    drifted: false,
  };

  if (entry.engine === "anthropic") {
    // Anthropic-engine models bypass the OpenRouter catalog: resolve to the configured id
    // verbatim, no pricing (subscription is flat-rate).
    return base;
  }

  if (catalogIds.length === 0) {
    // Catalog totally unavailable (offline + no cache). Degrade to the configured id,
    // unresolved: no drift detection possible, no metadata to harvest.
    return base;
  }

  const { id, drifted, warning } = resolveTrack(entry.id, entry.track, catalogIds);
  if (warning) warnings.push(`[${alias}] ${warning}`);

  const catalogEntry = catalogById.get(id);
  if (!catalogEntry) {
    const suggestions = findCloseMatches(entry.id, catalogIds);
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    warnings.push(`[${alias}] resolved id "${id}" not found in the OpenRouter catalog.${hint}`);
    return { ...base, id, drifted };
  }

  const resolvedModel: ResolvedModel = {
    ...base,
    id,
    drifted,
    contextLength: catalogEntry.context_length,
    pricing: parsePricing(catalogEntry.pricing),
  };

  if (drifted) {
    warnings.push(`[${alias}] resolved "${entry.id}" -> "${id}" (track: ${entry.track ?? "pinned"})`);
  }

  return resolvedModel;
}
