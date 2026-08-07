# Braid — a single coding harness for Claude (subscription) + OpenRouter models

**Status:** Draft v0.8 · 2026-08-07 (v0.2: coordinator-driven dynamic sub-agent selection, §6.7 · v0.3: prompt caching on by default, live model resolver + verified slugs, §6.3/§6.10 · v0.4: benchmark-grounded capability cards, corrected fallback map, §6.10 · v0.5: Kimi K3 as security-domain coordinator/designer — Claude cyber classifiers make security work un-routable to Anthropic models, §6.7/§6.9/§6.10 · v0.6: build-verified status pass — milestone table reconciled against the actual code and a live run on this machine; four implementation decisions recorded (§6.4, §6.5, §6.7, §6.13); one real wiring gap found and documented, §6.2/§6.7/§9 · v0.7: docs-truth pass — the §6.2/§6.13 Anthropic-engine wiring gap is closed and verified live (§6.2/§9/Appendix A1); the §6.4 Bash-naming evidence was wrong and is corrected; permission fail-open fixes and the one deliberate remaining limit are documented (§6.5); `permissions.defaultMode` non-support is documented (§6.5); resume's session-id reconciliation is documented precisely (§6.8); milestone table and test counts reconciled against a live `npm run typecheck` + `npx vitest run` on this machine, §9 · v0.8: the security split is stated as one asymmetry rather than a two-coordinator architecture — `kimi` sets no `role`, sits in the ordinary worker pool, and is selectable for general work; the runtime preamble said the opposite and was steering coordinators away from it (§6.7); `role` is documented as advisory-only, since `delegation.pool` is the sole hard gate (§6.10))
**Working name:** `braid` (braiding multiple model "strands" into one harness). Rename freely; the CLI binary name is the only thing that cares.

---

## 1. Summary

Today you run three harnesses: Claude Code (Max subscription), and OpenCode on the LAN box driving Kimi K3 + DeepSeek V4 Flash — each with its own skills, context files, tool semantics, and delegation model. Braid replaces the split with **one CLI harness** that runs:

- **Anthropic models** through your existing Claude Code auth (Max subscription), via the Claude Agent SDK — the sanctioned path.
- **OpenRouter models** (Kimi K3, DeepSeek V4 Flash, anything else) through the OpenRouter API with your API key, via Braid's own agentic loop.

Both engines sit behind a **shared brain**: one tool runtime, one skills directory, one knowledge/memory layer, one permission model, one session store, and one delegation protocol. Any agent can delegate to a sub-agent on *either* engine — Claude coordinator with DeepSeek workers, Kimi coordinator with a Claude reviewer, whatever the task calls for.

## 2. Goals

1. **One CLI** (interactive REPL + headless print mode) for all models.
2. **Same skills** — a single skills directory with Claude Code-compatible `SKILL.md` format, discovered and triggered identically for every model.
3. **Same knowledge** — CLAUDE.md/AGENTS.md, the memory directory, and project context assembled identically for every model.
4. **Agent → sub-agent delegation** across engines, with agent definitions in the Claude Code `.claude/agents/*.md` format (extended with cross-engine model refs).
5. **Subscription-safe** — Anthropic usage flows only through the Claude Code CLI / Agent SDK; OpenRouter usage is metered with visible cost and hard caps.
6. **Windows-first, LAN-capable** — runs on your Win11 desktop; a headless `serve` mode can later replace the OpenCode box.

## 3. Non-goals (v1)

- Reproducing the full Claude Code TUI (plan mode, rich diffs, IDE integration). V1 is a good REPL + headless mode; polish comes later.
- Mid-session engine handoff (starting a session on Claude and continuing the *same* context window on DeepSeek). Delegation covers the practical need; true handoff is v2 (transcript replay).
- Being a general LLM gateway/proxy for other apps. Braid is a coding harness, not infrastructure.
- Fine-grained provider routing tricks (auto-picking the cheapest model per request). You pick models; Braid runs them.

## 4. Constraints and compliance

This section is load-bearing. Get it wrong and the whole project is a ToS violation.

1. **Anthropic subscription auth is never handled by Braid.** The Claude engine drives the locally installed `claude` CLI (directly or through the Agent SDK, which wraps it). Whatever auth that install has — Max subscription OAuth or an API key — stays inside Anthropic's own client. Braid never reads, stores, or forwards OAuth tokens, and never makes raw `api.anthropic.com` calls with subscription credentials.
2. **No cross-contamination of auth.** OpenRouter traffic goes to OpenRouter with the OpenRouter key. Anthropic traffic goes through the Claude client. There is no proxy that mixes them.
3. **Verify at build time** that Anthropic's current terms still permit Agent SDK / headless `claude -p` usage under a Pro/Max subscription (they have historically, but the policy has moved before). If that ever changes, the fallback is an Anthropic API key for the Claude engine — the architecture doesn't change, only the billing.
4. **OpenRouter spend is real money.** Per-session and per-day cost caps are mandatory features, not nice-to-haves.

## 5. Alternatives considered

### A. Router/proxy in front of Claude Code (the `claude-code-router` pattern)
Keep Claude Code as the only harness; put an Anthropic-protocol proxy behind `ANTHROPIC_BASE_URL`; pass Anthropic-bound requests through and translate OpenRouter-bound ones (Anthropic Messages ↔ OpenAI Chat Completions).

- **Pro:** zero rebuild — Claude Code's TUI, tools, skills, and Task delegation come for free; skills/knowledge are trivially "shared" because there's one harness.
- **Con:** forwarding subscription OAuth through a local proxy is exactly the ToS gray zone rule 4.1 avoids; the translation layer chases every Claude Code release (thinking blocks, `cache_control`, tool schema drift); non-Anthropic models run under a system prompt tuned for Claude; per-subagent model routing is limited to what Claude Code's `model:` frontmatter allows.

**Verdict:** rejected as the foundation, but it validated the market need and its Anthropic↔OpenAI translation code is worth reading. If you ever need a stopgap while Braid matures, this exists.

### B. Extend OpenCode
OpenCode already has multi-provider support and delegation.

- **Con:** no sanctioned path to Max subscription auth from inside OpenCode's loop; you'd be re-implementing the Claude engine as an embedded Claude Code anyway, and inheriting a large codebase you don't control for the part you care most about customizing (skills/knowledge parity).

**Verdict:** rejected. Braid can *replace* the OpenCode box instead (§6.11).

### C. Own harness with two engines behind a shared runtime — **chosen**
More build effort than A, but: clean compliance story, full control of skills/knowledge/delegation semantics, and the Claude side is mostly integration work (the Agent SDK already exposes agents, skills, hooks, MCP, permissions, resume).

## 6. Architecture

```
                       ┌─────────────────────────────────────────┐
                       │              braid CLI                  │
                       │   REPL (interactive) · print (headless) │
                       │   · serve (LAN daemon, later)           │
                       └───────────────┬─────────────────────────┘
                                       │
                       ┌───────────────▼─────────────────────────┐
                       │            Orchestrator                 │
                       │  session lifecycle · event stream ·     │
                       │  interrupts · cost meter · caps         │
                       └──────┬───────────────────────┬──────────┘
                              │                       │
              ┌───────────────▼───────┐   ┌───────────▼───────────────┐
              │   Anthropic Engine    │   │    OpenRouter Engine      │
              │  Claude Agent SDK /   │   │  own loop over            │
              │  claude -p stream-json│   │  /chat/completions (SSE)  │
              │  (subscription auth   │   │  (OPENROUTER_API_KEY)     │
              │   stays inside claude)│   │                           │
              └──────┬────────────────┘   └───────────┬───────────────┘
                     │  native tools +                │  full shared tool
                     │  injected MCP tools            │  runtime
              ┌──────▼────────────────────────────────▼───────────────┐
              │                    Shared brain                       │
              │  Tool runtime (Read/Write/Edit/Glob/Grep/Shell/…)     │
              │  Permission engine (.claude/settings.json rules)      │
              │  Skills loader (SKILL.md, progressive disclosure)     │
              │  Knowledge assembly (CLAUDE.md/AGENTS.md/memory)      │
              │  Agent registry (.claude/agents/*.md, extended)       │
              │  Delegation broker (cross-engine task spawning)       │
              │  Session store (JSONL transcripts, resume)            │
              └───────────────────────────────────────────────────────┘
```

**Language/runtime:** TypeScript on Node ≥ 20. Rationale: the Claude Agent SDK's first-class SDK is TS; OpenCode (whose delegation model you like) is TS, so its patterns port naturally; single binary distribution later via `bun build` or `pkg` if wanted. Python is viable but would mean driving the TS SDK's feature set through the thinner Python SDK.

### 6.1 Engine abstraction

Both engines implement one interface; everything above them is engine-agnostic.

```ts
type EngineId = "anthropic" | "openrouter";

interface Engine {
  id: EngineId;
  startSession(opts: SessionOpts): AgentSession;
}

interface SessionOpts {
  modelId: string;              // resolved from the model registry
  systemPrompt: AssembledContext; // §6.5 — identical assembly for both engines
  tools: ToolGrant[];           // which tools this session may use
  permissionCtx: PermissionCtx; // shared evaluator, §6.3
  cwd: string;
  resumeFrom?: SessionRef;
  depth: number;                // 0 = coordinator; >0 = sub-agent
  budget?: CostBudget;          // OpenRouter engine only (subscription is flat)
}

interface AgentSession {
  send(input: UserInput): AsyncIterable<AgentEvent>;
  interrupt(): Promise<void>;
  readonly ref: SessionRef;     // for resume + transcript lookup
}

type AgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }          // shown dimmed in REPL
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "tool_result"; id: string; output: unknown; isError: boolean }
  | { type: "usage"; tokensIn: number; tokensOut: number; costUsd?: number }
  | { type: "done"; result: TurnResult }
  | { type: "error"; error: HarnessError };
```

### 6.2 Anthropic engine

Wraps `@anthropic-ai/claude-agent-sdk` `query()` (which itself drives the bundled Claude Code CLI):

- **Auth:** inherited from the local `claude` install. Braid never touches it.
- **Tools:** Claude keeps its **native** tools (Read, Edit, Bash, Glob, Grep, …). Do not replace them — they're battle-tested and their semantics are the parity *reference* for the OpenRouter engine. Braid injects only what's missing via an **in-process MCP server**: the `delegate` tool (§6.7) and any Braid-specific tools.
- **Skills/knowledge:** loaded natively by pointing the SDK at the shared directories (`settingSources: ["user", "project"]` + `--add-dir` equivalents). No custom loader needed on this side.
- **Permissions:** `canUseTool` callback → shared permission evaluator (§6.3), so allow/deny behavior is byte-identical to the OpenRouter engine's.
- **Sub-agents on Claude models:** use the SDK's native `agents` option (it already implements Task-style delegation efficiently). Sub-agents on OpenRouter models go through the injected `delegate` tool instead.
- **Events:** the SDK's streamed messages map 1:1 onto `AgentEvent`. `interrupt()` maps to the SDK interrupt. `resumeFrom` maps to SDK session resume.
- **Fallback path:** if the SDK ever fights us, the engine degrades to spawning `claude -p --input-format stream-json --output-format stream-json --agents … --mcp-config …` directly — same protocol, fewer conveniences.

**Implementation status — the wiring gap this section used to describe is closed.** The engine accepts `deps.runTool` (the shared tool-execution entry point) and, on top of it, `deps.mcpServers`/`deps.agents` for cases that need to hand the SDK something more direct. The composition root (`cli/wire.ts`) still calls `createEngineRegistry` with `anthropicDeps: {}` — but `createEngineRegistry` (`src/engines/index.ts`) does not pass `anthropicDeps` straight through: it builds the Anthropic engine as `createAnthropicEngine({ runTool: deps.runTool, ...deps.anthropicDeps })`, so the harness's shared `runTool` is merged in even when `anthropicDeps` itself is empty. That one line is what makes injection real: `AnthropicSession.selectInjectedTools()` bails out with nothing injected only when `deps.runTool` is absent (`if (!this.deps.runTool) return injected;`), and after this wiring it is never absent.

The practical result: `cli/run.ts`'s `coordinatorSessionOpts` passes `harness.tools.map((t) => t.definition)` — built-ins + `Delegate` + any MCP tool handlers — as `SessionOpts.tools` for every coordinator, Anthropic or OpenRouter alike. On the Anthropic side, `Delegate` is not in `NATIVE_TOOL_NAMES`, so it gets injected through the in-process MCP server described above and reaches the model as `mcp__braid__Delegate`, with `toolAliases` mapping the bare `Delegate` name (what the system prompt calls it) onto the prefixed one. `Skill` *is* in `NATIVE_TOOL_NAMES`, so it is correctly left to the CLI's own preset rather than double-injected. MCP tools such as `mcp__opencode__opencode_run` are **proxied by braid**, not left to the CLI: `selectInjectedTools()` publishes each one through an in-process MCP server named after its origin server, so the model sees the identical `mcp__server__tool` name on both engines and every call passes through the same permission evaluator. An earlier revision of this section claimed the CLI connected them natively via `settingSources` and that braid deliberately skipped injecting a redundant copy — that was tested and is false: with `mcp.enabled: false`, every `mcp__opencode__*` and `mcp__hetzner__*` tool disappears from the Anthropic roster, proving braid's own registry is their source.

Verified two ways: `anthropic.test.ts`'s "registry wiring" suite includes a test named exactly for this — `"supplies the shared runTool to the Anthropic engine, so Delegate reaches Claude"` — asserting the SDK options carry an `mcp__braid__…` server and the `Delegate → mcp__braid__Delegate` alias; and a live run on this machine confirmed it end to end — the default coordinator `fable` was seen with `Skill` and `mcp__braid__Delegate` in its tool roster, and `fable` successfully delegated to `flash` (OpenRouter), which ran `Glob` and returned the correct answer. **The coordinator-delegates-to-OpenRouter-workers pattern that motivates this whole project now runs end to end from the default coordinator** — Appendix A1 is a description of real behavior, not a target.

**What's still not built, and was never claimed to be more than an optimization:** `deps.agents` (the SDK's native sub-agent option, meant to let Claude→Claude delegation short-circuit the broker) is still never populated by `wire.ts`. Claude→Claude delegation works — it goes through the same broker path every other quadrant does, which was always the documented fallback (§6.7, "Optimization (not yet built)") — it just doesn't yet take the shorter native-`agents` route. That is a performance nicety, not a functional gap.

