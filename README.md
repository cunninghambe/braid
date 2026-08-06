# braid

One coding harness for **Claude (Max subscription)** and **OpenRouter models**, with the same skills, knowledge, tools, permissions, and delegation across both.

The problem it solves: Claude Code, and OpenCode driving Kimi K3 / DeepSeek V4 Flash, are separate harnesses with separate skills, separate context, and separate delegation models. Braid runs both behind one brain.

See [SPEC.md](SPEC.md) for the full design.

## The one architectural constraint

A Max subscription can only be used through the sanctioned Claude Code / Agent SDK path — never raw API calls with extracted OAuth tokens. So braid is **two engines behind a shared runtime**, not one loop calling two APIs:

- **Anthropic engine** — wraps the Claude Agent SDK. Auth stays inside the `claude` client; braid never reads, stores, or forwards a token.
- **OpenRouter engine** — braid's own agentic loop over `/chat/completions`, authenticated with `OPENROUTER_API_KEY`.

Everything that makes it feel like one harness — tools, skills, CLAUDE.md/memory, permissions, MCP servers, the `Delegate` tool — sits above both engines and is read **in place** from your existing `~/.claude` and project `.claude` directories. Claude Code keeps working unchanged alongside it. Both engines reach `Delegate`, the `Skill` tool, and your configured MCP servers today, over a single braid-owned connection per server and a single permission evaluator — so the same `mcp__server__tool` names behave identically whichever model is driving.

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

The shell tool is named `Bash`, not `Shell` — deliberately, so `Bash(...)` rules already in your settings match it. It runs PowerShell on Windows and bash elsewhere; the name is about rule-matching, not which interpreter runs. Naming alone isn't sufficient, though: braid's matcher also has to actually understand the `Bash(prefix:*)` shape (`Bash(gh repo:*)`, `Bash(ssh:*)`, `Bash(curl:*)`) that most real allow rules use — both fixes landed together (see SPEC §6.4).

**The matcher has been run against real, on-disk settings, not just hand-written test rules, and four fail-open bugs turned up and were fixed:** a bare `&` wasn't treated as a command separator (letting an allow rule for the first command silently cover a second one tacked on with `&`); command/process substitution (`` `...` ``, `$(...)`, `<(...)`, `>(...)`) wasn't detected, so an allow rule could vouch for a nested command it never inspected; a literal space in a pattern didn't match a tab, so `Bash(rm *)` missed `rm<TAB>-rf x`; and a single backslash in a Windows-spelled rule (`Bash(C:\Windows\System32\*)`, typed exactly as a human would) was swallowed as an escape character and matched nothing. All four are fixed and each is pinned by a test in `permissions.test.ts`. **One limit is deliberate, not a bug:** `Bash(rm *)` matches the command word `rm`, so `sudo rm -rf /tmp/x` — a different command word — is not caught by it. This is Claude Code parity, and it's pinned by a test named for exactly what it documents; write `Bash(sudo:*)` if you want that covered.

**`permissions.defaultMode` (e.g. `"auto"`) is not honored.** Braid enforces `allow`/`deny`/`ask` only; an unmatched call always falls back to `ask` regardless of what `defaultMode` says, because guessing what a mode like `"auto"` should mean risks silently widening what a headless run will do. `braid doctor` checks for this and warns explicitly when it finds a non-default `defaultMode`, naming the value and repeating the guidance above.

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

