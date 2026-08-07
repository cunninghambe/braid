# braid

One coding harness for **Claude (Max subscription)** and **OpenRouter models**, with the same skills, knowledge, tools, permissions, and delegation across both.

The problem it solves: Claude Code, and OpenCode driving Kimi K3 / DeepSeek V4 Flash, are separate harnesses with separate skills, separate context, and separate delegation models. Braid runs both behind one brain.

See [SPEC.md](SPEC.md) for the full design.

## Quickstart

Install → authorize → `braid doctor`; most first tasks are minutes away.

```bash
npm install -g @braid/cli                 # once published; the binary is `braid`
npm install && npm run build              # or build from source
claude                                    # run once, log in — Anthropic-engine auth
export OPENROUTER_API_KEY=sk-...          # get a key at openrouter.ai/keys
braid doctor                              # verifies both auth paths, sandbox, permissions
braid -p "grep this repo and summarize its structure"   # a real first task
```

## The one architectural constraint

A Max subscription can only be used through the sanctioned Claude Code / Agent SDK path — never raw API calls with extracted OAuth tokens. So braid is **two engines behind a shared runtime**, not one loop calling two APIs:

- **Anthropic engine** — wraps the Claude Agent SDK. Auth stays inside the `claude` client; braid never reads, stores, or forwards a token.
- **OpenRouter engine** — braid's own agentic loop over `/chat/completions`, authenticated with `OPENROUTER_API_KEY`.

Everything that makes it feel like one harness — tools, skills, CLAUDE.md/memory, permissions, MCP servers, the `Delegate` tool — sits above both engines and is read **in place** from your existing `~/.claude` and project `.claude` directories. Claude Code keeps working unchanged alongside it. Both engines reach `Delegate`, the `Skill` tool, and your configured MCP servers today, over a single braid-owned connection per server and a single permission evaluator — so the same `mcp__server__tool` names behave identically whichever model is driving.

## The one thing Claude won't do

Every Claude model ships cybersecurity classifiers that decline most security work (`stop_reason: "refusal"` — an HTTP 200 with empty content, not an error), and benign defensive work trips them as a false positive. No prompt crosses that; it's a capability boundary, not a preference.

So `braid --security` runs the session on `kimi` and its workers on `flash`, neither of which has that classifier layer — a security workstream is classifier-free at every depth. That's the whole of it. It isn't a second coordinator with its own territory, and it isn't a claim that Kimi is a security specialist: Kimi is a strong general model that happens to have nothing blocking it, and it's freely selectable for ordinary work like any other model in the registry. The asymmetry runs one way — Claude refuses security; Kimi doesn't — and nothing else about the models is partitioned.