### 6.3 OpenRouter engine

Braid's own agentic loop against `POST https://openrouter.ai/api/v1/chat/completions`:

- **Protocol:** OpenAI-compatible chat completions with streaming SSE, native function calling, and parallel tool calls. `usage: { include: true }` on every request for token/cost accounting; reconcile against `/api/v1/generation` when precision matters.
- **Loop:** assemble messages → stream response → execute tool calls through the shared tool runtime (permission-gated) → append results → repeat until no tool calls → emit `done`. AbortController wired to `interrupt()`.
- **Model config passthrough:** per-model `reasoning`, `temperature`, and provider routing preferences (`provider.order`, `allow_fallbacks`). All set in the model registry (§6.10), not hardcoded.
- **Prompt caching (on by default, M0).** Both target models price cache reads at a steep discount (measured 2026-08-05: DeepSeek V4 Flash $0.09/M input vs $0.018/M cached — 5×; Kimi K3 $3/M vs $0.30/M — 10×), and in an agentic loop the *entire prior conversation* is re-sent every tool round-trip, so cache hits dominate cost. Requirements:
  - **Cache-friendly prompt discipline:** the assembled system context (§6.5) is a byte-stable prefix for the whole session; tool definitions are serialized once, in fixed order; message history is append-only (compaction, which rewrites the head, resets the cache — accepted, it's rare). Any feature that would mutate the prefix mid-session (e.g. live-updating the model catalog inside an open session) is rejected on these grounds.
  - **Mechanism per provider:** DeepSeek and Moonshot do automatic prefix caching — discipline above is sufficient. For providers that need Anthropic-style explicit breakpoints, the engine inserts `cache_control` markers at the system/tools boundary and the tail of the conversation. Which mechanism applies is metadata in the model resolver's catalog, not code branches per model.
  - **Metering:** the cost meter reads cached-token counts from usage responses and reports savings (`session: $0.43 ($1.10 saved via cache)`), so a regression that silently breaks the stable prefix shows up as a visible cost jump.
- **Tool-call robustness:** K3 and V4 Flash have good but not Claude-grade function calling. Mitigations: strict JSON Schema on every tool, one automatic re-prompt on malformed calls ("your tool call failed validation: <error>. Retry."), and a per-turn cap on consecutive failures before surfacing to the user. No silent XML-parsing fallbacks — keep one calling convention.
- **Context management:** microcompaction first (truncate old tool *results*, keeping the call + a summary line), then threshold compaction at ~80% of the model's window: summarize the head of the conversation into a compact block, keep the last N turns verbatim. Full fidelity always remains in the on-disk transcript. **Built as specified**, including the overflow escalation this paragraph doesn't mention: if the provider reports a context-overflow error mid-turn, the engine forces one compaction pass and retries the request once rather than surfacing the error immediately. Every knob (`compactAtFraction` 0.8, `microcompactAtFraction` 0.6, verbatim-tail sizing, `minReclaimFraction`, `compactOnOverflow`) is configurable with the defaults this section describes, and both mechanisms emit a `notice` event so a cache-prefix reset is visible rather than a silent cost jump. **Caveat:** none of it is exercised by the current test suite — `openrouter.test.ts` has no compaction-path tests, and no live run has hit the threshold — so treat it as implemented-but-unverified, not implemented-and-proven, until it's exercised once (a fixture with a long enough transcript, or a live run against a small-context model).
- **Retries/failover:** exponential backoff on 429/5xx, with `Retry-After` honored when the provider sends it — built and tested. The "optional per-model fallback list (e.g. `flash → kimi`) for a failing request" this bullet originally proposed **does not exist** as engine-level retry/failover; what's actually built is a related but distinct mechanism at the *delegation broker* layer — `defaults.meteredFallback` reroutes a `Delegate` call to a capability-matched subscription model when the metered budget is exhausted (§6.9), not when a request errors out. A single in-flight OpenRouter request that keeps failing after backoff is exhausted still surfaces as an error today; it does not retry on a different model.

### 6.4 Shared tool runtime

One implementation, used directly by the OpenRouter engine and (selectively, via MCP) by the Anthropic engine. **Parity contract: Claude Code's native tool semantics are the spec.** Same names, same argument shapes, same output framing (line numbers on Read, match formatting on Grep, etc.) — so skills and agent prompts written against Claude Code work unmodified on every model.

V1 tool set:

| Tool | Notes |
|---|---|
| `Read` | line-numbered output, offset/limit, image passthrough for multimodal models |
| `Write` / `Edit` | Edit = exact-string replace with uniqueness check, `replace_all` |
| `Glob` / `Grep` | ripgrep-backed; same flags surface as Claude Code |
| `Bash` | PowerShell on Windows, bash where available; timeout, background mode; cwd persistence |
| `WebFetch` | fetch + readability extraction |
| `Skill` | loads a skill body on invocation (§6.6) |
| `Delegate` | spawns a sub-agent (§6.7) |
| `TodoWrite` | lightweight task list for long turns (optional but cheap, models are trained on it) |

Deferred to v2: WebSearch (OpenRouter `:online` variants partially cover it), NotebookEdit, MCP *client* support (§6.13 — v1.5 target).

**Build decision: the tool is named `Bash`, not `Shell`.** It runs PowerShell on Windows and bash elsewhere either way — the name was never a claim about which interpreter runs. It matters because the name is the identifier `.claude/settings.json` permission rules match against (§6.5). Read against the real file — `~/.claude/settings.local.json` on this machine — the count is right but the shape cited previously was invented: there are 38 `allow` rules and zero `deny`/`ask`, but **none** of them are written as `Bash(git *)` or `Bash(npm *)`. 17 of the 38 use the `Bash(prefix:*)` form instead: `Bash(gh repo:*)`, `Bash(gh auth:*)`, `Bash(ssh:*)`, `Bash(git clone:*)`, `Bash(powershell:*)`, `Bash(wsl:*)`, `Bash(curl:*)`, `Bash(docker exec openclaw-test:*)`, `Bash(docker rm:*)`, `Bash(docker run:*)`, `Bash(docker restart:*)`, `Bash(docker volume:*)`, and five `Bash(...ollama.exe...:*)` rules. The rest are bare tool names (`WebSearch`), `WebFetch(domain:...)` rules, exact-command globs (`Bash(wsl.exe -l -v)`), and three `PowerShell(...)` rules.

The decision the wrong evidence was defending still holds — a tool named `Shell` would leave every one of those 38 rules silently unmatched, discovered the hard way in the M0 build when a live `--allow Glob` run worked but the pre-existing `Bash(...)` allow rules did nothing — but there's a second, more load-bearing fact the earlier text missed: **the `Bash(prefix:*)` rules were themselves inert until the permission matcher (§6.5) learned `Tool(prefix:*)` syntax.** Naming the tool `Bash` alone would not have made this machine's real settings file work; it took both the name match *and* the prefix-rule matcher fix (§6.5) together to make "one permission config for both harnesses" true rather than aspirational. Neither fix alone was sufficient.

**Build decision: path tools get a deny-only second permission check against the real target.** The shared runtime resolves a path tool's argument (`confinePath` → `path.resolve`) before touching disk; a deny written against the literal spelling of a protected path can miss the same file reached through a symlink or junction. So after resolution the executor re-runs the permission check against the `realpath`-resolved target. It is deny-only by construction: the second check can turn a first-check `allow` into a `deny`, never the reverse, so it can tighten an evaluation but can never widen an `allow`.

### 6.5 Permission engine

One evaluator, two mount points:

- **Rule source:** the existing Claude Code format — `permissions.allow` / `deny` / `ask` arrays in `.claude/settings.json` (+ `settings.local.json`, + user-level). Braid parses the same files, so you maintain **one** permission config for both harnesses during migration and forever after.
- **Anthropic engine:** rules enforced natively by Claude Code *and* mirrored in the `canUseTool` callback (belt and suspenders; the callback is also where Braid-injected MCP tools get gated).
- **OpenRouter engine:** every tool call passes through the evaluator before execution. `ask` verdicts surface as an interactive prompt in the REPL, and as auto-deny (with a logged reason) in headless mode unless `--dangerously-allow-all` or a scoped `--allow` flag is set.
- Sub-agents inherit the coordinator's permission context intersected with their agent definition's `tools:` grant — a sub-agent can never do more than its parent could.

**Build decision: the evaluator now works against real settings, not just synthetic test rules — four fail-open bugs were found and closed.** Running the evaluator (`src/permissions/evaluator.ts`) against this machine's actual `~/.claude/settings.local.json` surfaced gaps a hand-written test suite hadn't: patterns that looked like they'd match but silently didn't, which for a `deny` rule means failing open. All four are now fixed and each is pinned by a dedicated test in `permissions.test.ts`:

- **A bare `&` was treated as part of the command rather than a separator.** `gh repo list & rm -rf /tmp/x` let an allow rule for `gh repo` vouch for a second command it never saw. Fixed by splitting on bare `&` too (with a carve-out for the PowerShell call-operator position, `& "C:\...\app.exe"`, where a leading `&` introduces a command rather than terminating one — since `/bin/bash -c` is what the Bash tool spawns off Windows).
- **Command substitution and process substitution weren't detected.** `` `...` ``, `$(...)`, and bash's `<(...)`/`>(...)` all run a nested command invisible to any rule; an `allow` rule matching the outer text was letting it vouch for a substituted command it never inspected. Fixed by `hasCommandSubstitution`: an `allow` rule now refuses to match a line containing any of these, forcing a fall-through to `ask`/deny instead of a false permit.
- **A literal space in a pattern didn't match a tab.** `Bash(rm *)` compiled to match a literal space, so `rm\t-rf x` (a tab instead of a space) bypassed a deny rule with a one-keystroke substitution. Fixed by compiling whitespace runs in command patterns to `\s+`.
- **A single backslash in a Windows-spelled rule was silently swallowed as an escape character.** `Bash(C:\Windows\System32\*)`, written exactly as a human would type it, tokenized to `C:WindowsSystem32*` and matched nothing — on a `deny` rule, that's a silent fail-open. Fixed by detecting Windows-path-shaped patterns (`WINDOWS_PATHY`) and treating `\` as a path separator rather than an escape in that case, so both the single- and doubled-backslash JSON spellings compile identically.

**Build decision: rules match the canonical command text, not the raw line.** A command subject is decoded before matching — shell quoting and ANSI-C escapes are resolved, leading shell keywords and grouping characters are peeled, `~`/`$HOME` are expanded and dot segments collapsed in absolute-path command arguments, trailing dots are folded in `WebFetch(domain:)` hosts, filenames containing newlines match, and redirect operators (`>&`, `&>`, `>|`) are no longer over-split into separate clauses. Substitution bodies — `$(…)`, backticks, `eval`, `sh -c` — are extracted and made deny-visible: a deny rule's predicate is checked against the evaluated command, so `eval "rm -rf x"` is caught by `Bash(rm *)`. An allow rule still refuses to vouch for a line carrying any substitution, unchanged.

**One limit is deliberate, not a bug, and is pinned the same way so a future change is a decision rather than an accident:** `Bash(rm *)` matches `rm` as the command word, so `sudo rm -rf /tmp/x` — a different command word — does not match it. Canonicalization is what makes this the right line to draw: quoted, keyword-wrapped, and grouped spellings of `rm` itself are now caught, so what remains unmatched is a genuinely different command word (`sudo`, `doas`, wrappers like `nice`/`nohup`/`xargs`, and on Windows PowerShell aliases such as `Remove-Item`/`del`, `Invoke-Expression`, `Start-Process`, and encoded commands). This is Claude Code parity (Claude Code's own permission matcher has the same behavior) and is documented in `permissions.test.ts` as `"documents the known limit: a command prefix defeats a deny rule"`. Anyone who wants `sudo rm` covered writes `Bash(sudo:*)` explicitly; braid does not infer it.

**`permissions.defaultMode` is not honored.** Claude Code's settings format supports a `permissions.defaultMode` key (this machine's `~/.claude/settings.json` sets it to `"auto"`); braid's evaluator has no concept of it and enforces `allow`/`deny`/`ask` only, with the unmatched-call fallback always `"ask"` regardless of what `defaultMode` says. This is a deliberate choice, not an oversight — guessing what a mode like `"auto"` should mean risks silently widening what a headless run is willing to do. `braid doctor` now surfaces this explicitly: when a settings file sets a `defaultMode` other than `"default"`, doctor emits a `warn`-level "permissions mode" check naming the value and stating plainly that braid does not honor it, with the same guidance this section gives (`--allow <rule>` or `--dangerously-allow-all` for that run).

**Build decision: `ask` prompts in the REPL and denies everywhere else, and that asymmetry is the security property.** The evaluator's fallback verdict for any call matching no rule is `"ask"` (hardcoded, no config knob). Whether that becomes a question or a refusal depends on whether anything can be asked: an approver is attached **per session**, and only the REPL — which owns a terminal — registers one. Headless runs, delegated sub-agents, and any future non-interactive caller keep `requestApproval === undefined`, so `ask` stays a deny for them. That is deliberate: it means a sub-agent cannot escalate by asking, because nobody is listening on its channel, and it holds by construction rather than by a mode flag someone must remember to set.

Two gates need the approver, not one. Tools that run through the shared runtime read `ToolContext.requestApproval`; the Anthropic engine additionally gates the Claude CLI's *native* tools in `canUseTool`, upstream of that runtime, and so reads `SessionOpts.requestApproval`. Wiring only the first left the prompt unreachable on the default coordinator — an Anthropic model — which is exactly the case the feature exists for.

**Build decision: externally-originated content carries a mechanical gate, not just a marking.** Tool results and MCP content are marked untrusted; the gate is the first consequence of that marking. When `taintGating` is on (default `true`, `~/.braid/config.jsonc` off-switch), a successful `WebFetch`/`WebSearch`/`mcp__…` call marks its session tainted, and while marked, an `allow` verdict for a destructive tool — `Bash`, `Write`, `Edit`, enumerated not inferred — is downgraded to `ask` labelled `braid:taint-gate` through the ordinary approval flow: REPL prompts, headless denies with the standard no-approver message that names the label. A *fresh* approval clears the taint (the operator re-engaged with what the session consumed); a remembered approval does not. `deny` still denies first, and read-only tools are never gated. It bounds what injected instructions can do silently; it does not detect injection.

**Build decision: the Bash tool is double-walled with an OS sandbox.** The matcher in this section compares canonicalized text, and textual matching can never be complete — a matcher miss currently means execution. On Linux, the shell tool now runs under bubblewrap (`bwrap`) when a functional copy exists: braid's own config and Claude Code's permission settings (the four `~/.claude/settings*.json` and `<project>/.claude/settings*.json` files, `~/.claude.json`, `~/.braid/config.jsonc`, `<project>/braid.config.jsonc`) are re-bound **read-only** over a writable-root bind (`--dev-bind / /` then `--ro-bind <p> <p>`), so even a fully bypassed matcher cannot let a model rewrite the rules it runs under. `sandbox.network: "deny"` adds `--unshare-net`; `sandbox.hide` makes chosen paths inaccessible (directory → empty tmpfs, file → `/dev/null` ro-bind). **Absence or a failed probe degrades to today's unsandboxed behavior and `braid doctor` says so** — an unusable sandbox must never become a broken shell, and it is specifically not enabled merely because `which bwrap` succeeds (Ubuntu ≥23.10's AppArmor userns restriction makes presence a poor proxy for function; the probe is `bwrap --ro-bind / / /bin/true`, run once per process). Ro-bind is integrity, not confidentiality: protected files stay readable, and hiding credentials is the user's explicit config choice because it breaks `git` over ssh and friends. Whether a sandboxed call can keep working is answered by the same `ask`/`allow`/`deny` rules above — the sandbox never prompts, it contains.

