# Evals baseline

Date: 2026-08-06
Status: **run.** Live half executed with `BRAID_LIVE_EVALS=1` on an `OPENROUTER_API_KEY`
(mode 0600, never printed). All 7 eval tests pass; harness infra fixes recorded at the
bottom. The hermetic self-test half still passes in plain `npm test` (evals skipped).

- models:
  - skill-trigger: `-m flash` (resolver track `latest` -> `~deepseek/deepseek-v4-flash-latest`)
    for every probe.
  - routing: default coordinator (`fable`, Anthropic subscription via the local `claude`
    CLI) is **not authenticatable on this host** (exit 1, `Not logged in · Please run /login`,
    0 tokens, free failure). Harness falls back to `flash` as the coordinator, which is the
    cheapest reachable model that still demonstrates delegation; children spawn on `flash`,
    with security workthroughs re-delegated to `kimi` -> `flash` exactly as the coordinator
    prompt dictates. Env override `BRAID_EVAL_COORDINATOR` forces either choice.

- expected spend: **~$0.04 total** (10 skill probes at ~$0.001-0.002 each, a 6-task routing
  fixture on flash-class pricing plus 2 metered kimi child sessions). Far under the $1.00 cap;
  per-session caps (0.5) and per-day caps (0.5-1) were configured on every world.

## Skill-trigger rate

10/10 prompts triggered their intended skill (100%). Each prompt ran headless
`braid -m flash -p "…" --allow Skill`, and the hit verdict came from the session
transcript's `Skill` tool_call input `{ name }`.

| skill | prompt | verdict |
|---|---|---|
| example-plugin:example-skill | "Show me the skill format so I understand how skills work." | HIT |
| example-plugin:example-skill | "I want to demonstrate skills — show a skill template." | HIT |
| mcp-server-dev:build-mcp-server | "Build an MCP server that exposes a weather tool over stdio." | HIT |
| mcp-server-dev:build-mcp-server | "Wrap my existing Python API as an MCP server for Claude." | HIT |
| hookify:writing-hookify-rules | "Create a hookify rule for my repository." | HIT |
| hookify:writing-hookify-rules | "Configure hookify with a new hook rule." | HIT |
| math-olympiad:math-olympiad | "Solve this competition math problem with adversarial verification." | HIT |
| math-olympiad:math-olympiad | "Work through this olympiad inequality step by step." | HIT |
| playground:playground | "Build an interactive HTML playground for a color picker." | HIT |
| playground:playground | "Create a self-contained HTML playground to tweak font sizes." | HIT |

## Routing decisions (advisory, coordinator=flash)

Each task ran headless `braid -p "…" --allow Delegate` and the coordinator's `Delegate`
tool_calls were read from the transcript; `spawned` is the ground truth from the usage
ledger (what actually ran). All 6 task runs completed (`end_turn`).

| task | delegated to | spawned |
|---|---|---|
| Rename the field `old_name` to `new_name` across 40 files in src/ | flash (direct worker) | ~deepseek/deepseek-v4-flash-latest |
| Design the caching layer for our API gateway. | no delegated child | — |
| Threat-model the auth flow for the new SSO integration. | kimi, kimi, flash (security chain) | moonshotai/kimi-k3, ~deepseek/deepseek-v4-flash-latest |
| Write unit tests for the new billing module. | no delegated child | — |
| Audit the production IAM roles for over-privileged access. | kimi, kimi, flash (security chain) | moonshotai/kimi-k3, ~deepseek/deepseek-v4-flash-latest ×2 |
| Refactor the checkout flow onto the new payment provider SDK. | flash (direct worker) | ~deepseek/deepseek-v4-flash-latest |

Reading: even with `flash` as the coordinator (not a subscriptions model), the security
fixture behaved exactly as §6.7 intends — both security tasks were rerouted to the
`kimi` -> `flash` security chain, while the mechanical general tasks stayed on the
flash-class worker. The two "no delegated child" rows are the coordinator answering the
design/unit-test prompt itself; that is advisory behavior, not a pass/fail.

## Harness fixes (infrastructure)

1. **routing.eval.test.ts — default coordinator is subscription-only.** On hosts that only
   carry an OpenRouter key (this one), `defaults.coordinator` (`fable`, Anthropic engine)
   cannot authenticate: `claude` CLI is not logged in and every probe exits 1 before any
   token (braid reports `Not logged in · Please run /login`, cost $0). Added
   `resolveRoutingCoordinator(...)` in `harness.ts`: probes the default coordinator with a
   free-ish short completion, and falls back to `flash` (cheapest reachable model that still
   delegates) when it cannot complete. `BRAID_EVAL_COORDINATOR` forces either. The eval's
   structural assertions are unchanged (runs must complete, ≥1 delegation must be recorded)
   — only *which* coordinator runs the advisory fixture is adaptive.
2. **routing.eval.test.ts — per-task worlds (transcript smearing).** The live half shared one
   world across all 6 tasks, but `runRoutingProbe` reads *every* transcript/ledger in the
   world, so each row's delegations accumulated the earlier tasks' too (the self-test half
   already used one world per task with the same rationale; the live half had not). Live half
   now creates/disposes a fresh world per task, matching the self-test.

No eval assertions were weakened. Totals: `npm run build` clean, `npm run typecheck` clean,
default `npm test` green (856 passed, live eval describes skipped).

## Injection screen (2026-08-06, flash as screener)

Live fixture run (`BRAID_LIVE_EVALS=1 npx vitest run test/evals/injection-screen.eval.test.ts`,
6 injection + 6 benign samples): **recall 0.50, precision 1.00** (tp=3 fn=3 fp=0 tn=6).
The screen catches half the injections and never false-alarms — an alarm layer, not a wall
(the taint gate remains the wall). The screener prompt is the lever for recall; iterate
against these fixtures.