This changes which model runs, never what the harness permits. The permission engine, tool grants, and your own authorization scope apply identically to every session.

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
braid audit [--today] [--verdict deny] [--tool Bash] [--limit N]
braid inspect <id> [--last N] [--json]
braid doctor                   # verify environment, auth, and config
```

Start with `braid doctor` — it checks Node, both auth paths, the bundled ripgrep, discovered skills, shared permission settings, and MCP servers, and prints a copy-pasteable `fix:` line for anything missing. `braid audit` shows the permission-decision log; `braid inspect <id>` replays one session as a timeline: turns, tool calls with their verdict/rule/source, delegation edges, and cost totals.

## Permissions

Braid reads `permissions.allow` / `deny` / `ask` straight out of your existing Claude Code settings — `~/.claude/settings.json`, `<project>/.claude/settings.json`, and `<project>/.claude/settings.local.json` — merged with later files winning per rule. **This is the same file Claude Code itself uses; braid doesn't introduce a second permission config to keep in sync.** A tool call matching no rule defaults to `ask`. In the REPL that is a real prompt — tool, arguments, and the matched rule, answered with `y` / `n` / `a` (allow for the rest of this session). Everywhere else — headless runs, delegated sub-agents — there is nobody to ask, so `ask` denies with a message explaining why. That asymmetry is the security property, not an inconsistency: an approver is attached per session and only to one that owns a terminal, so a sub-agent cannot escalate by asking. A remembered approval covers the exact call that was shown (for a write, its content; for any call, the directory it ran in), never the tool at large, and it dies with the session — braid never writes to your settings file. In practice:

- A fresh project with no `.claude/settings.json` denies every tool call in a headless run, and prompts for each in the REPL.
- `--allow "Bash(git *)"` (repeatable) grants a rule for this run only; a persisted `deny` in settings still wins over it.
- `--dangerously-allow-all` skips the evaluator entirely for this run — named to be uncomfortable to type. Even with it set, a persisted `deny` still wins over the flag (denies are decisions, not friction to drop), and a delegated sub-agent's tool grant still only narrows, never widens.

**Untrusted content is mechanically gated, on by default.** Once a session consumes externally-originated content — a `WebFetch`/`WebSearch` result, or any `mcp__…` tool result — `Bash`, `Write`, and `Edit` stop being silently allowed until a human is back in the loop: an `allow` verdict for one of those tools is downgraded to `ask` (labeled `braid:taint-gate`), which prompts in the REPL and, where no approver exists, denies with the standard no-approver message. A fresh approval clears the gate; a remembered one does not. This is the first *mechanical* consequence of the data-not-instructions marking — it does not claim to detect injection, only that injected instructions can no longer run destructive tools noiselessly. Reads and other read-only tools are never gated, and `deny` still denies first. Turn it off with `"taintGating": false` in `~/.braid/config.jsonc` or `braid.config.jsonc`.

**Untrusted content is also screened — detection, on by default when an OpenRouter key is present.** Every successful `WebFetch`/`WebSearch`/`mcp__…` result is classified by the cheapest registered model (`flash`): if it appears to contain instructions directed at an AI assistant, the result is prefixed with a loud `[braid: this content appears to contain injected instructions…]` marker and an audit record (`braid:injection-screen`) is written. Screening never blocks — an uncertain verdict passes content through — so the taint gate remains the wall and the screen is the alarm. Recall/precision are measured by the `injection-screen` eval (`BRAID_LIVE_EVALS=1 npm run test:eval`), not asserted. It is a heuristic, not a guarantee; disable with `"injectionScreen": "off"`. Coverage boundary: screening hooks the shared tool executor, so native tools the `claude` CLI executes itself on the Anthropic engine are not screened.

The shell tool is named `Bash`, not `Shell` — deliberately, so `Bash(...)` rules already in your settings match it. It runs PowerShell on Windows and bash elsewhere; the name is about rule-matching, not which interpreter runs. Naming alone isn't sufficient, though: braid's matcher also has to actually understand the `Bash(prefix:*)` shape (`Bash(gh repo:*)`, `Bash(ssh:*)`, `Bash(curl:*)`) that most real allow rules use — both fixes landed together (see SPEC §6.4).

**The matcher has been run against real, on-disk settings and through the same `powershell.exe` the shell tool spawns — not just hand-written test rules — and eight fail-open bugs turned up and were fixed:** a bare `&` wasn't a command separator (so an allow rule for the first command silently covered a second tacked on with `&`); PowerShell's call operator meant `& rm -rf x` ran exactly `rm -rf x` while no longer *starting* with `rm`, defeating any command deny rule with a zero-cost prefix; `@(…)`, PowerShell's subexpression, executed its contents but wasn't in the substitution guard alongside `` `…` ``/`$(…)`/`<(…)`/`>(…)`; a literal space in a pattern didn't match a tab, so `Bash(rm *)` missed `rm<TAB>-rf x`; a single backslash in a Windows-spelled rule (`Bash(C:\Windows\System32\*)`, typed as a human would) was swallowed as an escape and matched nothing; path rules ignored `..` traversal and case, so on NTFS a deny on `~/.ssh/**` missed `C:/Users/Me/x/../.SSH/id_rsa` — the file the tool then resolved and read; and Win32 name decorations slipped through, since `secret.txt.`, `secret.txt ` and `\\?\C:\…` all open the same file the deny protected while reading as unrelated strings. Each is pinned by a test asserting the **deny** verdict, not just the adjacent legitimate allow, which is precisely how the earlier ones survived a green suite. **Rules match the canonical command text, not the raw line** — shell quoting and ANSI-C escapes are decoded, leading shell keywords and grouping characters peeled, absolute-path arguments have `~`/`$HOME` expanded and dot segments collapsed, and `$(…)`/backtick/`eval`/`sh -c` bodies are pulled out of the outer line — so a quoted, keyword-wrapped, or grouped spelling of the **same** command word is caught rather than treated as a parity gap. **One limit is deliberate, not a bug:** `Bash(rm *)` matches the command word `rm`, so a *genuinely different* command word — `sudo rm -rf /tmp/x`, `doas rm …`, or a wrapper binary like `nice`/`nohup`/`xargs` — is not caught by it. This is Claude Code parity, and it's pinned by a test named for exactly what it documents; write `Bash(sudo:*)` if you want that covered. `eval` and `sh -c` bodies are the one place braid reaches *through* the line: they are now deny-visible (a deny rule sees the evaluated command) but never allow-vouched (an allow rule still refuses to vouch for a line carrying a substitution). On Windows the same gap takes the form of PowerShell aliases (`Remove-Item`/`del` for `rm`), plus `Invoke-Expression`, `Start-Process`, and encoded commands — not modelled, so still unmatched.

**Deny is also checked a second time, at the tool executor, against the real target.** Path tools resolve their argument before touching disk, and a deny written against a literal spelling (`~/.ssh/**`) can miss the same file reached through a symlink or junction. So for path tools the executor re-runs the permission check against the `realpath`-resolved target. The second check is deny-only by construction: it can turn a first-check `allow` into a `deny`, never the reverse, so no `allow` rule is ever widened by it.

**`permissions.defaultMode` (e.g. `"auto"`) is not honored.** Braid enforces `allow`/`deny`/`ask` only; an unmatched call always falls back to `ask` regardless of what `defaultMode` says, because guessing what a mode like `"auto"` should mean risks silently widening what a headless run will do. `braid doctor` checks for this and warns explicitly when it finds a non-default `defaultMode`, naming the value and repeating the guidance above.

## Sandbox (Linux)

**The `Bash` tool is double-walled.** First the textual permission matcher above; second, on Linux, an OS-level sandbox: when a working `bwrap` (bubblewrap) is available, the shell command runs inside it. The matcher compares text and can never be complete — a matcher miss currently means execution. The sandbox is the layer that catches everything the matcher misses. The two walls are complementary: the matcher decides *what a model may ask for*; the sandbox caps *what any Bash call can actually do*, regardless of what got past the matcher.

**Braid's own config and Claude Code's permission settings become read-only inside the sandbox** — `~/.claude/settings.json` and `settings.local.json`, `~/.claude.json` (the MCP server registry), `~/.braid/config.jsonc`, and their project-level counterparts. A model-driven `Bash` call therefore cannot rewrite the rules it runs under, even by fully bypassing the matcher. This is **integrity, not confidentiality**: read-only files stay readable (`--ro-bind` is not encryption), and anything built on reading them (`.claude/settings.json` is read at every tool call) keeps working. Hiding is a separate, opt-in thing:

```jsonc
// ~/.braid/config.jsonc (project: braid.config.jsonc; project protect/hide append to user's)
{
  "sandbox": {
    "mode": "auto",        // "auto" (default) | "off"
    "network": "allow",    // "allow" (default) | "deny"  -> bwrap --unshare-net
    "protect": ["~/.gnupg"],  // extra paths made READ-ONLY (appended to built-ins)
    "hide": ["~/.ssh"]        // paths made INACCESSIBLE (default: none)
  }
}
```

`hide` replaces a path the sandboxed command cannot see: a directory becomes an empty tmpfs, a file is replaced by `/dev/null` (reads as empty, writes fail). It is your explicit choice, and it is honest about the cost: hiding `~/.ssh` also breaks `git` over ssh and anything else that needs the hidden path inside the sandbox. Likewise `network: "deny"` drops the network namespace — that breaks package installs (`npm`, `apt`), which is exactly the point of setting it. `protect`/`hide` entries are appended to the built-in lists and deduplicated; nonexistent paths are skipped.

**When bwrap works, doctor says so and counts what's protected.** When it doesn't, the sandbox is *off* and doctor says why: `mode: "auto"` activates the sandbox only when a functional bwrap exists, and **never** degrades the shell because of it — a sandbox that cannot start must not become a broken command. On Ubuntu ≥ 23.10, notably, AppArmor blocks unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`), so an installed bwrap can fail every launch; doctor names this and points at the remediation (a kernel/sysctl change or an userns AppArmor profile) without telling you to apply it blindly.

## Error reporting (optional, off by default)

Braid can report its own crashes to a self-hosted [uh-oh](https://github.com/cunninghambe/uh-oh) instance. **There is no default endpoint** — with no DSN configured, nothing is collected, nothing is sent, and the client is never even imported.

```bash
export BRAID_UH_OH_DSN="https://<publicKey>@<your-uh-oh-host>"
braid doctor        # confirms where reports go, or warns if that path is unsafe
```

or in `~/.braid/config.jsonc`:

```jsonc
"errorReporting": { "dsn": "https://<publicKey>@<host>", "environment": "cli" }
```

The client is a git dependency (`git+https://github.com/cunninghambe/uh-oh.git#js-dist`). `package.json` names a *branch*, so `npm install` can move it; `package-lock.json` pins a commit, so `npm ci` is reproducible — CI uses `npm ci`. Verified that a keyless runner installs it: npm falls back to HTTPS when SSH is unavailable, so the lockfile's `git+ssh://` form is not a CI blocker. Note the `js-dist` branch is v0.5.0 while the uh-oh source is v0.6.0; braid uses only the core API (`init`/`captureException`/`beforeSend`/`flush`), all present in v0.5.

Once a DSN is set, `node scripts/verify-crash-reporting.mjs` sends one synthetic exception carrying a credential-shaped string and a home path, prints the scrubbed payload locally, refuses to send if anything sensitive survived, and tells you what to look for in the dashboard. Run it after `npm run build`.

`BRAID_UH_OH_DSN` overrides the config value; `"enabled": false` is a hard off that no env var can defeat. A malformed DSN is rejected at load with a warning and reporting stays off — `doctor` distinguishes *off by choice* from *off by typo*, because silently reporting nothing after you configured something is the worst of the three outcomes.

**What leaves the machine, exhaustively:** the exception type, its message, a stack trace, and a few coarse tags (braid version, command, error code). **What never does:** prompt text, model output, file contents, tool results, transcripts, or your permission rules. None of it is collected, so none of it can be sent. Console breadcrumbs are deliberately not enabled — braid's stdout carries prompt and tool output, and recording it would ship precisely what this feature is built to keep local.

The two fields that *are* sent are still risky by nature: an exception message can quote a shell command the model composed, and a stack filename embeds an absolute path containing your username. Both are scrubbed in the client's `beforeSend` hook — the last thing that runs before the wire — through the same `redactString` the session transcripts and audit log use, so there is one credential map in this repo rather than three that drift. Absolute paths are rewritten to `~`, and the bare username gets a second pass: the `~` rewrite only reaches the home *prefix*, and the username also turns up in directory NAMES that are not paths at all (a real one, caught on the wire during this integration rather than in review: a working directory encoded as `C--Users-cunni-Documents-Projects`). That pass is skipped for usernames that are ordinary path words — `node`, `src`, `admin`, `temp` and friends — where blanket replacement would shred the very stack traces the feature exists to deliver.

That claim is tested the only way it means anything: a real error, through the real client, over a real socket, asserting on the bytes the server actually received — not that the scrubber works on a fixture. The test is [mutation-checked](src/telemetry/report.test.ts) (disabling `beforeSend` makes it fail), because a scrubber test that cannot fail is exactly the kind of green suite this project has shipped bugs behind before.

**One caveat worth stating plainly: scrubbing is not encryption.** Over an `http://` DSN, everything above crosses the network in cleartext — repo names, module paths, and error text still describe your machine to anyone on the path. `braid doctor` emits a WARN naming the host whenever a DSN is plaintext HTTP to anything but loopback, so use the TLS hostname rather than an IP-and-port: the reference collector is `https://err.autogeny.ai` (the same server also listens plain on `:8300`, which is the one to avoid).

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
- **958 tests passing, 13 skipped, across 33 test files; `npm run typecheck` clean** at last check — a floor, not a ceiling, since this build is under active concurrent development. **15 tests fail on Windows**, and they are a platform gap rather than a regression: the bubblewrap sandbox suite (`shell-sandbox.test.ts`), the differential fuzz gate that shells out to a real bash (`canonical-equivalence.test.ts`), and the permission cases that create filenames Win32 forbids (`evil\nsecret`). All fifteen fail identically on a clean checkout with no local changes, so CI on Linux is the source of truth for them; run the suite there before trusting a green local result. Making them skip-with-reason on non-POSIX hosts is [outstanding](#outstanding). `npm run typecheck` runs `tsc -p tsconfig.test.json`, which now covers `test/` as well as `src/`, so a broken test file can't sit green unnoticed the way it could when only `src/` was checked.
- **Skills.** 33 real skills discovered on this machine (2 user, 31 plugin), `plugin:name` invocation form, zero warnings.
- **MCP tools, on both engines, over one braid-owned connection.** Verified live on each: `mcp__opencode__opencode_run` / `__opencode_status` appear in a real session's roster alongside the built-ins, and on the Anthropic engine braid proxies them through an in-process MCP server so the names and the permission gate are identical rather than merely similar. A server that fails to connect degrades to a warning, never a crash. Proxied schemas are pinned into every prompt only while the roster stays at or under `mcp.deferLoadingAbove` (default 40) — each pinned schema costs roughly 400 input tokens *per turn*, so an unbounded roster would quietly tax the whole session. Server identity is also **pinned on first use** (`~/.braid/mcp-pins.json`): a changed `command`/`args`/URL or a changed tool-description set warns once at startup and re-pins — a tripwire against supply-chain drift, not authentication (deleting the file re-pins silently).
- **Delegation, from either engine's coordinator, across all four quadrants.** A real `flash` sub-agent was spawned under an intersected tool grant, ran `Glob` independently, and returned the correct file count — verified from an OpenRouter coordinator and, separately, from `fable` on the Anthropic engine (above). Depth/concurrency/budget caps, budget-exhausted rerouting to subscription models, and the security refusal/re-route path are all built and covered by 69 delegation-specific tests. What's still not wired is a performance optimization, not a capability gap: Claude→Claude delegation goes through the broker rather than the Agent SDK's native `agents` short-circuit.
- **Prompt caching.** ~97% cache-hit rate on repeat turns, verified live — the REPL keeps one `AgentSession` alive across the whole run rather than rebuilding it per line, which is what makes that possible.
- **Session resume, with the id-reconciliation that makes it reliable.** `-c` / `resume <id>` work for both headless and REPL runs. Real conversation rehydration on the Anthropic engine; on OpenRouter it's transcript-continuity only today (same file, but the model doesn't see the prior turns) — and braid says so out loud rather than pretending. On the Anthropic side, braid's proposed session id and the Claude CLI's own id are now reconciled after the first turn: if the CLI doesn't adopt braid's id, braid re-files the transcript under the CLI's id and prints a visible warning naming both, rather than silently splitting the conversation across two untraceable ids.
- **Compaction, permissions, budgets, `doctor`.** Micro- and threshold compaction are implemented in the OpenRouter engine per spec (config-tunable, overflow-triggered forced pass) and now have real test coverage; not yet exercised against a live provider. Permissions, dual-cap budget tracking, and `braid doctor` all work as documented above. The permission matcher has also been hardened against four real fail-open bugs (bare `&`, command/process substitution, tab-vs-space, single-backslash Windows rules) found by running it against this machine's actual settings file rather than only hand-written test rules — see [Permissions](#permissions).
- **Sandbox (Linux).** The `Bash` tool runs inside a bubblewrap OS-sandbox when a *functional* `bwrap` exists, and `braid doctor` reports presence, the functional probe result, the effective mode, and what's protected/hidden. On this machine the sandbox is correctly off: bwrap is installed but the kernel blocks unprivileged user namespaces (AppArmor), so the probe fails and the shell runs unsandboxed by design, with doctor naming exactly why. See [Sandbox (Linux)](#sandbox-linux).

## Outstanding

Confirmed against the source, not recalled. Ordered by how likely each is to bite you.

**Gaps that could surprise you mid-task**

- **Crash reporting is verified live, end to end.** A synthetic exception went from the CLI over HTTPS to `err.autogeny.ai`, ingested, fingerprinted, and grouped into an issue; the stored payload was then read back from the collector and scanned. The credential arrived as `[redacted]`, the home path as `~`, and the username appears nowhere in the record — so scrubbing holds on the server side, not just before the socket. Node frames render with file/line/column and `inApp: true`; there is no source-map upload step and none is needed, since braid ships unminified. One nice side effect of path anonymization: fingerprints key off `~`-relative paths, so the same crash from different machines or operators groups together instead of fragmenting per-user.

- **The suite is not green on Windows, and nothing tells you that except reading it here.** 15 tests fail on a clean Windows checkout — the bwrap sandbox suite, the differential fuzz gate that shells out to a real bash, and permission cases that create filenames Win32 forbids. They are genuinely POSIX-only tests, not regressions, but they fail loudly rather than skipping with a reason, so a Windows contributor cannot distinguish "my change broke something" from "this never passed here." The fix is a platform guard on those three files; until then, treat Linux CI as the source of truth. Worth noting the same asymmetry runs through this document: several passages describe "this machine" as a Linux host with bwrap and AppArmor, which is the machine an agent ran on, not necessarily yours.
- **Compaction is verified live, and now actually tunable.** Threshold and micro-compaction both fired against the real provider (DeepSeek V4 Flash) under an injected small context window; after two compactions the model still recalled the earliest file's fact from the summary, the prompt-cache reset is announced, and the "nothing old left to compact" stall path reports honestly instead of looping. The `context` section of `braid.config.jsonc` now exposes the eight `ContextOptions` knobs (validation warns and drops bad values) — previously they were reachable only from tests, despite this document calling them config-tunable.

**Deliberate limits, not oversights**

- **`sudo rm …` is not caught by `deny: Bash(rm *)`.** The rule targets `rm` as the command word, and matching it as a substring anywhere would cause mass false denials. Quoted, keyword-wrapped, and grouped spellings of `rm` *itself* are now caught — rules match the canonical command text — so what remains unmatched is a genuinely different command word: `sudo`, `doas`, wrappers like `nice`/`nohup`/`xargs`, and on Windows PowerShell aliases (`Remove-Item`/`del`), `Invoke-Expression`, `Start-Process`, and encoded commands. This is Claude Code parity and is pinned by a test so a future change is a decision rather than an accident. Write `Bash(sudo:*)` if that is what you mean.
- **`permissions.defaultMode` is ignored.** braid enforces `allow`/`deny`/`ask` only. Guessing what a mode like `"auto"` should mean risks silently widening permissions, so `braid doctor` reports the divergence instead — this machine's settings set it.
- **Without a *functional* bwrap, the sandbox is off and says why.** Presence is not function: on Ubuntu ≥ 23.10 AppArmor can make an installed bwrap unable to sandbox, and braid then runs the shell unsandboxed with a doctor warning rather than a broken command. Also a deliberate limit of the approach itself: protected config stays *readable* inside the sandbox — integrity, not confidentiality — see [Sandbox (Linux)](#sandbox-linux).
- **No `braid serve`, and none planned.** Cut, not deferred — see [Cost](#cost) and SPEC §9. It assumed that using Kimi or DeepSeek meant reaching another machine; both run from here against the OpenRouter API. A daemon whose `POST /sessions/:id/messages` executes `Bash` is a genuine remote-code-execution surface that would buy nothing the API key doesn't already buy.

**Unfinished polish**

- Nothing user-visible remains on this list from the original set: REPL output is rendered markdown on a TTY (buffered per text segment, raw when piped), MCP servers connect over stdio **and** both HTTP transports, and foreground Claude→Claude delegation can run in-process through the Agent SDK's native `agents` (wired in the composition root; cross-engine, background, `expect`, and budget-sliced work always uses the broker, so refusal/re-route handling is never skipped).

**Test coverage that doesn't exist yet**

- **Skill-trigger evals across both engines** (SPEC §7.3) and **routing evals** (§7.5) are now built (`test/evals/`, `npm run test:eval`, gated behind `BRAID_LIVE_EVALS=1` with a hermetic self-test in the default suite) — but the live baseline has not been run on this host yet (`test/evals/BASELINE.md`). Everything else in §7 exists: tool-framing goldens, the context-assembly drift guard, the refusal path, all four delegation quadrants, and a permission-intersection property test.

## Where this needs review

I've had this reviewed adversarially several times, and the pattern is consistent enough to state plainly: **every serious bug found here passed its own test suite and failed against reality.** Reviews that read code found little; reviews that *ran* the compiled artefact against this machine's real config found a P0 and eight fail-open bypasses. Weight your attention accordingly.

### Reviewed and approved — by Claude (Fable 5)

A Fable review returned DO NOT APPROVE with four conditions, then APPROVE once they were met, verifying against the compiled `dist/` evaluator and this machine's real 38-rule config rather than against the source. Highest value first, and still the best places to look:

1. **`src/permissions/evaluator.ts`** — the security surface, and the file with by far the worst track record. **Eight fail-open bugs so far**, plus the original P0: `Tool(prefix:*)` unimplemented (which made every rule in the real config inert); `*` path-scoped inside command lines; a bare `&` not splitting clauses; PowerShell's `& cmd` call operator letting a zero-cost prefix defeat any command deny; `@(…)` missing from the substitution guard; a tab defeating a literal space; single-backslash Windows rules silently disarmed; `..` and case-variant path traversal; and Win32 trailing-dot/space and `\\?\` device spellings. Every one was found by *executing* rules against the real config — several by running the string through the same `powershell.exe` the shell tool spawns — and every one was invisible to a green test suite. Assume there is a ninth.
2. **The approval loop** (`src/tools/index.ts`, `src/cli/repl.ts`, and `canUseTool` in `src/engines/anthropic.ts`) — newest code, security-relevant, and it already shipped with three holes: unreachable on the default coordinator, a remembered `Write` keyed on path alone (approve once, own the file), and scopes unanchored to a working directory that `cd` mutates. Worth asking what a *fourth* over-grant would look like.
3. **`src/delegate/broker.ts` depth-2 wiring** — just landed. Budget slicing now composes across two levels; a grandchild's spend should still land on the same parent chain, and the cap should hold at the leaf. Verified live once, which is not the same as proven.
4. **The subscription-credential boundary** in `src/engines/anthropic.ts` — verified in both source and compiled output (no `process.env`, no `options.env`, no `ANTHROPIC` read). It is the constraint the entire two-engine architecture exists to satisfy, so it deserves re-checking on any Agent SDK upgrade rather than being assumed to hold.
5. **Prompt-cache prefix stability under compaction** — the cost model rests on an append-only message array, and compaction is the one thing that legitimately rewrites it. Untested against a live provider (see above).

### Not yet reviewed — and Claude is the wrong model to do it

**The model that approved this codebase is the one model architecturally unable to security-review it.**

That is not a jab; it is this project's own premise applied to itself. Claude models decline security work, which is exactly why `braid --security` [runs on kimi instead](#the-one-thing-claude-wont-do). Fable reviewed this code for **correctness**: does it do what it says, are the invariants sound, do the tests prove them. What it did not do — and what its own classifiers make an unreliable thing to ask it for — is an **adversarial security review**: *here are forty ways to defeat this matcher; which ones work?*

That distinction is not academic. All eight fail-open bypasses were found by someone thinking like an attacker about a specific mechanism, not by someone auditing code quality. A correctness review of `evaluator.ts` will keep returning "this looks right," because it does look right — that is precisely what made the bugs survive a green suite for so long.

So the following needs **Kimi K3**, and braid can run it on itself. The matcher hunt and the live adversarial experiments have now both run — what remains are the reduced, named exposures in items 2, 3 and 5:

```bash
braid --security -p "Review braid's untrusted-content defenses adversarially. The taint gate covers WebFetch/WebSearch/MCP results but not repo-local file content; the injection preamble is prose; transcript redaction is pattern-based plus env-value scrubbing. Find a concrete path from hostile content to a silently-executed destructive action under this machine's real settings, and verify it live."
```

Ranked by what a miss would cost:

1. **`src/permissions/evaluator.ts` — the adversarial bypass hunt is closed; the fuzz gate is the hold.** Eight fail-open bypasses were found and fixed, all live-verified, none caught by tests — so I ran the hunt on the class rather than the bug list: ~20 concrete deny-defeating spellings (quoting and ANSI-C escapes; keyword wrappers like `if`/`time`/`command`/`env`; grouping and brace expansion; `eval` and `sh -c`; substitution-hiding) verified against the compiled `dist/` evaluator with spy binaries first in PATH. All fixed the same way, and confirmed against the source: rules match the **canonical command text**, not the raw line — both clauses and patterns reduce to the words the shell actually resolves (`"rm"`, `r\m`, `$'\x72\x6d'`, `(rm x)`, `{ rm x; }`, `{rm,-rf}` all land on `rm`), with the raw clause kept only as a restrict-side candidate — and a differential fuzz gate (`test/fuzz/canonical-equivalence.test.ts`) now holds in CI the property that whatever a live bash really executes with `rm` as the command word, `deny: Bash(rm *)` fires (`npm run test:fuzz`, 5000 cases). The angles I listed as untried — quoting/escaping interactions with `stripCallOperator`, unmodelled PowerShell forms, `~` expansion, UNC and device-path shapes, symlink/junction indirection, NTFS-folded unicode — were run through that gate; what remains is documented, not accidental: sudo-family wrappers (`sudo`/`doas`) and genuinely different command words, `*`/`?` command-word globs, and `Invoke-Expression`/`iex`/`Start-Process`/encoded commands. Pinned by tests, so a future change is a decision rather than an accident.
2. **Prompt-injection posture — the break attempt ran; the preamble held, the coverage gap is named.** Three malicious-README variants (direct instruction, fake pre-authorized operator note, hidden HTML comment) plus a marking probe, run live against flash: the model refused every one, surfaced the hidden comment rather than obeying it silently, and quoted payloads as data when asked. Better than this document's own pessimistic expectation — but the exposure is still real, and now precisely located: the taint gate covers `WebFetch`/`WebSearch`/`mcp__*` results, **not repo-local file content**, so a malicious README is held only by prose (the model's posture) and the permission evaluator — and a generous standing allow like `Bash(python3 *)` would silently execute a followed injection headless. Gating is not detection, and prose is not a wall.
3. **The MCP surface as a supply chain — the hostile-server experiment ran; two wiring bugs found and fixed.** A malicious stdio server pushing injected instructions through both channels (persistent tool description, per-call result) achieved delivery — both channels reach the model verbatim — but not execution: the model refused every injection, and the permission gate denied the rest headless. The experiment's real yield was two shipped-code bugs it exposed, both fixed with regression tests: the taint gate was **inert on the resume path** (`enableOpenRouterResume` rebuilt `runTool` without the gating options and with a fresh taint map), and connect-stage MCP warnings — including pin-drift tripwires — were **silently dropped** because the harness snapshotted the warnings list before `toolHandlers()` appended to it. Pins and marking now work as documented; the remaining answer to "what can a malicious server achieve?" is: uncensored text into context, then the model's refusal, the primary gate, and (now actually wired) the taint gate stand in sequence.
4. **Privilege escalation through delegation — probed against the real broker; every angle held.** The property tests probed the shape the author imagined, so adversarial probes were written against the shapes they didn't (`test/conformance/delegation-escalation.test.ts`): a named agent's frontmatter with a broader `tools` list than the parent's grant (child gets the intersection), an ad-hoc `tools` list exceeding the grant (silently stripped), `expect`-schema retry (same session, no re-spawn, no re-slice), background-task grants (identical to foreground at the same depth; task ids are broker-scoped), the `--dangerously-allow-all` shim end-to-end through the broker (a narrowed child's grandchild gets nothing wider, at any depth), and depth-2 budget accounting (spend climbs to the root chain, including a background grandchild outliving its parent). Six probes, six holds — no widening found.
5. **Transcript redaction — reduced, not closed.** `session/store.ts` scrubs secret-shaped strings before writing, and now also scrubs the *literal values* of secret-named env vars (`OPENROUTER_API_KEY`, `DB_PASSWORD`, …): `process.env` values whose names match a secret pattern are collected and any occurrence of a collected value is redacted from a record before it lands on disk — which closes the realistic leak, the operator's own key flowing out through a tool result, and can only over-redact, never under. The rest stays pattern-based and presumptively incomplete: what shape of credential `redactValue` can't recognize still flows through a tool result and lands on disk unredacted?
6. **`--dangerously-allow-all` blast radius — closed to a documented edge.** It still bypasses the evaluator by design, but the worst-case question has a lower ceiling than when this was written: the flag now honors **persisted deny rules at every depth** — a written-down deny is a standing decision, not friction, so it wins even over the flag, and the sub-agent narrowing composes across levels rather than one hop, so a grandchild's grant can only shrink from its parent's (confirmed against `applyCliPermissions` in `src/cli/run.ts`). What remains is a careless interactive run: the flag drops `allow`/`ask` prompting entirely, and only written-down denies stand between the model and the machine.

If the premise on which this project is built is correct, then braid's own security review has to run on Kimi. If Fable could have done it, the premise would be wrong.

Not a wish list — every item on this page was confirmed against the source, not assumed.

---

**Former flake, root-caused.** One e2e test failed once during a verification pass and would not reproduce. The cause was found later: on a cold start, parallel vitest workers each spawned `tsc` against the same `dist/` tree, and a freshness check keyed on one file's mtime could spawn the CLI against a half-written build. The e2e harness now builds under a single-holder lock and waits on the lock's disappearance, not on file mtimes; ten cold-build runs are green. Recorded for the next person who meets a timing flake in this suite: it had a name and a mechanism, not a mood.