A remembered approval (`a` at the prompt) is scoped to the **concrete call that was displayed**, not the tool: a `Write` key includes a hash of the content, an `Edit` key its replacement, and every key is anchored to the working directory the call would run in — `Bash`'s `cd` mutates `ToolContext.cwd` mid-session, so an unanchored grant would follow the session into directories the human never saw. Memory lives in the session's `ToolContextStore` entry and dies with it; braid never writes to the user's `settings.json`. The practical upshot verified in the M0 build: a fresh project with no `.claude/settings.json` denies every tool call by default, which is why `--allow <rule>` (repeatable, e.g. `--allow "Bash(git *)"`) and `--dangerously-allow-all` exist — headless runs need one of them unless the project already has `allow` rules on disk. A persisted `deny` in settings still beats a session's `--allow`; `--dangerously-allow-all` is the one flag that skips the evaluator entirely, and even it still respects tool-grant intersection for sub-agents (a narrowed grant is a narrowed grant, allow-all or not).

### 6.6 Skills and knowledge (the "same brain" layer)

**Skills.** Claude Code's format is the standard: a directory of `<name>/SKILL.md` with YAML frontmatter (`name`, `description`, optional `allowed-tools`), plus resource files. Search path (later entries win on name collision):

```
~/.claude/skills/<name>/SKILL.md                       # user skills — shared as-is
~/.claude/plugins/marketplaces/**/plugins/<p>/skills/<name>/SKILL.md
~/.claude/plugins/marketplaces/**/external_plugins/<p>/skills/<name>/SKILL.md
                                                       # plugin skills, exposed as `<plugin>:<name>`
<project>/.claude/skills/<name>/SKILL.md               # project skills — shared as-is
~/.braid/skills/<name>/SKILL.md                        # braid-only additions, if ever needed
```

Verified against this machine (2026-08-05): two user skills (`discord-notify`, `opencode-delegate`) and several dozen plugin skills across the official marketplace. Plugin skills keep their `plugin:name` invocation form so `/productivity:memory-management` works identically in Braid; a bare `name` resolves to the unscoped skill when one exists, else to a unique plugin match.

