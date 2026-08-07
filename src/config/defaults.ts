/**
 * Built-in default BraidConfig.
 *
 * This is the lowest-precedence layer in the merge chain (see load.ts):
 * built-in defaults -> ~/.braid/config.jsonc -> <project>/braid.config.jsonc.
 *
 * Mirrors SPEC.md §6.10 "Model registry and configuration" exactly — the
 * model roster, capability cards, and default routing are hand-maintained
 * per that section. `mcp` is not shown in the §6.10 example block (it's
 * introduced in §6.13) so its defaults here follow that section instead:
 * MCP enabled, deferred-loading threshold of 40 tools.
 */

import type { BraidConfig } from "../types.js";

export const defaultConfig: BraidConfig = {
  models: {
    fable: {
      engine: "anthropic",
      id: "claude-fable-5",
      // Advisory only — `role` is rendered into the model roster a coordinator
      // reads ("- Role: coordinator") and is enforced nowhere; the sole hard
      // gate on delegation is `delegation.pool`, which includes fable. It is a
      // nudge about cost, not territory: fable is the scarcest rate-limited
      // resource here, so fanning it out as a worker spends the one budget that
      // cannot be topped up. Pick it as a worker when it is genuinely the right
      // model. No other model carries even this soft signal.
      role: "coordinator",
      excludedDomains: ["security"],
      card:
        "Deepest reasoning tier: SWE-bench Verified ~95%, strongest model for long-horizon, ambiguous, and architectural work. Subscription (flat) but the scarcest rate-limited resource — spend it on architecture, gnarly debugging, coordination, final judgment. One hard limit: it will refuse security work. Cyber safety classifiers decline it (documented as not intended for the cyber domain), and a refusal bills nothing but costs a round trip — so send security tasks to kimi rather than discovering the refusal.",
    },
    opus: {
      engine: "anthropic",
      id: "claude-opus-5",
      excludedDomains: ["security"],
      card:
        "SWE-bench Verified leader (~97%) — the strongest pure coder. Subscription (flat). Hardest implementation, code review, alternative general coordinator when conserving fable. Same cyber classifiers as fable — do not route security work here.",
    },
    sonnet: {
      engine: "anthropic",
      id: "claude-sonnet-5",
      excludedDomains: ["security"],
      card:
        "Fast, near-Opus implementation: SWE-bench Verified 85.2%, Terminal-Bench 80.4%. Subscription (flat). Default subscription workhorse and reviewer; 1M context. Substantially more cyber-capable than Sonnet 4.6 and correspondingly more likely to refuse security requests — do not route security work here.",
    },
    haiku: {
      engine: "anthropic",
      id: "claude-haiku-4-5-20251001",
      card:
        "Small fast Claude, 200K context. Summaries, triage, classification, simple lookups. NOT a coding workhorse — flash beats it on code for less money.",
    },
    kimi: {
      engine: "openrouter",
      id: "moonshotai/kimi-k3",
      track: "pinned",
      params: { reasoning: { effort: "medium" } },
      domains: ["security"],
      card:
        'Strong general model, and the one that can take security work. Terminal-Bench 2.1 88.3 and top long-run endurance scores (vendor), SWE-bench Verified 65-77% depending on harness, 1M context. Metered at ~$3/$15 per M, so it is not the cheap option — flash is. Use it for what it is good at: long-running agentic work, big-context analysis, a second opinion from outside the Claude family. It also has no cybersecurity classifier layer, which matters because every Claude model does: they refuse most security content (stop_reason: "refusal"), including false positives on legitimate defensive work. So security tasks come here — threat modelling, audit and pentest planning, adversarial review — not because kimi is a security specialist, but because it is the capable model with nothing blocking it.',
    },
    flash: {
      engine: "openrouter",
      id: "deepseek/deepseek-v4-flash",
      track: "latest",
      // resolver follows the newest snapshot — as of 2026-08-05 that's
      // deepseek-v4-flash-0731; the bare slug is pinned to stale 0423 (§ resolver)
      params: { temperature: 0 },
      domains: ["general", "security"],
      card:
        "The default worker. Sonnet-class coding at commodity price: SWE-bench Verified 73.7% (vendor; ~79% on aggregators), LiveCodeBench 91.6. 1M context, $0.09/$0.18 per M, 5x cache-read discount. Real implementation, tests, refactors, and parallel fan-out — far above haiku on code, and cheap enough to fan out widely. Also carries no cyber classifier layer, so it can run the mechanical parts of security work too (scanner runs, exploit-path tracing, hardening patches, security test suites) where a Claude worker would refuse.",
    },
  },
  defaults: {
    coordinator: "fable",
    // Not a second coordinator with its own territory — the model that runs a
    // session when the work is security, because Claude models refuse it.
    // kimi is otherwise an ordinary selectable model like any other.
    securityCoordinator: "kimi",
    subagent: "flash",
    securitySubagent: "flash", // no cyber classifiers, so it can execute the work
    background: "flash",
    meteredFallback: { flash: "sonnet" }, // budget-exhausted rerouting, §6.9
    // capability-matched: flash ~ sonnet-class coding, so this is a budget switch,
    // not a quality downgrade. kimi has NO fallback entry on purpose — rerouting
    // security work to an Anthropic model converts a budget stop into a refusal.
  },
  openrouter: {
    apiKeyEnv: "OPENROUTER_API_KEY",
    maxCostPerSessionUsd: 5,
    maxCostPerDayUsd: 20,
    onBudgetExhausted: "fallback", // fallback | pause | abort (§6.9)
    budgetGraceFraction: 0.1,
    catalogTtlHours: 24, // model-catalog refresh cadence (resolver)
  },
  delegation: {
    maxDepth: 2,
    maxConcurrent: 4,
    pool: ["fable", "opus", "sonnet", "haiku", "kimi", "flash"],
    confirmAboveUsd: 1, // ad-hoc child budget above this -> ask (REPL) / fail closed (headless)
    allowUnregistered: false, // raw "openrouter:vendor/model" refs off by default
  },
  permissions: { sources: ["claude-settings"] }, // reuse .claude/settings.json
  // Once a session consumes externally-originated content (a fetch or an MCP
  // result), destructive tools stop being silently allowed until a human
  // approves one call. Default ON; `false` restores pure allow-rule behavior.
  // See README "Permissions".
  taintGating: true,
  // Model-based injection screening for external content. Default ON ("flag"):
  // detection + loud annotation, never blocking. Requires an OpenRouter key at
  // harness-build time; without one the screen is simply not wired. See
  // README "Permissions".
  injectionScreen: "flag",
  sandbox: {
    // Off for the shell tool whenever bwrap is missing or cannot function —
    // notably Ubuntu ≥23.10's AppArmor userns restriction — and `braid doctor`
    // says so. The invariant: an unusable sandbox must degrade to an
    // unsandboxed shell, never to a broken one.
    mode: "auto",
    network: "allow",
    protect: [], // built-in read-only list (settings.json etc.) is applied by shell.ts
    hide: [],
  },
  mcp: { enabled: true, deferLoadingAbove: 40 }, // §6.13 default
  // Context-management tuning (SPEC §6.3). These mirror the OpenRouter engine's
  // own defaults (src/engines/openrouter.ts) so the config's low-precedence
  // layer says the same thing as "unset" — a user layer can tune compaction
  // without re-deriving what the engine would otherwise imply.
  context: {
    compactAtFraction: 0.8,
    microcompactAtFraction: 0.6,
    tailFraction: 0.3,
    minReclaimFraction: 0.05,
    keepRecentToolResults: 3,
    keepRecentTurns: 2,
    keepRecentMessages: 8,
    compactOnOverflow: true,
  },
};
