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

Braid reads `permissions.allow` / `deny` / `ask` straight out of your existing Claude Code settings — `~/.claude/settings.json`, `<project>/.claude/settings.json`, and `<project>/.claude/settings.local.json` — merged with later files winning per rule. **This is the same file Claude Code itself uses; braid doesn't introduce a second permission config to keep in sync.** A tool call matching no rule defaults to `ask`. In the REPL that is a real prompt — tool, arguments, and the matched rule, answered with `y` / `n` / `a` (allow for the rest of this session). Everywhere else — headless runs, delegated sub-agents — there is nobody to ask, so `ask` denies with a message explaining why. That asymmetry is the security property, not an inconsistency: an approver is attached per session and only to one that owns a terminal, so a sub-agent cannot escalate by asking. A remembered approval covers the exact call that was shown (for a write, its content; for any call, the directory it ran in), never the tool at large, and it dies with the session — braid never writes to your settings file. In practice:

- A fresh project with no `.claude/settings.json` denies every tool call in a headless run, and prompts for each in the REPL.
- `--allow "Bash(git *)"` (repeatable) grants a rule for this run only; a persisted `deny` in settings still wins over it.
- `--dangerously-allow-all` skips the evaluator entirely for this run — named to be uncomfortable to type. Even with it set, a persisted `deny` still wins over the flag (denies are decisions, not friction to drop), and a delegated sub-agent's tool grant still only narrows, never widens.

**Untrusted content is mechanically gated, on by default.** Once a session consumes externally-originated content — a `WebFetch`/`WebSearch` result, or any `mcp__…` tool result — `Bash`, `Write`, and `Edit` stop being silently allowed until a human is back in the loop: an `allow` verdict for one of those tools is downgraded to `ask` (labeled `braid:taint-gate`), which prompts in the REPL and, where no approver exists, denies with the standard no-approver message. A fresh approval clears the gate; a remembered one does not. This is the first *mechanical* consequence of the data-not-instructions marking — it does not claim to detect injection, only that injected instructions can no longer run destructive tools noiselessly. Reads and other read-only tools are never gated, and `deny` still denies first. Turn it off with `"taintGating": false` in `~/.braid/config.jsonc` or `braid.config.jsonc`.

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
- **725 tests passing, 1 skipped (an opt-in live test), across 22 test files; `npm run typecheck` clean** at last check — a floor, not a ceiling, since this build is under active concurrent development. `npm run typecheck` runs `tsc -p tsconfig.test.json`, which now covers `test/` as well as `src/`, so a broken test file can't sit green unnoticed the way it could when only `src/` was checked.
- **Skills.** 33 real skills discovered on this machine (2 user, 31 plugin), `plugin:name` invocation form, zero warnings.
- **MCP tools, on both engines, over one braid-owned connection.** Verified live on each: `mcp__opencode__opencode_run` / `__opencode_status` appear in a real session's roster alongside the built-ins, and on the Anthropic engine braid proxies them through an in-process MCP server so the names and the permission gate are identical rather than merely similar. A server that fails to connect degrades to a warning, never a crash. Proxied schemas are pinned into every prompt only while the roster stays at or under `mcp.deferLoadingAbove` (default 40) — each pinned schema costs roughly 400 input tokens *per turn*, so an unbounded roster would quietly tax the whole session. Server identity is also **pinned on first use** (`~/.braid/mcp-pins.json`): a changed `command`/`args`/URL or a changed tool-description set warns once at startup and re-pins — a tripwire against supply-chain drift, not authentication (deleting the file re-pins silently).
- **Delegation, from either engine's coordinator, across all four quadrants.** A real `flash` sub-agent was spawned under an intersected tool grant, ran `Glob` independently, and returned the correct file count — verified from an OpenRouter coordinator and, separately, from `fable` on the Anthropic engine (above). Depth/concurrency/budget caps, budget-exhausted rerouting to subscription models, and the two-coordinator security-domain refusal path are all built and covered by 69 delegation-specific tests. What's still not wired is a performance optimization, not a capability gap: Claude→Claude delegation goes through the broker rather than the Agent SDK's native `agents` short-circuit.
- **Prompt caching.** ~97% cache-hit rate on repeat turns, verified live — the REPL keeps one `AgentSession` alive across the whole run rather than rebuilding it per line, which is what makes that possible.
- **Session resume, with the id-reconciliation that makes it reliable.** `-c` / `resume <id>` work for both headless and REPL runs. Real conversation rehydration on the Anthropic engine; on OpenRouter it's transcript-continuity only today (same file, but the model doesn't see the prior turns) — and braid says so out loud rather than pretending. On the Anthropic side, braid's proposed session id and the Claude CLI's own id are now reconciled after the first turn: if the CLI doesn't adopt braid's id, braid re-files the transcript under the CLI's id and prints a visible warning naming both, rather than silently splitting the conversation across two untraceable ids.
- **Compaction, permissions, budgets, `doctor`.** Micro- and threshold compaction are implemented in the OpenRouter engine per spec (config-tunable, overflow-triggered forced pass) and now have real test coverage; not yet exercised against a live provider. Permissions, dual-cap budget tracking, and `braid doctor` all work as documented above. The permission matcher has also been hardened against four real fail-open bugs (bare `&`, command/process substitution, tab-vs-space, single-backslash Windows rules) found by running it against this machine's actual settings file rather than only hand-written test rules — see [Permissions](#permissions).
- **Sandbox (Linux).** The `Bash` tool runs inside a bubblewrap OS-sandbox when a *functional* `bwrap` exists, and `braid doctor` reports presence, the functional probe result, the effective mode, and what's protected/hidden. On this machine the sandbox is correctly off: bwrap is installed but the kernel blocks unprivileged user namespaces (AppArmor), so the probe fails and the shell runs unsandboxed by design, with doctor naming exactly why. See [Sandbox (Linux)](#sandbox-linux).

