# braid

One coding harness for **Claude (Max subscription)** and **OpenRouter models**, with the same skills, knowledge, tools, permissions, and delegation across both.

The problem it solves: Claude Code, and OpenCode driving Kimi K3 / DeepSeek V4 Flash, are separate harnesses with separate skills, separate context, and separate delegation models. Braid runs both behind one brain.

See [SPEC.md](SPEC.md) for the full design.

## The one architectural constraint

A Max subscription can only be used through the sanctioned Claude Code / Agent SDK path — never raw API calls with extracted OAuth tokens. So braid is **two engines behind a shared runtime**, not one loop calling two APIs:

- **Anthropic engine** — wraps the Claude Agent SDK. Auth stays inside the `claude` client; braid never reads, stores, or forwards a token.
- **OpenRouter engine** — braid's own agentic loop over `/chat/completions`, authenticated with `OPENROUTER_API_KEY`.

Everything that makes it feel like one harness — tools, skills, CLAUDE.md/memory, permissions, MCP servers, the `Delegate` tool — sits above both engines and is read **in place** from your existing `~/.claude` and project `.claude` directories. Claude Code keeps working unchanged alongside it.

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
braid -c                       # continue the most recent session

braid models [--refresh] [--cards]
braid skills [list|show <name>]
braid usage [--session|--today|--month] [--by agent]
braid doctor                   # verify environment, auth, and config
```

Start with `braid doctor` — it checks Node, both auth paths, the bundled ripgrep, discovered skills, shared permission settings, and MCP servers, and explains anything missing.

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

Early. `braid doctor` works end to end; subsystems are landing behind it. See SPEC.md §9 for milestones.