Both engines run and answer real coding tasks through one pipeline, and delegation now reaches both — the default coordinator (`fable`, on the Anthropic engine) can fan work out to cheap OpenRouter workers, which was the previous blocker and is now closed. This section reflects the actual code and a live run on this machine, not a plan. See [SPEC.md §9](SPEC.md#9-milestones) for the full milestone-by-milestone accounting.

**Verified, not just built.** The same prompt, run separately against this repository on each engine, both completed correctly:

```
flash (openrouter)  48 files  17162 in / 115 out / 16896 cached / $0.0001
fable (anthropic)   48 files  77570 in / 715 out / 38478 cached / subscription
```

`fable`'s usage carries no dollar figure on purpose — Anthropic usage is subscription-flat, and inventing a per-token price for it would corrupt the metered/subscription split the usage ledger depends on. A separate live check confirmed a real MCP tool call end to end: `braid -m flash --allow Glob -p "…"` resolved a drifted OpenRouter model slug, spawned the `opencode` MCP server, called `Glob`, and answered correctly (39 files, independently confirmed) for $0.0009 with 6976 tokens served from cache. A further live run confirmed the Anthropic side of delegation directly: the default coordinator `fable` was seen with `Skill` and `mcp__braid__Delegate` in its tool roster, and `fable` successfully delegated to `flash` (OpenRouter), which ran `Glob` and returned the correct answer.

**What works today:**

- **Both engines, one pipeline.** Anthropic (via the Claude Agent SDK, subscription auth) and OpenRouter (braid's own SSE loop) run the same assembled system prompt, the same permission evaluator, and land in the same session-transcript/usage-ledger format.
- **676 tests passing, 1 skipped (an opt-in live test), across 22 test files; `npm run typecheck` clean** at last check — a floor, not a ceiling, since this build is under active concurrent development. `npm run typecheck` runs `tsc -p tsconfig.test.json`, which now covers `test/` as well as `src/`, so a broken test file can't sit green unnoticed the way it could when only `src/` was checked.
- **Skills.** 33 real skills discovered on this machine (2 user, 31 plugin), `plugin:name` invocation form, zero warnings.
- **MCP tools, on both engines, over one braid-owned connection.** Verified live on each: `mcp__opencode__opencode_run` / `__opencode_status` appear in a real session's roster alongside the built-ins, and on the Anthropic engine braid proxies them through an in-process MCP server so the names and the permission gate are identical rather than merely similar. A server that fails to connect degrades to a warning, never a crash. Proxied schemas are pinned into every prompt only while the roster stays at or under `mcp.deferLoadingAbove` (default 40) — each pinned schema costs roughly 400 input tokens *per turn*, so an unbounded roster would quietly tax the whole session.
- **Delegation, from either engine's coordinator, across all four quadrants.** A real `flash` sub-agent was spawned under an intersected tool grant, ran `Glob` independently, and returned the correct file count — verified from an OpenRouter coordinator and, separately, from `fable` on the Anthropic engine (above). Depth/concurrency/budget caps, budget-exhausted rerouting to subscription models, and the two-coordinator security-domain refusal path are all built and covered by 69 delegation-specific tests. What's still not wired is a performance optimization, not a capability gap: Claude→Claude delegation goes through the broker rather than the Agent SDK's native `agents` short-circuit.
- **Prompt caching.** ~97% cache-hit rate on repeat turns, verified live — the REPL keeps one `AgentSession` alive across the whole run rather than rebuilding it per line, which is what makes that possible.
- **Session resume, with the id-reconciliation that makes it reliable.** `-c` / `resume <id>` work for both headless and REPL runs. Real conversation rehydration on the Anthropic engine; on OpenRouter it's transcript-continuity only today (same file, but the model doesn't see the prior turns) — and braid says so out loud rather than pretending. On the Anthropic side, braid's proposed session id and the Claude CLI's own id are now reconciled after the first turn: if the CLI doesn't adopt braid's id, braid re-files the transcript under the CLI's id and prints a visible warning naming both, rather than silently splitting the conversation across two untraceable ids.
- **Compaction, permissions, budgets, `doctor`.** Micro- and threshold compaction are implemented in the OpenRouter engine per spec (config-tunable, overflow-triggered forced pass) and now have real test coverage; not yet exercised against a live provider. Permissions, dual-cap budget tracking, and `braid doctor` all work as documented above. The permission matcher has also been hardened against four real fail-open bugs (bare `&`, command/process substitution, tab-vs-space, single-backslash Windows rules) found by running it against this machine's actual settings file rather than only hand-written test rules — see [Permissions](#permissions).

**What's not done yet:**

- **Background delegation (`Delegate(background: true)`) returns a task id nobody can redeem yet.** The broker can start a background child and later report its result (`awaitTask`, unit-tested), but no tool or REPL/CLI polling loop currently calls it — a background task starts and its result is currently unreachable in a real run.
- **No interactive permission prompts.** An unmatched tool call denies in the REPL exactly like it does headless; there's no "approve this once" prompt loop yet.
- **`/model` doesn't switch models** — it only shows the current one.
- **`permissions.defaultMode` is not honored** — braid enforces `allow`/`deny`/`ask` only; `braid doctor` warns when your settings set one, since this machine's does (`"auto"`).
- **No `braid serve`, and none planned.** The LAN-daemon milestone was cut, not deferred: it assumed that using Kimi or DeepSeek meant reaching the other machine, and it doesn't — both run from here against the OpenRouter API, under the same skills, permissions, and budget accounting as the Anthropic models. A daemon whose `POST /sessions/:id/messages` executes `Bash` is a real remote-code-execution surface, and it would have bought nothing the API key doesn't already buy. Work that must genuinely happen *on* another box is already covered by that box's MCP server and ssh.

Not a wish list — every item above was confirmed against the source, not assumed.
