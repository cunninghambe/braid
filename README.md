# braid

One coding harness for **Claude (Max subscription)** and **OpenRouter models**, with the same skills, knowledge, tools, permissions, and delegation across both.

The problem it solves: Claude Code, and OpenCode driving Kimi K3 / DeepSeek V4 Flash, are separate harnesses with separate skills, separate context, and separate delegation models. Braid runs both behind one brain.

See [SPEC.md](SPEC.md) for the full design.

## The one architectural constraint

A Max subscription can only be used through the sanctioned Claude Code / Agent SDK path — never raw API calls with extracted OAuth tokens. So braid is **two engines behind a shared runtime**, not one loop calling two APIs:

- **Anthropic engine** — wraps the Claude Agent SDK. Auth stays inside the `claude` client; braid never reads, stores, or forwards a token.
- **OpenRouter engine** — braid's own agentic loop over `/chat/completions`, authenticated with `OPENROUTER_API_KEY`.

Everything that makes it feel like one harness — tools, skills, CLAUDE.md/memory, permissions, MCP servers, the `Delegate` tool — sits above both engines and is read **in place** from your existing `~/.claude` and project `.claude` directories. Claude Code keeps working unchanged alongside it. (One honest asterisk on "both engines" right now: MCP servers and `Delegate` currently reach OpenRouter-engine sessions only — see [Status](#status).)

## Two coordinators, split by domain

Every Claude model ships cybersecurity classifiers that decline most security work (`stop_reason: "refusal"` — an HTTP 200 with empty content, not an error), and benign defensive work trips them as a false positive. That is a hard capability boundary no prompt crosses, so braid runs two peer coordinators:

| Domain | Coordinator | Worker |
|---|---|---|
| General engineering | `fable` | `flash`, `sonnet`, `opus` |
| Security | `kimi` | `flash` |

Neither Kimi K3 nor DeepSeek V4 Flash carries that classifier layer, so a security workstream is **end-to-end classifier-free by construction** — no Anthropic model appears at any depth. This changes which models run, never what the harness permits: the permission engine and your own authorization scope apply identically to every session.

## Requirements

- Node ≥ 20 (developed on 22)
- `claude` CLI logged in — for Anthropic-engine models
- `OPENROUTER_API_KEY` — for OpenRouter-engine models

Ripgrep is bundled (`@vscode/ripgrep`); no system `rg` needed.

## Install

```bash
npm install
npm run build
```

## Usage

```bash
braid                          # interactive REPL
braid -p "fix the failing test in auth.spec.ts"
braid -m flash -p "..."        # pick the coordinator model
braid --security -p "threat-model the auth flow"
braid --agent bulk-refactor -p "..."
braid -c | braid resume <id>   # continue / resume a session

braid models [--refresh] [--cards]
braid skills [list|show <name>]
braid usage [--session|--today|--month] [--by agent]
braid doctor                   # verify environment, auth, and config
```

Start with `braid doctor` — it checks Node, both auth paths, the bundled ripgrep, discovered skills, shared permission settings, and MCP servers, and explains anything missing.

## Permissions

Braid reads `permissions.allow` / `deny` / `ask` straight out of your existing Claude Code settings — `~/.claude/settings.json`, `<project>/.claude/settings.json`, and `<project>/.claude/settings.local.json` — merged with later files winning per rule. **This is the same file Claude Code itself uses; braid doesn't introduce a second permission config to keep in sync.** A tool call matching no rule defaults to `ask`, and there is no interactive approval loop yet (REPL or headless), so an unmatched call is denied with a message explaining why. In practice that means:

- A fresh project with no `.claude/settings.json` denies every tool call by default.
- `--allow "Bash(git *)"` (repeatable) grants a rule for this run only; a persisted `deny` in settings still wins over it.
- `--dangerously-allow-all` skips the evaluator entirely for this run — named to be uncomfortable to type. Even with it set, a delegated sub-agent's tool grant still only narrows, never widens.

The shell tool is named `Bash`, not `Shell` — deliberately, so `Bash(...)` rules already in your settings match it. It runs PowerShell on Windows and bash elsewhere; the name is about rule-matching, not which interpreter runs.

## Configuration

`~/.braid/config.jsonc`, overridden per-project by `braid.config.jsonc`. Model aliases carry a capability card that coordinators read when choosing a sub-agent, and a `track` controlling slug resolution:

```jsonc
{
  "models": {
    "flash": { "engine": "openrouter", "id": "deepseek/deepseek-v4-flash", "track": "latest" }
  },
  "openrouter": { "maxCostPerSessionUsd": 5, "maxCostPerDayUsd": 20 }
}
```

`track: "latest"` matters more than it looks: the bare slug `deepseek/deepseek-v4-flash` currently resolves to a stale April snapshot while `-0731` is current. Braid resolves slugs against the live OpenRouter catalog once per session and warns on drift.

Permissions, skills, agents, and MCP servers are **not** configured here — they are read from your existing Claude Code config so there is one place to maintain each.

## Cost

Subscription usage is flat-rate; OpenRouter usage is metered and capped. Every request lands in an append-only ledger (`~/.braid/usage/ledger.jsonl`) that powers the status line and `braid usage`. Hitting a cap doesn't kill the session — it reroutes metered delegations to capability-matched subscription models and annotates the tool result so the coordinator knows what actually ran.

Prompt caching is on by default and is worth real money in an agentic loop, where the whole conversation is re-sent every tool round-trip: cache reads are ~5× cheaper on Flash and ~10× on Kimi. This is why the assembled system context is a byte-stable prefix and message history is append-only.

## Status

Both engines run and answer real coding tasks through one pipeline. Delegation, skills, and MCP work — but currently only when the coordinator is on the OpenRouter engine; closing that for the Anthropic engine (below) is the highest-leverage thing left to build. This section reflects the actual code and a live run on this machine, not a plan. See [SPEC.md §9](SPEC.md#9-milestones) for the full milestone-by-milestone accounting.

**Verified, not just built.** The same prompt, run separately against this repository on each engine, both completed correctly:

```
flash (openrouter)  48 files  17162 in / 115 out / 16896 cached / $0.0001
fable (anthropic)   48 files  77570 in / 715 out / 38478 cached / subscription
```

`fable`'s usage carries no dollar figure on purpose — Anthropic usage is subscription-flat, and inventing a per-token price for it would corrupt the metered/subscription split the usage ledger depends on. A separate live check confirmed a real MCP tool call end to end: `braid -m flash --allow Glob -p "…"` resolved a drifted OpenRouter model slug, spawned the `opencode` MCP server, called `Glob`, and answered correctly (39 files, independently confirmed) for $0.0009 with 6976 tokens served from cache.

**What works today:**

- **Both engines, one pipeline.** Anthropic (via the Claude Agent SDK, subscription auth) and OpenRouter (braid's own SSE loop) run the same assembled system prompt, the same permission evaluator, and land in the same session-transcript/usage-ledger format.
- **409 tests, 13 suites, `tsc --noEmit` clean** at last check — a floor, not a ceiling: this build is under active concurrent development and the count moves during the day.
- **Skills.** 33 real skills discovered on this machine (2 user, 31 plugin), `plugin:name` invocation form, zero warnings.
- **MCP tools, for OpenRouter-engine sessions.** `mcp__opencode__opencode_run` / `__opencode_status` reach a real session's tool roster alongside the built-ins; a server that fails to connect (verified: the ssh-tunnelled `hetzner` server, unreachable at test time) degrades to a warning, never a crash.
- **Delegation, for OpenRouter-engine coordinators.** A real `flash` sub-agent was spawned under an intersected tool grant, ran `Glob` independently, and returned the correct file count. Depth/concurrency/budget caps, budget-exhausted rerouting to subscription models, and the two-coordinator security-domain refusal path are all built and covered by 69 delegation-specific tests.
- **Prompt caching.** ~97% cache-hit rate on repeat turns, verified live — the REPL keeps one `AgentSession` alive across the whole run rather than rebuilding it per line, which is what makes that possible.
- **Session resume.** `-c` / `resume <id>` work for both headless and REPL runs. Real conversation rehydration on the Anthropic engine; on OpenRouter it's transcript-continuity only today (same file, but the model doesn't see the prior turns) — and braid says so out loud rather than pretending.
- **Compaction, permissions, budgets, `doctor`.** Micro- and threshold compaction are implemented in the OpenRouter engine per spec (config-tunable, overflow-triggered forced pass) and now have real test coverage; not yet exercised against a live provider. Permissions, dual-cap budget tracking, and `braid doctor` all work as documented above.

**What's not done yet:**

- **The Anthropic engine can't delegate or reach MCP tools yet.** `Delegate` and the configured MCP servers reach an OpenRouter-engine session (`flash`, `kimi`) today, but not an Anthropic-engine one (`fable`, `opus`, `sonnet` — including the default coordinator). The SDK-side injection point for this exists and is typed; the composition root (`cli/wire.ts`) just doesn't populate it yet. Practically: `braid -p "…"` on the default coordinator gets Claude's own native tools and nothing braid-specific — no sub-agent fan-out to cheap OpenRouter workers, which is the project's headline pattern. Delegating *from* an OpenRouter coordinator to *any* engine already works, including to Claude — it's this one direction that's missing.
- **Background delegation (`Delegate(background: true)`) returns a task id nobody can redeem yet.** The broker can start a background child and later report its result (`awaitTask`, unit-tested), but no tool or REPL/CLI polling loop currently calls it — a background task starts and its result is currently unreachable in a real run.
- **No interactive permission prompts.** An unmatched tool call denies in the REPL exactly like it does headless; there's no "approve this once" prompt loop yet.
- **`/model` doesn't switch models** — it only shows the current one.
- **No `braid serve`** — the LAN-daemon milestone (M5) hasn't started.

Not a wish list — every item above was confirmed against the source, not assumed.