- **Anthropic engine:** native discovery via the SDK. Zero custom code.
- **OpenRouter engine:** Braid's loader scans the same path, injects a compact index (name + description, one line each) into the system prompt, and exposes the `Skill` tool for progressive disclosure — invoke → full SKILL.md body (+ listed resources) enters context. Slash invocation (`/skill-name args`) in the REPL maps to the same mechanism.
- **Conformance:** a skill-trigger eval suite (§7) runs identical prompts through both engines and asserts the same skill fires.

**Knowledge.** Both engines get the same assembled context, in the same order:

```
1. Braid preamble           (harness identity, tool conventions, output rules)
2. Agent definition         (if running as a named agent)
3. Skills index             (names + descriptions only)
4. Model catalog            (delegation targets + capability cards, §6.7 —
                            coordinators only; omitted at depth ≥ maxDepth)
5. CLAUDE.md chain          (user-level → project root → cwd-relative, same
                            precedence as Claude Code; AGENTS.md honored too)
6. Memory index             (MEMORY.md from the shared memory directory)
7. Environment block        (cwd, platform, git state, date)
```

On the Anthropic side, items 3 and 5 are natively loaded while items 4 and 6 ride along via the injected preamble; on the OpenRouter side, Braid assembles all seven. The assembly module is one file with one output — snapshot-tested so the two engines can never silently drift.

### 6.7 Agent registry and delegation

**Agent definitions** reuse the Claude Code format, extended with cross-engine model references:

```markdown
---
name: bulk-refactor
description: Mechanical multi-file edits. Fast and cheap. Use for large
  find/replace-style changes where judgment isn't needed.
model: flash                      # registry alias → openrouter:deepseek/...
tools: Read, Grep, Glob, Edit, Shell(git *)
---
You perform mechanical refactors exactly as instructed. You do not redesign,
rename beyond the brief, or leave TODOs. Report every file you touched.
```

`model:` accepts a registry alias (`flash`, `kimi`, `sonnet`, `opus`), an explicit ref (`openrouter:deepseek/deepseek-v4-flash`, `anthropic:claude-sonnet-5`), or `inherit`. Discovery: `.claude/agents/` (project) then `~/.claude/agents/` (user) then `~/.braid/agents/` — same collision rule as skills.

**The `Delegate` tool** (exposed to every session, both engines):

```json
{
  "name": "Delegate",
  "input": {
    "agent":      "bulk-refactor",       // EITHER a named agent from the registry…
    "model":      "flash",               // …OR an ad-hoc sub-agent on any pool model
    "system":     "You are a test-writing specialist. You only add tests…",
                                          // optional (ad-hoc): coordinator-authored role
    "tools":      ["Read", "Grep", "Glob", "Write", "Shell"],
                                          // optional (ad-hoc): narrow the tool grant
    "prompt":     "…self-contained task…",
    "background": false,                  // true → returns task id, result arrives as event
    "expect":     { "type": "json_schema", "schema": { } },  // optional structured output
    "label":      "test-writer"           // optional: transcript/UI name for this child
  }
}
```

**Dynamic sub-agent selection (coordinator-driven).** Named agents encode *reusable* roles; the coordinator can also compose a team on the fly — pick the model, write the role, scope the tools — with no agent file:

- **Model catalog in context.** Every coordinator's system context (§6.5, item 4) includes one **capability card** per model in the delegation pool: alias, engine, strengths, cost tier, context window, and a one-line "reach for this when…". Cards come from the `card:` field in the model registry (§6.10) — you author them once, and every coordinator (Fable, Kimi, whoever is driving) sees the same routing table and can make an informed pick. At session start, each card is augmented with **live data from the model resolver** (§6.10): the currently-resolved slug, real per-token pricing, context window, and the remaining metered budget. The catalog is then frozen for the life of the session (cache discipline, §6.3); anything that changes mid-session — budget exhaustion, a model going unavailable — reaches the coordinator in-band as structured `Delegate` results (§6.9), never as a prefix rewrite.
- **Selection guidance** rides in the Braid preamble, not hardcoded logic. The economics are unusual — subscription models are flat-rate but rate-limited, metered models are pay-per-token — so routing weighs capability against *which budget it draws from*, not a simple quality ladder: `flash` is the default worker (Sonnet-class coding for pennies — implementation, tests, refactors, parallel fan-out); `sonnet` for subscription-flat implementation and review; `opus` for the hardest implementation and final review; `fable` for architecture, ambiguity, and long-horizon judgment. `kimi` is an ordinary member of the pool, reached on the same merits as any other — plus it is where security work has to go (below). Fan out parallel children for independent work items (capped by `maxConcurrent`). The coordinator decides — Braid never overrides its choice, only enforces the guardrails below.

**One capability gap, and which model covers it.** Every Anthropic model in the pool carries cybersecurity safety classifiers that decline most security content, returning `stop_reason: "refusal"` — a successful HTTP 200 with empty or partial content, *not* an error. Benign, authorized work (defensive tooling, vulnerability analysis, pentest planning) is documented to trip them as a false positive, and Fable is explicitly not intended for the cyber domain. No prompt crosses that.

So `--security` runs the session on `defaults.securityCoordinator` (`kimi`) with `defaults.securitySubagent` (`flash`) beneath it. Neither carries the classifier layer, so a security workstream is classifier-free at every depth.

**This is one asymmetry, not a symmetric partition.** It would be easy to read the two config keys as a two-coordinator architecture where each model owns a domain. It isn't, and building it that way would be worse:

- **`kimi` is not a security specialist and is not a second coordinator.** It is a strong general model — Terminal-Bench 2.1 88.3, 1M context — that happens to have nothing blocking it. It is freely selectable for ordinary work (`braid -m kimi`, or as a delegation target) exactly like any other registry entry, and sets no `role` at all. Earlier revisions of this spec said "peer coordinator" and "do NOT use as a general-purpose worker"; both were wrong, and the second was actively unhelpful — it fenced off a capable model for no reason.
- **`fable` is not "the general coordinator" either.** It is the default because it is the strongest reasoner available, and it has exactly one hard limit: it refuses security work. Everything else about the two models is unpartitioned.
- **`flash` needs no special casing.** It is the default worker; it also lacks the classifier layer, so it can execute security work too. A Kimi coordinator delegating to `flash` and a Fable coordinator delegating to `flash` use the identical broker path.

**Why the whole chain matters, not just the coordinator.** A refusal at *worker* depth is the more insidious failure: the coordinator's plan is sound, the child returns empty, and the loop can retry the same doomed delegation. Routing security children to `flash` removes the failure mode rather than handling it.
- **Domain routing changes which models run, never what is permitted.** The permission engine (§6.3), tool-grant intersection, and your own authorization scope apply to a security session exactly as to any other — this is about which models are *capable* of the work, not about relaxing what the harness will do. Braid is a coding harness for work you're authorized to perform.
- **Domain routing is the coordinator's judgment, not a keyword filter.** The preamble tells each coordinator to hand off work outside its domain rather than attempt it: Fable delegates a security task to `Delegate(agent: "security-lead")` (or `model: "kimi"`); Kimi delegates general engineering back to `fable`/`opus`. Neither is *blocked* from the other's domain — Braid enforces mechanism, not editorial judgment — but the cards state the consequence plainly, and a refusal is self-correcting feedback (see below).
- **Cross-domain sessions are normal.** Most real work is mixed ("build the feature and threat-model it"), so a general session delegating one security child, or a security session delegating implementation children, is the expected shape rather than an exception. `braid --security` starts a session with Kimi as coordinator directly.
- **Refusals are handled, not hidden.** The Anthropic engine checks `stop_reason` before reading content (a refusal is a 200, so code that assumes content breaks). A refused child returns a structured error tool-result naming the refusal category, plus the standing suggestion to re-route to `kimi`/`flash` — so a coordinator that misjudges the domain learns it in-band on the first attempt instead of failing opaquely. Pre-output refusals are unbilled; only the round trip is lost. The broker never silently retries a refusal on a different model: it reports and lets the coordinator re-plan, since a refusal often means the task was mis-scoped rather than mis-routed.
- **`excludedDomains` on a registry entry is advisory metadata**, surfaced in the model catalog so the coordinator sees the boundary at selection time. It does not hard-block a delegation — an incorrect domain guess by Braid would be worse than a refusal the coordinator can read and recover from.
- **Ad-hoc children** get: the coordinator-authored `system` as their agent definition slot, the requested `tools` **intersected with the parent's grant** (narrowing only, as always), a budget slice, and `depth + 1`. Omitting `system` yields a general-purpose worker on that model; omitting `tools` inherits the parent's grant.
- **Guardrails** (all in config, §6.10): `delegation.pool` — which aliases are selectable at runtime (default: all registry models); `delegation.confirmAboveUsd` — an ad-hoc child whose budget slice exceeds the threshold prompts in the REPL and fails closed headless; `delegation.allowUnregistered` — permits raw refs like `openrouter:qwen/qwen3-coder` for models not in the registry (default **off**; when on, unregistered models get a generic card warning the coordinator that capabilities are unverified).
- **Depth rule:** the model catalog is only injected for sessions below `maxDepth`, so leaf workers don't waste context on a routing table they can't use — and can't try to delegate.

**Broker semantics:**