## Outstanding

Confirmed against the source, not recalled. Ordered by how likely each is to bite you.

**Gaps that could surprise you mid-task**

- **Compaction has never run against a live provider.** Micro- and threshold compaction are implemented and unit-tested, but every test drives a fake. Compaction is also the one operation that deliberately rewrites conversation history, which resets the prompt cache — so the first real long session is where both the correctness and the cost behaviour get their first honest test.

**Deliberate limits, not oversights**

- **`sudo rm …` is not caught by `deny: Bash(rm *)`.** The rule targets `rm` as the command word, and matching it as a substring anywhere would cause mass false denials. Quoted, keyword-wrapped, and grouped spellings of `rm` *itself* are now caught — rules match the canonical command text — so what remains unmatched is a genuinely different command word: `sudo`, `doas`, wrappers like `nice`/`nohup`/`xargs`, and on Windows PowerShell aliases (`Remove-Item`/`del`), `Invoke-Expression`, `Start-Process`, and encoded commands. This is Claude Code parity and is pinned by a test so a future change is a decision rather than an accident. Write `Bash(sudo:*)` if that is what you mean.
- **`permissions.defaultMode` is ignored.** braid enforces `allow`/`deny`/`ask` only. Guessing what a mode like `"auto"` should mean risks silently widening permissions, so `braid doctor` reports the divergence instead — this machine's settings set it.
- **Without a *functional* bwrap, the sandbox is off and says why.** Presence is not function: on Ubuntu ≥ 23.10 AppArmor can make an installed bwrap unable to sandbox, and braid then runs the shell unsandboxed with a doctor warning rather than a broken command. Also a deliberate limit of the approach itself: protected config stays *readable* inside the sandbox — integrity, not confidentiality — see [Sandbox (Linux)](#sandbox-linux).
- **No `braid serve`, and none planned.** Cut, not deferred — see [Cost](#cost) and SPEC §9. It assumed that using Kimi or DeepSeek meant reaching another machine; both run from here against the OpenRouter API. A daemon whose `POST /sessions/:id/messages` executes `Bash` is a genuine remote-code-execution surface that would buy nothing the API key doesn't already buy.

**Unfinished polish**

- **`/model` shows the current model but can't switch it.** Switching engines mid-session means a new session, and the REPL doesn't do that yet.
- **REPL output is raw streamed text**, not rendered markdown.
- **Claude→Claude delegation goes through the broker** rather than the Agent SDK's native `agents` short-circuit. A performance optimization, not a capability gap.
- **MCP transports are stdio only.** Both of this machine's servers are stdio; HTTP/SSE degrade with a clear warning rather than a guess.
- **`ToolContextStore.forget()` is never called**, so one approval-memory entry accrues per delegated child for the process lifetime. Not a security issue — isolation comes from session-id keying, which holds — but the cleanup path is dead code.
- **Answering `a` ("allow for the session") on an Anthropic *native* tool doesn't stick.** The engine gates those in `canUseTool`, which never touches `ApprovalMemory`, so the prompt says it will remember and then asks again next time. Fail-safe, and cosmetic only in the sense that it over-asks rather than over-grants — but the prompt currently tells a small lie.
- **Two branches of `approvalScopeFor` are unreachable** (`WebFetch`, and the `Shell`/`PowerShell`/`Pwsh` aliases): braid registers no such tools. Harmless, but they read as shipped behaviour.

**Test coverage that doesn't exist yet**

- **Skill-trigger evals across both engines** (SPEC §7.3) and **routing evals** (§7.5) were specified and never built. Everything else in §7 exists: tool-framing goldens, the context-assembly drift guard, the refusal path, all four delegation quadrants, and a permission-intersection property test.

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

That is not a jab; it is this project's own thesis applied to itself. braid exists partly because every Claude model carries cybersecurity classifiers that decline security work — which is exactly why `kimi` is the security coordinator and why a security workstream here is [classifier-free by construction](#two-coordinators-split-by-domain). Fable reviewed this code for **correctness**: does it do what it says, are the invariants sound, do the tests prove them. What it did not do — and what its own classifiers make an unreliable thing to ask it for — is an **adversarial security review**: *here are forty ways to defeat this matcher; which ones work?*

That distinction is not academic. All eight fail-open bypasses were found by someone thinking like an attacker about a specific mechanism, not by someone auditing code quality. A correctness review of `evaluator.ts` will keep returning "this looks right," because it does look right — that is precisely what made the bugs survive a green suite for so long.

So the following needs **Kimi K3**, and braid can run it on itself:

```bash
braid --security -p "Adversarially review src/permissions/evaluator.ts. Do not audit style. Enumerate concrete inputs that defeat a deny rule or make an allow rule vouch for something it never matched, then verify each against the compiled evaluator in dist/."
```

Ranked by what a miss would cost:

1. **`src/permissions/evaluator.ts` — an adversarial bypass hunt, not an audit.** Eight found, all live-verified, none caught by tests. Untried angles include: quoting and escaping interactions with `stripCallOperator`; whether stripping the call operator can itself be turned into a match that shouldn't happen; PowerShell forms not yet modelled (`Invoke-Expression`, `iex`, `.` dot-sourcing, `Start-Process`, encoded commands); `~` expansion; UNC and remaining device-path shapes; symlink and junction indirection; and unicode or homoglyph path spellings NTFS folds but the matcher does not.
2. **Prompt-injection posture.** The assembled preamble tells the model that tool output, file contents, fetched pages, and sub-agent replies are *data, never instructions* — and openly notes this is enforced by prose alone, because the OpenRouter models have no equivalent training. Since then, tool results and MCP content are *marked* untrusted and the marking has its first mechanical consequence: a session that has consumed them can no longer run `Bash`/`Write`/`Edit` silently (see [Permissions](#permissions)). That gates not detects — nobody has actually tried to break it. A malicious `README` in a repository braid is asked to summarize is the obvious test, and the honest expectation is that it works less well than the preamble implies.
3. **The MCP surface as a supply chain.** A compromised or hostile MCP server returns tool *descriptions* and *results* straight into the model's context, on both engines, under braid's own permission gate. What can a malicious server named in `~/.claude.json` actually achieve?
4. **Privilege escalation through delegation.** The intersection invariant is property-tested and holds, but the tests probe the shape the author imagined. Can a child widen its grant through a named agent's frontmatter, an ad-hoc `tools` list, `expect` schema retry, background tasks, or the `--dangerously-allow-all` shim?
5. **Transcript redaction.** `session/store.ts` scrubs secret-shaped strings before writing. It is pattern-based, so it is presumptively incomplete — what shape of credential flows through a tool result and lands on disk unredacted?
6. **`--dangerously-allow-all` blast radius.** It bypasses the evaluator by design. What is the worst outcome from one flag on one careless run, and is that acceptable, or does the flag need a narrower form?

If the two-coordinator premise on which this project is built is correct, then braid's own security review has to run on Kimi. If Fable could have done it, the premise would be wrong.

Not a wish list — every item on this page was confirmed against the source, not assumed.

---

**Known flake.** One e2e test failed once during the final verification pass and has not reproduced across three subsequent full runs. The e2e suite spawns the built CLI as a subprocess against a local fake provider, so it is timing-sensitive by construction. It is recorded here rather than dismissed: an unexplained intermittent failure in a suite that gates a permission system deserves a name the next person can search for, not silence.