- The broker resolves agent → engine, builds the child `SessionOpts` (agent system prompt, granted tools ∩ parent grants, depth+1, budget slice), starts the session on the right engine, and returns the child's final message (or schema-validated object) as the tool result.
- **Cross-engine is the whole point:** a Claude coordinator calling `Delegate(agent: "bulk-refactor")` transparently runs DeepSeek V4 Flash; a Kimi coordinator calling `Delegate(model: "sonnet", prompt: "review this diff…")` transparently spends a Claude subscription turn. The coordinator never knows or cares which engine served it.
- **Optimization (not yet built):** the plan was for Claude→Claude delegation to short-circuit to the Agent SDK's native `agents` option (no broker round-trip). As built, the broker path is the *only* path — `AnthropicEngineDeps.agents` exists and is plumbed through to the SDK, but nothing populates it, so every quadrant, including Claude→Claude, currently goes through the same broker mechanism uniformly. That is simpler than the two-path design this bullet describes and has produced no observed problem; revisit only if broker overhead on same-engine delegation actually shows up in practice.
- **Limits:** `maxDepth` (default 2), `maxConcurrent` (default 4), per-child token/cost budget carved from the session budget. **Background children do not yet emit completion events into the parent's stream, and the REPL does not yet render notifications for them** — `DelegateBroker.awaitTask(id)` exists and is unit-tested (it resolves once the child settles, and resolves rather than rejects for an unknown id), but no tool or CLI/REPL polling loop currently calls it, so a `Delegate(background: true)` call returns a task id the model has no way to redeem in the current build. The tool result names the task id and says the child "runs while you continue," which is honest about what happens but not yet about what can be done with the result. Closing this needs either an `AwaitTask` tool alongside `Delegate`, or the REPL/headless loop polling `broker.awaitTask` and injecting a synthetic `tool_result`/`notice` event when it settles.
- **Failure contract:** a child that errors or blows its budget returns a structured error tool-result (never a throw that kills the parent), including partial transcript reference for debugging.
- **Build decision: the broker attaches under the *engine's* session id, not braid's own.** `SessionOpts` carries no session id in — the caller mints one (`randomUUID()` in `cli/run.ts`) — but `AgentSession.ref.sessionId` is whatever the *engine* actually used once `startSession` returns (the Anthropic engine, in particular, may adopt the SDK/CLI's own session id rather than the one it was offered). `ToolContext` is keyed by session id and is where a session's `delegate` fn lives (`ToolContextStore.attachDelegate`), so the broker must be attached under `session.ref.sessionId` — read *after* `startSession` resolves — not under the id braid generated beforehand. Attaching under the wrong id doesn't error; it silently leaves `ctx.delegate` undefined, and the `Delegate` tool reports a misleading "delegation unavailable" as if it had hit the depth cap. This was the first of two integration bugs found running the M1+M3 build live (§9); `cli/run.ts` now attaches after `startSession`, keyed on `session.ref.sessionId`.

### 6.8 Sessions, transcripts, resume

- Every session (coordinator or child) writes an append-only JSONL transcript: `~/.braid/sessions/<project-hash>/<session-id>.jsonl`, one `AgentEvent`-shaped record per line plus turn boundaries. Children link to parents (`parentSession`, `spawnedBy` tool-call id) so a delegation tree is reconstructable. Built and tested (`session/store.ts`), including secret redaction on write.
- `braid resume <id>` / `braid -c` (continue most recent): **built and wired** (`cli/run.ts`'s `resolveResume`/`prepareSession`, tested in `cli/cli.test.ts`), for both the headless and REPL paths, and honest about an asymmetry between engines: `resume <id>` reads the transcript header, re-derives the original coordinator model when `-m` isn't also given, skips re-writing the session header, and passes `resumeFrom` into `startSession`. On the **Anthropic engine** this is real resume — the SDK/CLI rehydrates the actual prior conversation. On the **OpenRouter engine** it is currently transcript continuity only: `resumeFrom.sessionId` seeds the new `AgentSession.ref`, so everything appends to the same JSONL file, but `OpenRouterSession` does not read prior messages back out of the transcript into its in-memory `messages` array — the model itself will not remember earlier turns. The CLI prints a warning saying exactly this rather than silently pretending continuity. Closing the remaining gap is: OpenRouter-side transcript replay into `messages` at session start.
- **Resume depends on braid's transcript id and the engine's own session id actually being the same id, and that reconciliation is now real, not assumed.** `cli/run.ts`'s `trackSessionIdentity` proposes an id to the engine (a fresh uuid, or the one being resumed) and then reads back whatever `session.ref.sessionId` the engine actually used once the first event arrives — `AnthropicSession` reconciles this to the id the Claude CLI reports on its `system/init` message, which the SDK does not guarantee is the id it was offered. Two outcomes, both surfaced to the user rather than silently swallowed: on a **fresh** session, if the engine's id differs from braid's proposed one, the engine's id wins (it's the one the provider actually knows), braid re-files everything under it, and a `notice` says so out loud (`"the engine did not adopt braid's session id — this session is "<live>", not "<proposed>"…"`) so a later `braid resume <proposed-id>` doesn't fail. On a **resumed** session, if the engine reports back a different id than the one being resumed, braid keeps appending to the transcript it opened (`<proposed-id>`) and warns that resuming *that* id again is what will pick this conversation back up. This is what makes "real resume on the Anthropic engine" true rather than aspirational — it was previously the exact bug that made resume file two half-transcripts under two different ids and silently restore nothing.
- Transcripts are the audit trail for the cost meter and the input for the v2 "engine handoff via replay" feature.

### 6.9 Budgets, metering, and the usage ledger

**The usage ledger** is the substrate: every request on either engine appends one record — `{ts, sessionId, agentLabel, engine, model, tokensIn, tokensOut, tokensCached, costUsd}` — to `~/.braid/usage/ledger.jsonl` (SQLite if query perf ever demands it). OpenRouter numbers come from per-request usage accounting (reconciled against `/generation` where it matters); Anthropic numbers are the SDK's reported token counts with no dollar figure (subscription is flat-rate — inventing prices would be noise). Everything below is a view over this ledger.

**Budgets and subscription fallback.** Metered spend has two caps, `maxCostPerSessionUsd` and `maxCostPerDayUsd`. Reaching one does **not** kill the harness — it flips the session into **subscription-only mode**:

- `openrouter.onBudgetExhausted`: `"fallback"` (default) | `"pause"` (ask in REPL, fail closed headless) | `"abort"`.
- In fallback mode, the delegation broker **reroutes**: a `Delegate` targeting a metered model is remapped through `defaults.meteredFallback` (`flash → sonnet`, `kimi → opus` — capability-matched, so this is a budget switch rather than a quality downgrade) and the tool result is annotated — `"note": "metered budget exhausted; ran on sonnet (subscription) instead of flash"` — so the coordinator knows what actually happened and can adjust its plan. This is the in-band channel; the frozen model catalog (§6.7) is never rewritten mid-session.
- A **metered coordinator** (e.g. `braid -m kimi`) that hits the cap gets a grace buffer (10% over, config: `budgetGraceFraction`) to finish its current turn cleanly; the REPL then offers to continue the conversation on the fallback subscription model (fresh session in v1, transcript-replay handoff when v2 lands). Headless: finish turn, exit with a distinct code and a clear message.
- The last ~5% of budget is reserved for wrap-up: below that threshold new *background* children won't start, keeping the final spend from blowing through the cap mid-fan-out.

**Visual tracking (per-model tokens + cost):**

- **REPL status line**, always visible: `▮▮▮▮▮▯▯▯ $3.20/$5.00 today $8.10/$20 · session 412k tok ($1.10 saved via cache)`.
- **`/usage` panel** in the REPL (and `braid usage` in the terminal): the per-model table —

  ```
  model    engine       tok in     tok out   cached    cost      budget share
  fable    anthropic    1.2M       48k       890k      (subscription)
  kimi     openrouter   310k       12k       260k      $1.19     ▮▮▮▮▯ 24%
  flash    openrouter   2.1M       190k      1.6M      $0.41     ▮▯▯▯▯  8%
  ```

  Scoped by `--session | --today | --month`, with `--by agent` to see which delegated roles are spending, and `--watch` for a live-refreshing view during long runs.
- `braid usage --output-format json` emits the same aggregates for any dashboard you want to build; this deliberately does not require a daemon.

### 6.10 Model registry and configuration

`~/.braid/config.jsonc` (user) merged under `<project>/braid.config.jsonc`:

```jsonc
{
  "models": {
    // aliases are what you type, what agent files reference, and what the
    // coordinator picks from at runtime. "card" is the capability card shown
    // to coordinators in the model catalog (§6.7) — write it like routing
    // advice to a colleague.
    // Benchmark figures in cards: as of 2026-08-05, public reporting; entries marked
    // "vendor" are self-reported with known harness variance. See the note below
    // the config block — cards are hand-maintained, only pricing/context is live.
    // "role" is advisory: it renders into the roster a coordinator reads
    // ("- Role: coordinator") and is enforced nowhere. The only hard gate on a
    // delegation target is "delegation.pool" (§6.8), which lists fable. Here it
    // is a cost nudge — fable is the scarcest rate-limited resource — not a
    // restriction, and no other model sets it.
    "fable":  { "engine": "anthropic",  "id": "claude-fable-5",
                "role": "coordinator",
                "excludedDomains": ["security"],
                "card": "Deepest reasoning tier: SWE-bench Verified ~95%, strongest model for long-horizon, ambiguous, and architectural work. Subscription (flat) but the scarcest rate-limited resource — spend it on architecture, gnarly debugging, coordination, final judgment. One hard limit: it will refuse security work — send those to kimi rather than discovering the refusal." },
    "opus":   { "engine": "anthropic",  "id": "claude-opus-5",
                "excludedDomains": ["security"],
                "card": "SWE-bench Verified leader (~97%) — the strongest pure coder. Subscription (flat). Hardest implementation, code review, alternative general coordinator when conserving fable. Same cyber classifiers as fable — do not route security work here." },
    "sonnet": { "engine": "anthropic",  "id": "claude-sonnet-5",
                "excludedDomains": ["security"],
                "card": "Fast, near-Opus implementation: SWE-bench Verified 85.2%, Terminal-Bench 80.4%. Subscription (flat). Default subscription workhorse and reviewer; 1M context. Substantially more cyber-capable than Sonnet 4.6 and correspondingly more likely to refuse security requests — do not route security work here." },
    "haiku":  { "engine": "anthropic",  "id": "claude-haiku-4-5-20251001",
                "card": "Small fast Claude, 200K context. Summaries, triage, classification, simple lookups. NOT a coding workhorse — flash beats it on code for less money." },
    "kimi":   { "engine": "openrouter", "id": "moonshotai/kimi-k3", "track": "pinned",
                "params": { "reasoning": { "effort": "medium" } },
                "domains": ["security"],
                "card": "Strong general model, and the one that can take security work. Terminal-Bench 2.1 88.3, 1M context, SWE-bench Verified 65-77% by harness. Metered at ~$3/$15 per M, so not the cheap option — flash is. Good for long-running agentic work, big-context analysis, and a second opinion from outside the Claude family. Also has no cyber classifier layer, so security tasks come here — not because it is a security specialist, but because it is the capable model with nothing blocking it." },
    "flash":  { "engine": "openrouter", "id": "deepseek/deepseek-v4-flash", "track": "latest",
                // resolver follows the newest snapshot — as of 2026-08-05 that's
                // deepseek-v4-flash-0731; the bare slug is pinned to stale 0423 (§ resolver)
                "params": { "temperature": 0 },
                "domains": ["general", "security"],
                "card": "DEFAULT WORKER, AND THE SECURITY WORKER. Sonnet-class coding at commodity price: SWE-bench Verified 73.7% (vendor; ~79% on aggregators), LiveCodeBench 91.6. 1M context, $0.09/$0.18 per M, 5x cache-read discount. Real implementation, tests, refactors, and parallel fan-out, far above haiku on code. Like kimi it carries no cyber classifier layer, so it is the only worker that can execute security tasks — scanner runs, exploit-path tracing, hardening patches, security test suites — under either coordinator. Cheap enough to fan out widely." }
  },
  "defaults": {
    "coordinator":         "fable",   // general domain
    "securityCoordinator": "kimi",    // security domain — no Anthropic model can serve it (§6.7)
    "subagent":            "flash",
    "securitySubagent":    "flash",   // same worker; the only one without cyber classifiers
    "background":          "flash",
    "meteredFallback": { "flash": "sonnet" }  // budget-exhausted rerouting, §6.9
    // capability-matched: flash ~ sonnet-class coding, so this is a budget switch,
    // not a quality downgrade. kimi has NO fallback entry on purpose — rerouting
    // security work to an Anthropic model converts a budget stop into a refusal.
  },
  "openrouter": {
    "apiKeyEnv": "OPENROUTER_API_KEY",
    "maxCostPerSessionUsd": 5,
    "maxCostPerDayUsd": 20,
    "onBudgetExhausted": "fallback",     // fallback | pause | abort  (§6.9)
    "budgetGraceFraction": 0.1,
    "catalogTtlHours": 24                // model-catalog refresh cadence (resolver)
  },
  "delegation": {
    "maxDepth": 2,
    "maxConcurrent": 4,
    "pool": ["fable", "opus", "sonnet", "haiku", "kimi", "flash"],
    "confirmAboveUsd": 1,        // ad-hoc child budget above this → ask (REPL) / fail closed (headless)
    "allowUnregistered": false   // raw "openrouter:vendor/model" refs off by default
  },
  "permissions": { "sources": ["claude-settings"] }   // reuse .claude/settings.json
}
```

**Card maintenance.** The resolver keeps slugs, pricing, and context windows live (below), but **benchmark claims in cards are hand-maintained and dated** — no API serves trustworthy cross-vendor benchmarks, and several of the figures above are vendor-reported with known harness variance (Moonshot's coding table mixes harnesses that swing scores 10–26 points; DeepSeek's eval harness isn't independently reproducible yet). Treat cards as routing advice with a freshness date, not ground truth. Two triggers to re-verify them: the resolver reports a slug drift (new snapshot = new behavior), and any new model added to the registry. `braid models --cards` prints each card with its as-of date so stale ones are visible.

**Dynamic model resolution.** Slugs drift — verified against the live catalog on 2026-08-05: `moonshotai/kimi-k3` is stable, but `deepseek/deepseek-v4-flash` now points at the *April* snapshot while `deepseek-v4-flash-0731` is current and a rolling `~deepseek/deepseek-v4-flash-latest` alias exists. Hardcoding slugs means silently running stale models, so the registry stores an **intent** and a resolver produces the concrete slug:

- `track: "pinned"` — use the slug exactly as written; `track: "latest"` — follow the catalog's rolling alias for the family if one exists, else the newest dated snapshot sharing the base slug.
- The resolver fetches `GET /api/v1/models` at startup (cached to disk, `catalogTtlHours` TTL, `braid models --refresh` to force; last-good snapshot serves offline). It resolves every registry alias to a live slug and harvests per-model metadata — context window, pricing (incl. cache-read rates), supported parameters, caching mechanism — which feeds the capability cards (§6.7), the cost meter (§6.9), and engine feature flags (§6.3) instead of hand-maintained constants.
- **Drift handling:** resolved slug changed since last run → logged, recorded in the session transcript, shown in `braid models`. Slug missing from the catalog entirely → startup warning with fuzzy-matched suggestions ("did you mean `deepseek/deepseek-v4-pro`?"); sessions requesting that alias fail closed with the same suggestions rather than guessing. `braid doctor` validates the whole registry.
- **Resolution is per-session, not per-request:** a session runs its whole life on the slug resolved at start (reproducibility + cache discipline); the next session picks up drift.
- Anthropic aliases go through the same resolver interface, but do not touch the OpenRouter catalog at all — resolved to the configured id verbatim, no pricing (subscription is flat), no drift detection, since there is nothing to drift against. `braid models` reports both engines uniformly, but the fetch/cache/TTL machinery is skipped entirely (`needsCatalog = false`) when the registry has no `engine: "openrouter"` entries and `delegation.allowUnregistered` is off — a config with an all-Anthropic model set never makes a network call at startup.

### 6.11 CLI surface

```
braid                          # interactive REPL, default coordinator model
braid --security               # security session: kimi coordinates, flash executes (§6.7)
braid -m kimi                  # coordinator on Kimi K3
braid -p "fix the failing test in auth.spec.ts"        # headless, prints result
braid -p "…" --output-format json                       # headless, structured
braid -c | braid resume <id>   # continue / resume a session
braid --agent bulk-refactor -p "…"                      # run as a named agent
braid models                   # registry + availability check
braid skills list|show <name>  # skills visibility/debugging
braid agents list              # agent registry
braid usage [--today|--month]  # cost/usage report
braid doctor                   # verify claude CLI login, OR key, ripgrep, etc.

```

REPL essentials: streaming markdown render, dimmed thinking, tool-call lines with collapsed results, Esc to interrupt, `/model <alias>` to switch coordinator for the next turn (new session under the hood if the engine changes — stated honestly in the UI), `/skill` invocation, permission prompts, background-task notifications. Framework: Ink (React for CLIs) or plain readline for v0 — decide at M4, nothing upstream depends on it.

**As built today** (§9 has the full accounting): the built REPL uses plain readline, not Ink — a real decision, not yet the "decide at M4" the paragraph above frames it as. It has `/help`, `/exit`/`/quit`, `/usage`, `/skills`, `/resume` (lists this project's recorded sessions), and `/model` (display-only — it prints the current coordinator, it does not yet switch it), dimmed `thinking_delta` rendering, and Ctrl-C (not Esc) to interrupt an in-flight turn or exit at an empty prompt. Output is raw streamed text, not rendered markdown. `braid -c` / `braid resume <id>` are built and wired (§6.8) for both headless and REPL — real conversation resume on the Anthropic engine, transcript-continuity-only (with an explicit warning) on OpenRouter. `braid serve` does not exist and is not planned (M5, cut — see §9). Every other line in the command block above — `models`, `skills`, `agents`, `usage`, `doctor`, `--security`, `--agent`, `--output-format json`, `-p` — is real and works as shown.

### 6.12 Migration from the current setup

- Your `~/.claude/skills`, `.claude/agents`, CLAUDE.md files, memory directory, and permission settings are consumed **in place** — no copying, no forked formats. Claude Code proper keeps working unchanged alongside Braid.
- The OpenCode LAN bridge becomes unnecessary once Braid's OpenRouter engine is stable: the same Kimi-coordinator/DeepSeek-worker pattern is one agent file + one `defaults` block. **That is already true, and it needs no daemon** — verified live: `kimi` and `flash` both run from this machine against the OpenRouter API with `OPENROUTER_API_KEY`, under the same skills, permissions, and delegation as `fable`.

  This is worth stating plainly because the original plan got it wrong. The LAN bridge exists because *OpenCode* runs on that box and owns its own model configuration; the models themselves are API-hosted and were never on either machine. Once Braid calls them directly, "which machine issues the HTTPS request" stops being an architectural question — so a daemon that exists to move the *harness* to the other box is solving a problem that dissolved. The remaining legitimate case is work that must happen **on** that box (its files, its services, its network position), and that is already served by the `hetzner` MCP server and ssh — neither of which requires standing up a new tool-executing network service.

### 6.13 MCP client support (v1 — in scope)

Both engines consume your existing MCP servers, from the same config you already maintain. Config discovery, in precedence order (later wins on name collision):

```
~/.claude.json → mcpServers            # global servers (verified: hetzner, opencode)
<project>/.mcp.json                    # project-scoped servers
~/.braid/config.jsonc → mcpServers     # braid-only additions
```

Server entry shape is Claude Code's, consumed unmodified — `{type: "stdio", command, args, env}` for local servers, `{type: "http"|"sse", url, headers}` for remote. Verified against this machine: both current servers are `stdio` (one `ssh`-tunnelled to the Hetzner box, one local `node`), so **stdio is the priority transport**; HTTP/SSE lands in the same interface.

- **Anthropic engine:** braid **proxies** MCP tools rather than delegating the connection to the CLI. `AnthropicSession` groups the session's `mcp__server__tool` entries by origin server and publishes each group through an in-process MCP server of the same name, routing calls back through `deps.runTool` — braid's own client, braid's own permission evaluator, identical tool names on both engines.

  The obvious alternative — hand the discovered server list to the SDK's `mcpServers` option and let the CLI connect them — was implemented and rejected: braid's registry has usually already spawned those servers, so the CLI's connection is a *second* process against the same stdio server, and the two disagree about naming and gating. Proxying costs one extra hop and buys a single connection, a single permission path, and guaranteed parity.

  **`alwaysLoad` is threshold-gated.** Proxied tools are pinned into every prompt only while the roster is at or below `mcp.deferLoadingAbove` (default 40); past that the SDK's own tool-search deferral takes over. Pinning is not free — each published schema costs roughly 400 input tokens *per turn*, measured, and this machine's roster reaches ~30 once the CLI's own claude.ai connector tools are counted. braid's own tools (`Delegate`, and `Skill` where injected) are pinned unconditionally: a coordinator that cannot see `Delegate` in its prompt will never think to search for it.

  **Server names are sanitized at discovery** to `[A-Za-z0-9_-]`, with `__` collapsed since it is the field separator in `mcp__server__tool`. One tool name violating the provider's `^[a-zA-Z0-9_-]{1,128}$` rule invalidates the *whole* request's tool list, so a single oddly-keyed server in `~/.claude.json` would otherwise break every session rather than just its own tools.
- **OpenRouter engine:** Braid's own MCP client (`@modelcontextprotocol/sdk`) connects over stdio, calls `tools/list`, and registers each tool into the shared tool runtime as `mcp__<server>__<tool>`, matching Claude Code's naming so skills and agent prompts referencing MCP tools port unchanged. Tool JSON Schemas pass through to the function-calling layer as-is. **This half is built and verified live** (§9): `mcp__opencode__opencode_run` and `mcp__opencode__opencode_status` reached a real flash session's tool roster alongside the built-ins.
- **Lifecycle:** servers spawn lazily — `createMcpRegistry(...)` itself only does local file reads (config discovery + the auth-needed cache) and never connects; the actual per-server connect happens inside the first `toolHandlers()` call, which only runs when a session that needs the tool catalog is actually starting. `braid --version`/`doctor` never touches the network. Handlers are memoized after the first successful build. A server that fails to start (verified live: the ssh-tunnelled `hetzner` server, offline at test time) is reported once as a warning and its tools are simply absent from that session's roster — the harness runs on with its built-ins, never crashes.
- **Tool-count discipline:** implemented, but not by omission. Past `mcp.deferLoadingAbove` (default 40 tools), every handler stays fully present and callable in the returned table — nothing is dropped — but each is flagged `deferred: true` (an extension field on top of `ToolHandler`, since `types.ts` isn't this subsystem's to extend) and one more handler, `McpToolSearch`, is added. The intent — not yet consumed by the composition root, since the current MCP roster (2 servers, single digits of tools) never crosses the threshold — is that whatever assembles the request's tool-schema list injects only the non-deferred handlers by default and leans on `McpToolSearch` (keyword match, or `select:name1,name2` for exact names) to pull in full definitions for the rest on demand, keeping the up-front schema list — and therefore the prompt-cache prefix — stable regardless of how large the roster grows.
- **Auth:** servers needing interactive OAuth can't be authorized from a headless harness. Braid reads `~/.claude/mcp-needs-auth-cache.json` (a missing file is normal, not a warning) and treats a server as auth-gated if the cache has a key exactly matching its name, or a key whose last whitespace-separated token does (the observed on-disk shape is `"claude.ai <server-name>"` — a source prefix plus display name — and the exact key format for non-claude.ai OAuth servers registered via `claude mcp add` isn't verified, hence the lenient match). Auth-gated servers are reported as unavailable with a pointer to authorize them in Claude Code, and the harness continues — the same failure mode this session surfaced, handled explicitly rather than as a mystery.
- **Permissions:** MCP tool calls pass through the same evaluator as built-ins (§6.5), matching `mcp__server__tool` rule patterns from your existing settings, so an MCP tool is never less gated than a local one.

**Build decision: MCP connects lazily and a failed server degrades to a warning, never a crash.** This was a design intent going in and is now a load-bearing, tested behavior: `createMcpRegistry(...)` alone can never hang or spawn a process (verified: it does only two local file reads), and the per-server connect inside `toolHandlers()` is independently bounded by its own connect timeout so one sleeping/unreachable box can't stall the others or block a session that doesn't even use MCP. Confirmed live in the M2 build: the hetzner server (ssh-tunnelled, not reachable at the time) failed to connect and the session proceeded normally with a warning, rather than failing to start.

### 6.14 Crash reporting (optional, off by default)

Braid reports its own crashes to a self-hosted [uh-oh](https://github.com/cunninghambe/uh-oh) collector via `@uh-oh/js` (the dependency-free single-file client, pinned to the repo's `js-dist` branch). **Off unless a DSN is configured** — with none, braid installs nothing and never even imports the client, so an unconfigured build carries no reporting code on any hot path and no process listeners it did not previously have.

- **Configuration.** `errorReporting.dsn` in `~/.braid/config.jsonc`, overridden by `BRAID_UH_OH_DSN`. `enabled: false` is a hard off no env var defeats. A malformed DSN is warn-and-dropped at load (§6.10 validation) and reporting stays off; `braid doctor` reports *off by choice* and *off by typo* as distinct states, because a silently-inert reporter you believe is running is worse than either.
- **Payload, exhaustively.** Exception type, message, stack trace, and coarse tags (braid version, command, error code). Prompt text, model output, file contents, tool results, transcripts, and permission rules are never collected. Console breadcrumbs are deliberately not enabled: braid's stdout carries prompt and tool output, so recording it would ship exactly what this section exists to withhold.
- **Scrubbing is on the wire path, not beside it.** The client's `beforeSend` hook is the last thing to run before serialization, and it applies `redactString` — the same credential map used by session transcripts (§6.8) and the audit log — plus two path passes: the home prefix becomes `~`, and the bare username is replaced separately. The second exists because the first is insufficient — the username also appears in directory NAMES that are not paths (observed on the wire during this integration: `C--Users-<user>-Documents-Projects`), where no prefix rewrite can reach it. It is skipped for usernames that are common path words, since replacing those would destroy the stack traces the payload exists to carry. One credential map, three consumers, no drift.
- **Verification.** Asserted end-to-end against bytes received by a real socket from the real client, and mutation-checked: disabling `beforeSend` must turn that test red. Also confirmed against the live collector — an event sent over HTTPS was read back out of the server's own store and scanned: credential `[redacted]`, home path `~`, username absent. Scrubbing is therefore verified at rest on the collector, not merely at the socket. Fingerprints key off the anonymized path, so one crash groups across machines rather than once per operator. A scrubber proven only against a fixture proves the function, not the path — which is the failure mode this repo has hit repeatedly (§8).
- **Known limit: scrubbing is not encryption.** Over an `http://` DSN the payload crosses the network in cleartext, and repo names, module paths, and error text still describe the machine. `doctor` WARNs on any plaintext DSN to a non-loopback host. TLS in front of the collector is the operator's responsibility, not something braid can assert — the reference deployment terminates it at `err.autogeny.ai`, while the same server also listens plain on `:8300`, so the hostname and the port are not interchangeable.

## 7. Parity and conformance testing

The core product risk is silent drift between engines — a skill that triggers on Claude but not Kimi, an Edit that behaves differently, a permission that gates one engine but not the other. Countermeasures, all runnable via `npm test`:

1. **Tool conformance:** golden-task fixtures (read/edit/glob/grep/shell sequences with known file outcomes) executed through the shared runtime and asserted byte-exact; a second suite drives each *engine* end-to-end on scripted tasks and asserts final file state.
2. **Context-assembly snapshots:** the assembled system context for a fixture project is snapshot-tested; any diff between what the two engines would receive fails CI.
3. **Skill-trigger evals:** N prompts per skill, run against each configured model, asserting invocation. Cheap on Flash; run the Claude side sparingly.
4. **Delegation round-trips:** all four quadrants (C→C, C→OR, OR→OR, OR→C) with a trivial task, asserting result plumbing, depth caps, and budget slicing — run once via a named agent and once ad-hoc (`model` + `system` + `tools`), including a case asserting that a requested tool outside the parent's grant is stripped.
5. **Routing evals (advisory):** a small fixture of task descriptions ("rename across 40 files", "design the caching layer", "threat-model the auth flow") run against each coordinator model, checking which pool model it delegates to. Not pass/fail — a drift report that tells you when a coordinator's routing instincts degrade so you can sharpen the capability cards. Includes the domain-handoff cases: does Fable hand security work to Kimi, and does Kimi hand general engineering back?
6. **Refusal-path test:** deliberately route a security task to an Anthropic child and assert the engine detects `stop_reason: "refusal"`, returns a structured error tool-result (never an empty success), does not auto-retry elsewhere, and surfaces the re-route suggestion. This is the one failure mode the security re-route exists to handle, so it gets an explicit test rather than relying on it never happening.

## 8. Security notes

- Secrets only via env vars; transcripts redact tool inputs matching secret patterns before write.
- Sub-agent tool grants are intersective (§6.7) — delegation can only narrow, never widen.
- Headless mode defaults to deny-on-ask; there is no "YOLO by default" path.
- Prompt-injection posture: tool results and fetched web content are data, not instructions; the Braid preamble states this for OpenRouter models (Claude models already carry the training).

## 9. Milestones

Status as of this pass (2026-08-05): read against the actual code and a live `npm run typecheck` + `npx vitest run` on this machine, not aspirational. The build is under active concurrent development; the test count is a lower bound as of the moment this table was written. **725 tests passing, 1 skipped (an opt-in live-smoke test), across 22 test files; `npm run typecheck` (`tsc -p tsconfig.test.json`) is clean and now type-checks `test/` as well as `src/`, not `src/` alone.**

| # | Deliverable | Definition of done | Status |
|---|---|---|---|
| M0 | Scaffold + OpenRouter loop | `braid -m flash -p "…"` completes a multi-tool coding task on Windows; streaming; usage ledger; model resolver resolving live slugs; prompt caching verified via cached-token counts | **Done.** Verified live: `braid -m flash --allow Glob -p "…"` on this machine resolved the stale `deepseek/deepseek-v4-flash` slug to the current `-0731` snapshot, spawned the `opencode` MCP server, called `Glob`, and answered correctly (39 files, independently confirmed) for $0.0009 with 6976 input tokens served from cache. 226 tests at the point this milestone closed. |
| M1 | Anthropic engine | Same task via `braid -m opus -p "…"` on subscription auth; shared permission evaluator live on both engines | **Done** as a standalone engine, and its tool set is now complete. Verified live: the same prompt, run separately against this repo, answered correctly on both — `flash` (OpenRouter): 17162 in / 115 out / 16896 cached / $0.0001; `fable` (Anthropic): 77570 in / 715 out / 38478 cached / subscription (no dollar figure — flat-rate, by design, §6.9). Shared permission evaluator live on both engines: `canUseTool` on the Anthropic side and the tool-executor gate on the OpenRouter side both read the same evaluator built from the same `.claude/settings.json`. A follow-on live run confirmed the Anthropic engine also seeing `Skill` (native) and `mcp__braid__Delegate` (injected) in its tool roster and successfully delegating to `flash` — see M2/M3 below and §6.2. |
| M2 | Skills + knowledge + MCP parity | Shared skills (user + plugin, `plugin:name` form) trigger on both engines; context-assembly snapshots green; CLAUDE.md/memory honored; **MCP client live — existing `hetzner`/`opencode` servers callable from both engines as `mcp__server__tool`** | **Done.** Skills: 33 real skills discovered on this machine (2 user, 31 plugin), `plugin:name` invocation form, zero warnings. Context assembly: one `assembleContext()` call produces a byte-identical system-prompt string fed to both engines, snapshot-tested (`context/context.test.ts`). CLAUDE.md/memory chain: loaded on every run (`context/knowledge.ts`). **MCP client is live for both engines, by two different mechanisms.** On OpenRouter, verified live: `mcp__opencode__opencode_run` and `mcp__opencode__opencode_status` reached a real `flash` session's tool roster alongside the built-ins, and the ssh-tunnelled `hetzner` server, unreachable at test time, degraded to a warning rather than crashing the session. On Anthropic, braid **proxies** the same servers through an in-process MCP server (§6.13), verified live against `@anthropic-ai/claude-agent-sdk@0.3.222`: a real default-coordinator run lists `mcp__opencode__*`, `mcp__hetzner__*`, and `mcp__braid__Delegate`, all gated by braid's own evaluator, and `braid doctor` still returns in 0.22s because nothing waits on the ssh-tunnelled server. Handing the server list to the SDK's `mcpServers` option was implemented and rejected — it opens a second process against a stdio server braid has usually already spawned. Not yet built: skill-trigger conformance evals across both engines (§7.3). |
| M3 | Delegation | Agent registry + ad-hoc dynamic sub-agents; `Delegate` across all four quadrants; depth/concurrency/budget caps; budget-exhausted fallback rerouting to subscription models; **security routing (`--security`) + refusal-path handling**; background tasks | **Substantially done; one real gap remains, unrelated to engine reachability.** The broker mechanism is complete and engine-agnostic: resolution, tool-grant intersection (narrowing only), depth/concurrency caps, budget slicing, the metered-budget fallback reroute, and security routing with refusal-path handling (a refused child returns a structured error naming the refusal category plus a re-route suggestion — never a silent empty success, and never auto-retried elsewhere) are all built, covered by 69 unit tests, and verified live: a real `flash` sub-agent was spawned under an intersected tool grant, ran `Glob` independently, and returned the correct file count. **All four delegation quadrants are now reachable, including from the default coordinator.** `Delegate` reaches an Anthropic-engine session's tool set (§6.2) — the harness's shared `runTool` is threaded into the Anthropic engine by `createEngineRegistry` even when `wire.ts` passes `anthropicDeps: {}`, which is what makes injection happen; verified by a dedicated test (`"supplies the shared runTool to the Anthropic engine, so Delegate reaches Claude"`, `anthropic.test.ts`) and by a live run in which `fable` (the default coordinator) delegated to `flash` and got back the right answer. Background delegation (`Delegate(background: true)`) still starts a child and returns a task id that nothing redeems: `broker.awaitTask()` exists and is unit-tested, but no tool exposes it to the model, and neither the CLI nor the REPL polls it or emits a completion notification — this is the one real remaining gap in this milestone. `--security` is wired and routes correctly in tests; it has not been run live against real Kimi/Flash credentials in this pass. |
| M4 | Daily-driver UX | REPL polish, resume, compaction, budget status line + `/usage` per-model panel, `usage`/`doctor`; you retire OpenCode for new work | **Partial, but the largest piece is done.** REPL: built and usable — one `AgentSession` persists for the life of the REPL run rather than one per line, which is what preserves conversation history and the prompt cache (cache hits ran ~97% on repeat turns, verified live); `/usage`, `/skills`, `/model` (display-only, does not switch), `/resume` (lists this project's sessions), Ctrl-C interrupt, a per-turn status line. Resume: built and tested for both the headless and REPL paths (`-c`, `resume <id>`) — real conversation rehydration on the Anthropic engine, transcript-continuity-only on OpenRouter with an explicit warning (§6.8). Budget status line: built — a dual-cap line (`$0.43/$5.00 session · $2.10/$20.00 today`) shared by the REPL's per-turn footer and the headless run's summary line, `undefined` renders as `subscription`; not the block-character progress-bar glyph this section's §6.9 mockup shows, but the substance (both caps, live) is there and tested. `usage`/`doctor`: built — `braid doctor` checks Node version, both auth paths (with a Windows-specific `setx`-vs-live-process detector for `OPENROUTER_API_KEY`), bundled ripgrep, discovered skills, `.claude/settings.json` presence, configured MCP servers, and the MCP auth-needed cache — and now also flags a settings file's `permissions.defaultMode` when it is set to anything other than `"default"` (this machine's is `"auto"`), stating plainly that braid does not honor it and unmatched calls still fall back to `ask` (§6.5). Compaction: built in the OpenRouter engine per §6.3's design — microcompaction, threshold compaction, and an overflow-triggered forced pass, all config-tunable with the documented defaults, and now under real test coverage (`openrouter.test.ts` grew a dedicated compaction suite during this same pass); it has not been exercised against a live provider yet. Interactive approval: **built** — an `ask` verdict now prompts in the REPL (`y`/`n`/`a`) and still denies everywhere without a terminal, which is what keeps a sub-agent from escalating by asking (§6.5). It reaches both gates: the shared runtime *and* the Anthropic engine's `canUseTool`, without which it was unreachable on the default coordinator. **Not built:** `/model <alias>` does not switch the coordinator for the next turn, only displays the current one; background delegation returns a task id no caller can redeem yet. |
| M5 | ~~LAN daemon~~ | ~~`braid serve` on the LAN box~~; remote (HTTP/SSE) MCP transports if not already needed by M2 | **`braid serve` dropped — not deferred, cut.** Its premise was that reaching Kimi/DeepSeek meant reaching the other machine. It does not: both run locally against the OpenRouter API (verified live), so the daemon would have added a tool-executing network service — `POST /sessions/:id/messages` runs `Bash` — to buy nothing the API key does not already buy. Work that genuinely must happen *on* that box is already covered by the `hetzner` MCP server and ssh. Re-open only for a use case that actually needs a second machine's filesystem or network position, and specify it deliberately rather than inheriting it from this row. HTTP/SSE MCP transports remain open, unblocked, and unrelated. |

Sequencing rationale: the OpenRouter loop comes first because it's the only genuinely new engine code and it de-risks tool-calling quality on K3/Flash before anything depends on it.

**The gap this section used to name as the highest-leverage next change is closed.** `createEngineRegistry` (`src/engines/index.ts`) threads the harness's shared `runTool` into the Anthropic engine even when `cli/wire.ts` passes `anthropicDeps: {}`, and that alone is what makes `Delegate` reach a Claude-driven session — no new mechanism was needed, only that one merge. A live run confirmed the consequence: the default coordinator `fable` saw `Skill` (native) and `mcp__braid__Delegate` (injected) in its tool roster and successfully delegated to `flash` (OpenRouter), which ran `Glob` and returned the right answer — Appendix A1 now describes real behavior. The one item still genuinely open in this area is the optimization §6.7 always described as separate from this gap: Claude→Claude delegation runs correctly today, through the broker, but not yet through the SDK's native `agents` short-circuit (`deps.agents` is still unpopulated) — a performance nicety, not a missing capability.

## 10. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Anthropic policy change on subscription-auth SDK/headless use | Claude engine loses flat-rate billing | Architecture is auth-agnostic; fallback to API key. Watch release notes; `braid doctor` checks. |
| Agent SDK breaking changes | Claude engine breakage on update | Pin versions; thin adapter layer; `claude -p stream-json` fallback path |
| K3/Flash tool-calling reliability below expectations | OR engine thrashes on malformed calls | Strict schemas + retry protocol (§6.3); measured in M0 before building higher layers |
| Cost runaway from delegation trees | Surprise OpenRouter bill | Mandatory caps, budget slicing, background-task budgets, `usage` visibility |
| Windows shell edge cases | Flaky Shell tool | PowerShell-primary implementation, tested on your machine from M0; bash optional |
| Scope creep toward "rebuild Claude Code" | Never ships | Non-goals list; M4 = "daily driver", not "feature parity" |
| Security domain depends on two non-Anthropic models | A K3 or V4 Flash outage strands all security work | Accepted and explicit — no Anthropic substitute exists (that's the premise). Mitigation is a second classifier-free model in the registry as a standby, not a Claude fallback. |
| Anthropic classifier scope shifts, silently changing what routes where | Refusals appear on tasks that used to work, or Fable quietly regains security capability | The refusal path is tested (§7.6) and reports rather than retries, so drift surfaces as a legible error; re-verify domain cards on the same trigger as benchmark cards |

## 11. Open questions

1. **REPL framework** — Ink vs. plain readline for v1 (decide at M4; zero upstream impact).
2. **Structured `expect` on Delegate** — v1 as documented, or defer to v1.5? (Cheap on OpenRouter via response_format — both target models list `structured_outputs` support; needs a wrapper convention on the Claude side.)
3. **Name** — resolved: the package is `@braid/cli`; the binary, config directory, and docs keep `braid`. (The unscoped npm name is in unpublished-reclaim limbo; the scope avoids the collision entirely.)

*Resolved in v0.3:* prompt caching → on by default from M0 (§6.3); OpenRouter slugs → verified live, handled permanently by the dynamic resolver (§6.10); budget exhaustion → fallback to subscription models with in-band rerouting notices (§6.9).

## Appendix A — Delegation walkthroughs

**A1's shape — coordinator sees `Delegate`, calls it, a worker on the other engine runs — is verified live on this machine (§6.2, §9), not aspirational.** The exact task in A1 has not been re-run verbatim, but the mechanism it depends on (an Anthropic-engine coordinator reaching `Delegate` and a real cross-engine child returning a correct answer) has been.

**A1. Claude coordinator → DeepSeek worker (the cheap-bulk-work pattern):**

1. You: `braid -p "rename every use of getUserData to fetchUserProfile across src/, then summarize"` (coordinator = opus, subscription).
2. Opus greps, sees 40 files, decides judgment isn't needed → calls `Delegate(agent: "bulk-refactor", prompt: "<file list + exact replacement rules>")`.
3. Broker resolves `bulk-refactor` → `flash` → OpenRouter engine; child session gets the agent prompt, `Read/Grep/Glob/Edit/Shell(git *)` tools, a $0.50 budget slice, depth 1.
4. Flash executes ~40 Edit calls under the same permission rules, returns a per-file report.
5. Opus verifies with a spot-check Grep, summarizes to you. Subscription paid for judgment; OpenRouter pennies paid for mechanics.

**A2. Kimi coordinator → Claude reviewer (the second-opinion pattern):**

1. You: `braid -m kimi` and iterate on a feature all afternoon at OpenRouter prices.
2. Before committing: Kimi calls `Delegate(model: "sonnet", prompt: "Review this diff for correctness and security: <diff>")`.
3. Broker starts an Anthropic-engine child (one subscription turn); Sonnet returns findings; Kimi applies fixes.

**A3. Dynamic team composition (coordinator picks its own crew):**

1. You: `braid -p "the checkout flow is broken after yesterday's merge — find it, fix it, add regression tests"` (coordinator = fable).
2. Fable reads the model catalog in its context, triages the failure, and composes a team on the fly — no agent files involved:
   - `Delegate(model: "kimi", label: "log-digger", system: "You analyze logs and git history to localize regressions…", tools: ["Read","Grep","Glob","Shell"], prompt: "Bisect yesterday's merge range against the failing checkout test…", background: true)` — big-context grunt work, metered pennies, runs in the background.
   - Meanwhile Fable inspects the suspect module itself.
3. Kimi's result lands (bad null-check in `discounts.ts`). Fable judges the fix is mechanical plus tests, so it fans out two cheap workers in parallel:
   - `Delegate(model: "flash", label: "fixer", system: "You apply exactly the specified patch…", prompt: "<precise change spec>")`
   - `Delegate(model: "flash", label: "test-writer", system: "You only add tests, never touch src/…", tools: ["Read","Grep","Write","Shell"], prompt: "Regression tests for <scenario>…")`
4. Fable reviews both diffs itself (that's what the subscription is for), runs the suite, reports. Total metered spend: cents; subscription spend: the judgment calls only. Every choice — which models, what roles, what tool scopes — was the coordinator's, inside the pool/budget guardrails.

**A4. Security domain, end to end (`braid --security`):**

1. You: `braid --security -p "threat-model the new auth flow and harden what it finds"`. Coordinator = Kimi K3; no Anthropic model is involved at any depth.
2. Kimi reads the auth module and produces the threat model itself — this is the design work it's here for, and the work Fable's classifiers would decline.
3. It fans out `flash` children per finding: one traces the session-fixation path through the code, one drafts the hardening patch, one writes regression tests that assert the attack fails. Same broker, same permission rules, same budget slicing as any other delegation.
4. Kimi reviews the patches against its own threat model and reports. Cost: Kimi's coordination tokens plus pennies of Flash.

**A5. Mixed session — the common case:**

1. You: `braid -p "add SSO to the admin panel"` (coordinator = Fable, general domain).
2. Fable designs and implements via `flash` children as usual — but recognizes the security review is outside its domain, so it calls `Delegate(model: "kimi", prompt: "Threat-model this SSO implementation: <diff>")` rather than reviewing it itself.
3. Kimi runs the security review (spawning its own `flash` children if the audit needs legwork), returns findings; Fable folds them into the implementation. One session, both coordinators, each on the work it can actually do.
