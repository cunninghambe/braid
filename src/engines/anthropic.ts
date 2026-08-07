/**
 * Anthropic engine — braid's session driver for `@anthropic-ai/claude-agent-sdk`
 * (SPEC §6.1, §6.2). The SDK spawns and speaks to the locally installed `claude`
 * CLI; this module only feeds it prompts and translates its message stream into
 * braid's engine-agnostic `AgentEvent` union.
 *
 * Load-bearing design constraints:
 *
 *  - **Credentials are not ours.** Auth is whatever the local `claude` install
 *    already has (Max subscription, `claude login`, whatever). This module reads
 *    no environment variable, holds no token, and never sets the SDK's `env`
 *    option — omitting it makes the CLI subprocess inherit the ambient
 *    environment exactly as if the user had run `claude` by hand. This file
 *    never touches the process environment at all, so there is no
 *    code path that could read, log, or forward an Anthropic API key or OAuth
 *    token. A failure to authenticate surfaces as a normal
 *    `{type:"error", error:{code:"auth"}}` event, never a credential prompt.
 *    `anthropic.test.ts` asserts this by scanning this file.
 *  - **Native tools kept, missing tools injected.** Unlike the OpenRouter engine,
 *    this engine does not re-implement Read/Edit/Bash/Glob/Grep — Claude keeps
 *    the SDK's own preset (`tools: {type:"preset", preset:"claude_code"}`). Those
 *    semantics are the parity *reference* the OpenRouter tool runtime was written
 *    against, so substituting braid's copies here would be a regression. What the
 *    CLI does *not* have — `Delegate` above all — is injected through an
 *    in-process MCP server (SPEC §6.2); see "Injected tools" below.
 *  - **One permission config.** `canUseTool` delegates to
 *    `opts.permissions.check()`, the same evaluator the OpenRouter engine uses,
 *    so a single `settings.json` governs both engines identically. `ask` is a
 *    deny in this non-interactive build (with a message that says so).
 *  - **Flat-rate metering.** `usage` events carry token counts only; `costUsd` is
 *    deliberately left `undefined`. Subscription usage has no per-call price, and
 *    inventing one would corrupt the ledger's metered/subscription distinction.
 *  - **`send()` never throws.** Every path terminates the event stream with a
 *    `done` event, mirroring the OpenRouter engine's failure discipline.
 *  - **No sibling imports.** `../types.js`, node builtins, the Agent SDK, and
 *    `@modelcontextprotocol/sdk` (for the injected server) only. The one
 *    `./openrouter.js` import is `import type` — erased at compile time, so the
 *    OpenRouter engine is never loaded on this path; it exists so `RunToolFn`
 *    has exactly one definition rather than two that must be kept in sync.
 *    `approvalScopeFor`/`ApprovalMemory` from `../tools/index.js` are the one
 *    sanctioned RUNTIME import: remembered approvals are a `tools/` concept,
 *    `tools/` never imports `engines/` so there is no cycle to hide, and
 *    already-duplicating the scope algorithm here would let the engine's gate
 *    and the shared runtime's gate drift apart — two versions of "what exactly
 *    did the human say yes to" is a worse failure than the coupling.
 *
 * ── Injected tools (SPEC §6.2, §6.13) ───────────────────────────────────────
 *
 * `SessionOpts.tools` is the session's grant. Tools the CLI already provides
 * are left alone; the rest are exposed to Claude through **in-process MCP
 * servers** handed to the SDK as `Options.mcpServers`, and executed by the same
 * `runTool` the OpenRouter engine uses. Verified against
 * `@anthropic-ai/claude-agent-sdk@0.3.222` (claudeCodeVersion 2.1.222):
 *
 *  - `Options.mcpServers` accepts `{ type: "sdk", name, instance }`
 *    (`McpSdkServerConfigWithInstance`). The SDK's `Query.connectSdkMcpServer`
 *    calls `instance.connect(transport)` with an in-memory transport and
 *    forwards JSON-RPC over the CLI control channel; it never inspects the
 *    instance further, so a low-level `@modelcontextprotocol/sdk` `Server`
 *    serves. We use one deliberately: the SDK's own `createSdkMcpServer`/`tool`
 *    helpers take a **Zod raw shape** and convert it to JSON Schema, and braid's
 *    `ToolDefinition.inputSchema` is already JSON Schema. Round-tripping it
 *    through Zod would be lossy; the low-level server publishes it verbatim.
 *  - The CLI advertises those tools as `mcp__<server>__<tool>`, so `Delegate`
 *    reaches the model as `mcp__braid__Delegate`. `Options.toolAliases` maps the
 *    bare braid name onto it, so a model that emits `Delegate` (which is what
 *    braid's system prompt calls it) still routes correctly.
 *  - `canUseTool` fires for injected tools too, with the prefixed name; it is
 *    mapped back to the braid name before the evaluator sees it, so one rule
 *    (`Delegate`, `mcp__opencode__*`) governs both engines. The evaluator runs
 *    again inside `runTool` — same evaluator, same name, same verdict, so the
 *    second gate can never turn an allow into a spurious denial.
 *  - The call's provider-assigned id arrives as
 *    `params._meta["claudecode/toolUseId"]` and becomes
 *    `ToolInvocation.toolCallId`, which is what populates `spawnedBy` on a
 *    delegated child.
 *
 * ── MCP servers reach Claude through braid's own client (SPEC §6.13) ────────
 *
 * A tool already named `mcp__<server>__<tool>` — one of braid's MCP-registry
 * handlers — is NOT folded into the `braid` server (which would rename it
 * `mcp__braid__mcp__<server>__<tool>` and break naming parity). It goes into an
 * in-process server named `<server>` carrying the bare `<tool>`, so the CLI
 * re-derives the *identical* `mcp__<server>__<tool>` the OpenRouter engine uses.
 *
 * SPEC §6.13's stated plan was to forward the discovered `McpServerConfig`
 * entries verbatim as stdio/http SDK server configs and let the CLI spawn them.
 * That is not what this does, deliberately:
 *
 *  - **`cli/wire.ts` has already connected them.** It builds the MCP registry
 *    and calls `toolHandlers()` before any engine starts, so braid holds a live
 *    client per server. Handing the same `command`/`args` to the SDK would ask
 *    the CLI to start a *second* one — on this machine, a second `ssh` tunnel to
 *    a remote box — with a tool roster that can drift from braid's.
 *  - **Naming and gating are identical by construction**, not by coincidence:
 *    the advertised name, description and JSON Schema are the very
 *    `ToolDefinition` objects the OpenRouter engine sends, and the call is
 *    executed by the same `runTool` behind the same evaluator. A CLI-side
 *    connection would be re-derived from the server, and is invisible to
 *    braid's tool registry, its transcripts, and a delegated child's grant.
 *  - **`_meta: {"anthropic/alwaysLoad": true}`** keeps them out of the CLI's
 *    tool-search deferral. That is what actually made them *reachable*: before
 *    this, the CLI did connect these servers from its own settings, but their
 *    tools sat behind `ToolSearch` and never appeared in the model's roster —
 *    which read, from the outside, as "MCP does not reach this engine".
 *
 * Measured against 0.3.222 on 2026-08-05, and the second point is the one that
 * bites:
 *
 *  1. An `{type:"sdk"}` entry passed under the same name as a server the CLI
 *     discovers from `~/.claude.json` **wins the tool namespace**: `system/init`
 *     lists one `opencode`, and only the proxy's tools appear under
 *     `mcp__opencode__…` (probed with a uniquely-named marker tool).
 *  2. It does **not** stop the CLI *connecting* its own copy. The process tree
 *     of one real `braid -p` run shows `node dist/cli/index.js` with both
 *     `ssh hetzner …` and `node opencode-mcp/index.js` as direct children
 *     (braid's), and the SDK's `claude.exe` child with a second pair of its own.
 *     The CLI's copies are inert — their tools are shadowed by the proxy — but
 *     the processes are real.
 *  3. `strictMcpConfig: true` is the only switch that suppresses them, and it is
 *     all-or-nothing: with it set, `system/init.mcp_servers` contains *only* the
 *     servers braid passed. The claude.ai account connectors (Gmail, Drive,
 *     Notion, Calendar, Microsoft 365 — ~101 tools on this install) go with
 *     them, and braid cannot republish those: they are account-level OAuth proxy
 *     servers, absent from every config file braid reads.
 *
 * So it is off by default. Silently deleting a hundred tools the user already
 * has is a worse failure than a duplicate stdio process whose output nothing
 * reads, and the deliverable — the same `mcp__server__tool` names, in the
 * roster, behind the same evaluator, on both engines — holds either way. Set
 * `strictMcpConfig` when you want the Anthropic session's MCP surface to be
 * exactly braid's and nothing more; `cli/wire.ts` sets it when braid's MCP layer
 * is off entirely, where "no MCP" has to mean no MCP.
 *
 * The remaining asymmetry, stated rather than hidden: tools the CLI carries and
 * braid cannot (the account connectors, and any server braid discovered but
 * failed to connect) exist on this engine and not on OpenRouter. They are still
 * gated by `canUseTool`, so they are never *less* governed than a braid tool —
 * they are just not part of the shared roster.
 */

import { createHash, randomUUID } from "node:crypto";

import type {
  AgentDefinition as SdkAgentDefinition,
  CanUseTool,
  McpServerConfig as SdkMcpServerConfig,
  Options as SdkOptions,
  PermissionMode as SdkPermissionMode,
  PermissionResult as SdkPermissionResult,
  Query as SdkQuery,
  SDKAssistantMessage,
  SDKMessage,
  SDKUserMessage,
  SettingSource as SdkSettingSource,
} from "@anthropic-ai/claude-agent-sdk";

import type {
  AgentEvent,
  AgentSession,
  ContentBlock,
  Engine,
  EngineId,
  HarnessError,
  PermissionDecision,
  ResolvedModel,
  SessionOpts,
  SessionRef,
  StopReason,
  ToolDefinition,
  TurnUsage,
  UserInput,
} from "../types.js";
// Type-only: erased at compile time, so this never loads the OpenRouter engine.
import type { RunToolFn, ToolInvocation } from "./openrouter.js";
// The one sanctioned runtime import from a sibling module (module header):
// remembered approvals are a tools/ concept, and the scope must be the very
// one the shared runtime uses or the two gates drift apart.
import { approvalScopeFor, type ApprovalMemory } from "../tools/index.js";

// ─────────────────────────────────────────────────────────────────────────────
// Injected dependencies
// ─────────────────────────────────────────────────────────────────────────────

/** `@anthropic-ai/claude-agent-sdk`'s `query()`, narrowed to what we call. */
export type SdkQueryFn = (params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options?: SdkOptions;
}) => SdkQuery;

export interface AnthropicEngineDeps {
  /**
   * SDK entry point. Defaults to a lazy `import("@anthropic-ai/claude-agent-sdk")`
   * so constructing the engine (and importing this module) never loads the
   * ~1 MB SDK bundle or touches the filesystem. Tests inject a fake.
   */
  query?: SdkQueryFn;
  /** Overridable for deterministic session ids in tests. */
  newSessionId?: () => string;
  /**
   * Which on-disk settings the CLI loads (SPEC §6.2). Defaults to
   * `["user", "project"]` so shared skills/knowledge and the shared permission
   * rules load natively. Outcomes do not depend on this: `canUseTool` is the
   * backstop and reads braid's own evaluator, which parses the same files.
   */
  settingSources?: SdkSettingSource[];
  /** Explicit `claude` binary; the SDK's bundled one is used when unset. */
  pathToClaudeCodeExecutable?: string;
  /**
   * How many proxied MCP tools may be pinned into every prompt before the
   * engine stops stamping `anthropic/alwaysLoad` and lets the SDK defer them
   * behind tool search.
   *
   * Mirrors `config.mcp.deferLoadingAbove` (default 40). Pinning is not free:
   * each published schema costs roughly 400 input tokens on every turn, so an
   * unbounded roster silently taxes the whole session. braid's own tools are
   * always pinned regardless — a coordinator that cannot see `Delegate` will
   * never search for it.
   */
  alwaysLoadLimit?: number;
  /** Extra roots the CLI may read (the `--add-dir` equivalent). */
  additionalDirectories?: string[];
  /**
   * Shared tool runtime — the same function the OpenRouter engine takes.
   *
   * This is what makes `SessionOpts.tools` mean anything on this side. Without
   * it the engine has nothing to execute an injected tool *with*, so it injects
   * nothing and the session runs on Claude's native tools alone (which is the
   * pre-§6.2 behaviour, and still a correct — if reduced — session).
   */
  runTool?: RunToolFn;
  /**
   * Does the CLI already provide a tool by this name?  Such tools are left to
   * the CLI and never injected, because the native implementations are the
   * parity reference braid's own copies were written against.
   *
   * The default answers yes for `NATIVE_TOOL_NAMES` and nothing else. In
   * particular it answers **no** for `mcp__…` names even though the CLI reads
   * the same `~/.claude.json` / `<project>/.mcp.json` braid's MCP discovery
   * does. Deferring to the CLI there was the old behaviour and it was wrong in
   * practice: the CLI's copies of those tools are deferred behind `ToolSearch`,
   * so they never reach the model's roster, and their names/schemas come from a
   * connection braid does not own. Braid proxies them instead (module header).
   */
  isNativeTool?: (name: string) => boolean;
  /**
   * How a session's remembered approvals are consulted.
   *
   * `canUseTool` gates the CLI's NATIVE tools here, before `runTool` — so the
   * approval loop in the shared runtime never sees them, and without this the
   * `a` answer would be lost (the prompt said it would remember, then asked
   * again next time). This reads the session's ONE `ApprovalMemory`, the same
   * instance the shared runtime writes through (see `ToolContextStore`), so a
   * remembered grant is one set whether it was given on a native tool or an
   * injected one.
   *
   * Keyed by session id because the id can reconcile mid-turn (the CLI reports
   * the id it actually used) and the memory is per-session by construction.
   * Absent — headless, delegated child, daemon — the engine behaves exactly as
   * before: `ask` prompts when an approver exists, denies otherwise.
   *
   * See `ApprovalMemory`/`approvalScopeFor` in `src/tools/index.js`.
   */
  approvalMemory?: (sessionId: string) => ApprovalMemory;
  /**
   * Name of the in-process MCP server carrying braid's own injected tools
   * (`Delegate` and friends). Becomes the `mcp__<name>__<tool>` prefix Claude
   * sees for them. Default `"braid"`. Tools that already carry an
   * `mcp__<server>__` prefix keep their own server name instead.
   */
  injectedServerName?: string;
  /**
   * Extra MCP servers to hand the SDK. Servers braid builds for this session
   * are merged over this map and win on a key collision.
   */
  mcpServers?: Record<string, SdkMcpServerConfig>;
  /**
   * Forbid the CLI from loading MCP configuration of its own (`.mcp.json`,
   * user settings, plugins, account connectors), so the session sees exactly
   * the servers braid hands it and nothing else. Maps to `--strict-mcp-config`.
   *
   * This is also the only way to stop the CLI opening its own duplicate
   * connection to a stdio server braid has already spawned — see the module
   * header for the measurement and for why it is nonetheless off by default.
   * `cli/wire.ts` turns it on when braid's MCP layer is disabled, where "no
   * MCP" must mean no MCP on either engine.
   */
  strictMcpConfig?: boolean;
  /** Native sub-agent definitions for Claude-model delegation (§6.2). */
  agents?: Record<string, SdkAgentDefinition>;
  /** Skill filter; unset leaves the CLI's own defaults in place. */
  skills?: string[] | "all";
  /** Safety cap on agentic turns inside one `send()`. Unset = SDK default. */
  maxTurns?: number;
  /** Permission mode. Defaults to `"default"`, which routes through canUseTool. */
  permissionMode?: SdkPermissionMode;
  /** CLI stderr sink, for `braid doctor` style diagnostics. */
  stderr?: (data: string) => void;
}

// ─────────────────────────────────────────────────────────────────────────────
// Injected tools
// ─────────────────────────────────────────────────────────────────────────────

/** Default `mcp__<name>__…` prefix for the in-process server. */
const DEFAULT_INJECTED_SERVER = "braid";

/** Version reported to the CLI on MCP `initialize`. Cosmetic. */
const INJECTED_SERVER_VERSION = "1.0.0";

/** Mirrors `config.mcp.deferLoadingAbove`. See `AnthropicEngineDeps.alwaysLoadLimit`. */
const DEFAULT_ALWAYS_LOAD_LIMIT = 40;

/**
 * Tool names the bundled Claude Code CLI provides on its own.
 *
 * Captured from `system/init.tools` of `@anthropic-ai/claude-agent-sdk@0.3.222`
 * (claudeCodeVersion 2.1.222) on 2026-08-05, with the `mcp__…` entries removed
 * — those come from the user's configured servers, not from the CLI, and are
 * handled by `parseMcpToolName` + `selectInjectedTools` instead. A few names the
 * CLI ships but this install did not advertise (`BashOutput`, `KillShell`,
 * `MultiEdit`, `TodoWrite`, `SlashCommand`) are included so a braid tool of
 * that name would defer to the native one rather than shadow it.
 *
 * This is a snapshot, not a contract: a CLI upgrade can change it. It is only
 * ever used to *skip* injection, so the failure mode of a stale entry is a
 * braid tool that silently does not reach Claude — override `isNativeTool` if
 * that ever bites.
 */
export const NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Artifact",
  "AskUserQuestion",
  "Bash",
  "BashOutput",
  "CronCreate",
  "CronDelete",
  "CronList",
  "DesignSync",
  "Edit",
  "EnterPlanMode",
  "EnterWorktree",
  "ExitPlanMode",
  "ExitWorktree",
  "Glob",
  "Grep",
  "KillShell",
  "ListMcpResourcesTool",
  "Monitor",
  "MultiEdit",
  "NotebookEdit",
  "PowerShell",
  "PushNotification",
  "Read",
  "ReadMcpResourceDirTool",
  "ReadMcpResourceTool",
  "RemoteTrigger",
  "ReportFindings",
  "ScheduleWakeup",
  "SendMessage",
  "Skill",
  "SlashCommand",
  "Task",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskOutput",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
]);

/** A tool braid hands to Claude through an in-process MCP server. */
interface InjectedTool {
  /** braid's own name — what permission rules and `runTool` are keyed on. */
  braidName: string;
  /** What the model sees: `mcp__<serverName>__<serverTool>`. */
  exposedName: string;
  /** Which in-process server publishes it. */
  serverName: string;
  /** Its name *within* that server (unprefixed). */
  serverTool: string;
  definition: ToolDefinition;
}

/** See `AnthropicEngineDeps.isNativeTool`. */
export function defaultIsNativeTool(): (name: string) => boolean {
  return (name) => NATIVE_TOOL_NAMES.has(name);
}

/** Legal MCP server name — what survives the `mcp__<server>__<tool>` round-trip. */
const SERVER_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/** MCP server names are `[a-zA-Z0-9_-]`; anything else becomes `_`. */
function sanitizeServerName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : DEFAULT_INJECTED_SERVER;
}

/**
 * Split an `mcp__<server>__<tool>` name that braid's MCP registry minted.
 *
 * The separator is the FIRST `__` after the prefix: server names may contain
 * single underscores (`claude_ai_Gmail`) and tool names may contain `__`, so
 * splitting on the last one — or on every one — mis-parses both.
 *
 * Returns `undefined` unless the result round-trips exactly, i.e. the server
 * segment is a legal MCP server name and the tool segment is non-empty. A name
 * that does not round-trip is better published under the `braid` server (where
 * `toolAliases` still routes the original name) than under a mangled server
 * name that would silently differ from what the OpenRouter engine advertises.
 */
export function parseMcpToolName(
  name: string,
): { server: string; tool: string } | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const cut = rest.indexOf("__");
  if (cut <= 0) return undefined;
  const server = rest.slice(0, cut);
  const tool = rest.slice(cut + 2);
  if (tool.length === 0 || !SERVER_NAME_RE.test(server)) return undefined;
  return { server, tool };
}

/**
 * The slice of `@modelcontextprotocol/sdk` the injected server needs, loaded on
 * demand so a session with nothing to inject never pays for the import.
 */
interface McpServerKit {
  Server: typeof import("@modelcontextprotocol/sdk/server/index.js").Server;
  ListToolsRequestSchema: typeof import("@modelcontextprotocol/sdk/types.js").ListToolsRequestSchema;
  CallToolRequestSchema: typeof import("@modelcontextprotocol/sdk/types.js").CallToolRequestSchema;
}

async function loadMcpServerKit(): Promise<McpServerKit> {
  const [server, types] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/index.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  return {
    Server: server.Server,
    ListToolsRequestSchema: types.ListToolsRequestSchema,
    CallToolRequestSchema: types.CallToolRequestSchema,
  };
}

/**
 * The id of the `tool_use` block this MCP call is servicing.
 *
 * The CLI threads it through `params._meta["claudecode/toolUseId"]` (verified
 * live against 0.3.222). The fallbacks keep `ToolInvocation.toolCallId` a real,
 * unique string if a future CLI stops sending it — a delegation tree with a
 * synthetic parent id is still reconstructable; an empty one is not.
 */
function injectedToolCallId(meta: unknown, requestId: unknown): string {
  if (meta && typeof meta === "object") {
    const id = (meta as Record<string, unknown>)["claudecode/toolUseId"];
    if (typeof id === "string" && id.length > 0) return id;
  }
  if (typeof requestId === "string" || typeof requestId === "number") {
    return `mcp_${String(requestId)}`;
  }
  return `mcp_${randomUUID()}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Engine
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Session-keyed destination for arming native in-process sub-agents (SPEC §6.7
 * "Optimization (not yet built)").
 *
 * The composition root's `nativeAgents` hook forwards to this surface (e.g.
 * `host.registerNativeAgentForSession(parentSessionId, name, def)`), and it is
 * the same method a broker-facing `session.registerNativeAgent` call lands in.
 * The lookup is keyed by the session's CURRENT id, which the engine re-keys the
 * moment `system/init` reconciles it, so a registration after the settle always
 * finds its session. Anything that does not carry this method is not a
 * native-route host and is simply never armed.
 */
export interface NativeAgentHost {
  /**
   * Arm an SDK `agents` definition with the live session whose current id is
   * `sessionId`. The definition's `tools` are expected to be EXACTLY the
   * broker's intersected grant — the engine applies and forwards them verbatim
   * and never widens.
   */
  registerNativeAgentForSession(sessionId: string, name: string, def: SdkAgentDefinition): void;
}

class AnthropicEngine implements Engine, NativeAgentHost {
  readonly id: EngineId = "anthropic";

  /** Live sessions, keyed by their CURRENT session id (re-keyed on `system/init`). */
  private readonly sessions = new Map<string, AnthropicSession>();

  constructor(private readonly deps: AnthropicEngineDeps) {}

  async startSession(opts: SessionOpts): Promise<AgentSession> {
    // Lazy session tracking: native agents arm against a session by id, and
    // the id is only stable once the CLI reports it — the broker registers
    // after that settle (a Delegate call is a mid-turn event), so re-keying
    // the map the moment `system/init` reconciles the id is what makes the
    // lookup succeed.
    const session = new AnthropicSession(this.deps, opts, (nextId, priorId) => {
      if (priorId === nextId) return;
      this.sessions.delete(priorId);
      this.sessions.set(nextId, session);
    });
    this.sessions.set(session.ref.sessionId, session);
    return session;
  }

  registerNativeAgentForSession(sessionId: string, name: string, def: SdkAgentDefinition): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.registerNativeAgent(name, def);
      return;
    }
    // No matching live session (id not settled, or the lookup ran on the wrong
    // engine): drop the registration rather than mis-arm a sibling session.
    // Best-effort by design — the broker falls through to its own path only
    // when a session genuinely exists to arm under its real id.
  }
}

/** Build the Anthropic engine. Cheap and side-effect free. */
export function createAnthropicEngine(deps: AnthropicEngineDeps = {}): Engine & NativeAgentHost {
  return new AnthropicEngine(deps);
}

// ─────────────────────────────────────────────────────────────────────────────
// Turn bookkeeping
// ─────────────────────────────────────────────────────────────────────────────

interface TurnState {
  /** Assistant text emitted this turn, concatenated across messages. */
  text: string;
  /** Assistant message ids whose text already went out as stream deltas. */
  streamed: Set<string>;
  /** The message id currently being streamed (from `message_start`). */
  streamingId: string | undefined;
  /** tool_use id → tool name, so `tool_result` can be labelled. */
  toolNames: Map<string, string>;
  refusal: { category?: string; explanation?: string } | undefined;
  /** Terminal failure for this turn; emitted once. */
  failure: HarnessError | undefined;
  /** True once the failure has been yielded, so `done` does not repeat it. */
  errorEmitted: boolean;
  /** Stop reason from a *successful* result message. */
  resultStop: StopReason | undefined;
  /** `result.result` — used only when no assistant text was captured. */
  resultText: string;
  /** Set when the result message arrives; ends the read loop. */
  finished: boolean;
}

function newTurn(): TurnState {
  return {
    text: "",
    streamed: new Set<string>(),
    streamingId: undefined,
    toolNames: new Map<string, string>(),
    refusal: undefined,
    failure: undefined,
    errorEmitted: false,
    resultStop: undefined,
    resultText: "",
    finished: false,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Session
// ─────────────────────────────────────────────────────────────────────────────

class AnthropicSession implements AgentSession {
  readonly model: ResolvedModel;

  private readonly sessionRef: SessionRef;
  /** Push-based prompt channel: streaming-input mode keeps one CLI alive. */
  private prompts: PromptStream;
  private query: SdkQuery | undefined;
  private controller: AbortController;
  private unlink: () => void;
  private interrupted = false;
  private disposed = false;
  /** The CLI's own session id, adopted from `system/init`; drives resume. */
  private sdkSessionId: string | undefined;

  /** `mcp__<server>__<tool>` prefix for tools braid injects. */
  private readonly injectedServerName: string;
  /** Proxied-tool budget for `anthropic/alwaysLoad`; see the deps field. */
  private readonly alwaysLoadLimit: number;
  /** Injected tools, keyed by the name the model and `canUseTool` see. */
  private readonly injected: ReadonlyMap<string, InjectedTool>;
  /**
   * Native in-process sub-agent definitions armed by the broker for THIS
   * session (SPEC §6.7 optimization). Merged into `Options.agents` on every
   * query rebuild, where the CLI's own `Task` tool runs them in-process.
   *
   * Registered per-request with the broker's exact intersection, so a native
   * child is never handed a wider grant than the broker would have given it.
   * The SDK applies the `agents` option at query start — a registration made
   * mid-query takes effect from the next rebuild (the resume path) — which is
   * why the broker arms before returning, not as a side effect of a later
   * turn.
   */
  private readonly nativeAgents = new Map<string, SdkAgentDefinition>();

  constructor(
    private readonly deps: AnthropicEngineDeps,
    private readonly opts: SessionOpts,
    private readonly onIdSettled?: (nextId: string, priorId: string) => void,
  ) {
    this.model = opts.model;
    this.sessionRef = opts.resumeFrom ?? {
      sessionId: (deps.newSessionId ?? randomUUID)(),
      projectHash: hashProject(opts.cwd),
    };
    if (opts.resumeFrom) this.sdkSessionId = opts.resumeFrom.sessionId;

    this.prompts = new PromptStream();
    this.controller = new AbortController();
    this.unlink = () => undefined;

    this.injectedServerName = sanitizeServerName(
      deps.injectedServerName ?? DEFAULT_INJECTED_SERVER,
    );
    this.alwaysLoadLimit = deps.alwaysLoadLimit ?? DEFAULT_ALWAYS_LOAD_LIMIT;
    this.injected = this.selectInjectedTools();
  }

  /**
   * Arm a native SDK sub-agent definition on this session. The broker is the
   * only caller, and it supplies the definition ready-shrunk to its own
   * intersection; this method stores it verbatim (never intersecting again,
   * never widening).
   */
  registerNativeAgent(name: string, def: SdkAgentDefinition): void {
    this.nativeAgents.set(name, def);
  }

  /**
   * Split `opts.tools` into "the CLI already has this" and "braid must supply
   * it", and decide which in-process server publishes each of the latter.
   * Stable for the life of the session: the tool list is part of the
   * cache-relevant prefix and must not move between query rebuilds.
   *
   * A tool already named `mcp__<server>__<tool>` keeps that exact name by being
   * published as `<tool>` on a server named `<server>` — see the module header.
   * Everything else lands on the `braid` server under its bare name.
   *
   * Keyed by exposed name, first writer wins. That matters in exactly one case:
   * an upstream MCP server literally named `braid`, whose `mcp__braid__X` would
   * collide with a braid tool named `X`. `opts.tools` puts braid's own tools
   * first (built-ins, then `Delegate`, then MCP handlers), so braid's own tool
   * keeps the name and the upstream one is dropped rather than shadowing it.
   */
  private selectInjectedTools(): ReadonlyMap<string, InjectedTool> {
    const injected = new Map<string, InjectedTool>();
    // No runtime to execute them with ⇒ advertising them would produce tool
    // calls that can only fail. Better to run on the native tools alone.
    if (!this.deps.runTool) return injected;

    const isNative = this.deps.isNativeTool ?? defaultIsNativeTool();

    for (const definition of this.opts.tools) {
      if (isNative(definition.name)) continue;

      const upstream = parseMcpToolName(definition.name);
      const serverName = upstream ? upstream.server : this.injectedServerName;
      const serverTool = upstream ? upstream.tool : definition.name;
      const exposedName = `mcp__${serverName}__${serverTool}`;
      if (injected.has(exposedName)) continue;

      injected.set(exposedName, {
        braidName: definition.name,
        exposedName,
        serverName,
        serverTool,
        definition,
      });
    }
    return injected;
  }

  private settingSources(): SdkSettingSource[] {
    return this.deps.settingSources ?? ["user", "project"];
  }

  /**
   * Live reference. `sessionId` is reconciled once with the id the CLI reports
   * on `system/init`, because that id — not ours — is what `resume` accepts.
   */
  get ref(): SessionRef {
    return this.sessionRef;
  }

  // ── public API ────────────────────────────────────────────────────────────

  async *send(input: UserInput): AsyncIterable<AgentEvent> {
    if (this.disposed) {
      yield errorEvent({
        code: "internal",
        message: "session has been disposed",
        retryable: false,
      });
      yield { type: "done", stopReason: "error", text: "" };
      return;
    }

    this.interrupted = false;
    const turn = newTurn();
    const prompt = toSdkUserMessage(input);

    // Set once the SDK stream is at a clean turn boundary. Until then, a caller
    // that abandons this iterator (an early `break` in a for-await) must not
    // leave a half-read turn — or a live subprocess — behind.
    let atBoundary = false;

    try {
      try {
        // One retry, and only for a CLI that was already gone before it said
        // anything: `ensureQuery` then rebuilds the query with `resume`, so the
        // conversation survives a subprocess that exited between turns.
        let attempt = 0;
        attempts: for (;;) {
          attempt += 1;
          const query = await this.ensureQuery();
          this.prompts.push(prompt);
          let received = 0;

          for (;;) {
            let step: IteratorResult<SDKMessage, void>;
            try {
              step = await query.next();
            } catch (err) {
              this.retireQuery();
              if (this.isAbort(err)) this.interrupted = true;
              else turn.failure = classifyThrown(err);
              break attempts;
            }

            if (step.done) {
              this.retireQuery();
              if (turn.finished || turn.failure || this.interrupted) break attempts;
              if (received === 0 && attempt < 2) continue attempts;
              turn.failure = {
                code: "protocol",
                message:
                  "the Claude Code session ended before producing a result message",
                retryable: true,
              };
              break attempts;
            }

            received += 1;
            for (const event of this.handle(step.value, turn)) {
              if (event.type === "error") turn.errorEmitted = true;
              yield event;
            }
            if (turn.finished) break attempts;
          }
        }
      } catch (err) {
        // Belt and braces: send() is contractually non-throwing.
        this.retireQuery();
        if (this.isAbort(err)) this.interrupted = true;
        else if (!turn.failure) turn.failure = classifyThrown(err);
      }
      atBoundary = true;
    } finally {
      if (!atBoundary) this.abandon();
    }

    if (turn.failure && !turn.errorEmitted) {
      turn.errorEmitted = true;
      yield errorEvent(turn.failure);
    }

    const text = turn.text.length > 0 ? turn.text : turn.resultText;
    yield { type: "done", stopReason: this.stopReason(turn), text };
  }

  async interrupt(): Promise<void> {
    this.interrupted = true;
    const query = this.query;
    if (!query) return;
    try {
      await query.interrupt();
    } catch {
      // An interrupt the CLI cannot service: fall back to tearing the process
      // down, which unblocks the pending read in send().
      this.retireQuery();
      try {
        query.close();
      } catch {
        // Already gone.
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.interrupted = true;
    const query = this.query;
    this.retireQuery();
    if (query) {
      try {
        query.close();
      } catch {
        // Already gone.
      }
    }
    // Last resort against an orphaned child: the SDK wires this controller to
    // the subprocess, so aborting kills anything close() did not.
    this.controller.abort(new Error("disposed"));
  }

  // ── query lifecycle ───────────────────────────────────────────────────────

  private async ensureQuery(): Promise<SdkQuery> {
    const existing = this.query;
    if (existing) return existing;

    this.prompts = new PromptStream();
    this.controller = new AbortController();
    this.unlink = linkSignal(this.opts.abortSignal, this.controller);
    this.controller.signal.addEventListener(
      "abort",
      () => {
        this.interrupted = true;
      },
      { once: true },
    );

    const queryFn = this.deps.query ?? (await loadSdkQuery());
    const query = queryFn({ prompt: this.prompts, options: await this.buildOptions() });
    this.query = query;
    return query;
  }

  /**
   * The caller walked away mid-turn. Tear the CLI down rather than leave a
   * half-read stream (whose leftovers would corrupt the next turn) or an
   * orphaned subprocess; the next `send()` resumes by session id.
   */
  private abandon(): void {
    const query = this.query;
    this.retireQuery();
    if (!query) return;
    try {
      query.close();
    } catch {
      // Already gone.
    }
  }

  /** Drop our handle to the CLI; the next send() starts a resumed session. */
  private retireQuery(): void {
    this.query = undefined;
    this.prompts.close();
    this.unlink();
    this.unlink = () => undefined;
  }

  /**
   * Options are rebuilt per query rather than cached because `resume` changes
   * once the CLI reports its session id. Everything cache-relevant — the system
   * prompt, the model, the tool preset — is byte-identical across rebuilds.
   */
  private async buildOptions(): Promise<SdkOptions> {
    const options: SdkOptions = {
      // A bare string is a *full* custom system prompt. The alternative,
      // `{type:"preset", preset:"claude_code", append}`, prepends the CLI's own
      // preset — including sections that vary per invocation — which would both
      // break the byte-stable prefix and diverge from what the OpenRouter
      // engine sends for the same session.
      systemPrompt: this.opts.system,
      model: this.opts.model.id,
      cwd: this.opts.cwd,
      // Claude keeps its native tools; braid does not substitute its own.
      // `allowedTools`/`disallowedTools` stay unset for the same reason —
      // either one would start subtracting from the native preset.
      tools: { type: "preset", preset: "claude_code" },
      canUseTool: this.canUseTool,
      permissionMode: this.deps.permissionMode ?? "default",
      settingSources: this.settingSources(),
      includePartialMessages: true,
      abortController: this.controller,
    };

    if (this.sdkSessionId) options.resume = this.sdkSessionId;
    else if (isUuid(this.sessionRef.sessionId)) {
      // Keep braid's ref and the CLI's transcript on the same id from turn one.
      options.sessionId = this.sessionRef.sessionId;
    }

    if (this.deps.pathToClaudeCodeExecutable) {
      options.pathToClaudeCodeExecutable = this.deps.pathToClaudeCodeExecutable;
    }
    if (this.deps.additionalDirectories) {
      options.additionalDirectories = this.deps.additionalDirectories;
    }
    const injectedServers = await this.buildInjectedServers();
    if (this.deps.mcpServers || Object.keys(injectedServers).length > 0) {
      // Braid's servers are merged last so they win on a key collision — and,
      // in the CLI, so a proxied `<server>` replaces the same-named entry the
      // CLI would otherwise have spawned from `~/.claude.json`/`.mcp.json`.
      options.mcpServers = { ...this.deps.mcpServers, ...injectedServers };
    }
    // The model is told about `Delegate`; the CLI advertises
    // `mcp__braid__Delegate`. This routes the bare name onto the real one
    // instead of failing the call as an unknown tool. Proxied MCP tools need no
    // entry: their braid name and their exposed name are the same string.
    const aliases: Record<string, string> = {};
    for (const tool of this.injected.values()) {
      if (tool.braidName !== tool.exposedName) aliases[tool.braidName] = tool.exposedName;
    }
    if (Object.keys(aliases).length > 0) options.toolAliases = aliases;

    if (this.deps.strictMcpConfig) options.strictMcpConfig = true;

    // Native sub-agents: engine-wide definitions from `deps.agents` (none today)
    // plus whatever the broker has armed on THIS session, session arm-overs
    // winning on a name collision. A copy is spread, never the live map, so a
    // mid-query registration (a native delegation returns before the turn ends)
    // cannot mutate the object already handed to a running query — the next
    // rebuild is what sees it, which is exactly the SDK's boundary: `agents` is
    // part of the query's init config, applied at query start.
    if (this.deps.agents || this.nativeAgents.size > 0) {
      options.agents = { ...this.deps.agents, ...Object.fromEntries(this.nativeAgents) };
    }
    if (this.deps.skills) options.skills = this.deps.skills;
    if (this.deps.maxTurns !== undefined) options.maxTurns = this.deps.maxTurns;
    if (this.deps.stderr) options.stderr = this.deps.stderr;
    if (this.opts.label) options.title = this.opts.label;

    // `env` is deliberately never set. Setting it would REPLACE the subprocess
    // environment, which would mean reading and re-forwarding whatever auth the
    // user's shell carries. Omitting it makes the CLI inherit it untouched.
    return options;
  }

  // ── injected tools ────────────────────────────────────────────────────────

  /**
   * Build the in-process MCP servers carrying `this.injected`, one per
   * `serverName` group: `braid` for braid's own tools, and one named after each
   * upstream MCP server whose tools braid's client already holds.
   *
   * Fresh instances per query: the SDK binds an instance to one transport, and
   * a rebuilt query (the resume path) gets a new one. The *advertised* tool list
   * is byte-identical across rebuilds, which is what prompt caching cares about.
   *
   * Returns `{}` when there is nothing to inject, so a session whose grant the
   * CLI already covers never configures an MCP server at all.
   */
  private async buildInjectedServers(): Promise<Record<string, SdkMcpServerConfig>> {
    if (this.injected.size === 0) return {};

    const groups = new Map<string, InjectedTool[]>();
    for (const tool of this.injected.values()) {
      const bucket = groups.get(tool.serverName);
      if (bucket) bucket.push(tool);
      else groups.set(tool.serverName, [tool]);
    }

    const kit = await loadMcpServerKit();
    const servers: Record<string, SdkMcpServerConfig> = {};
    // `alwaysLoad` pins a tool's schema into every prompt. That is right for
    // braid's own handful, and wrong for a large proxied roster: on this
    // machine the CLI also contributes claude.ai connector tools, so stamping
    // every proxied tool put 30+ schemas in front of every turn (~400 tokens
    // each, measured). Past the configured threshold, let the SDK's own
    // tool-search deferral do its job — the same discipline `deferLoadingAbove`
    // already applies on the OpenRouter side.
    const proxiedCount = [...groups].reduce(
      (n, [name, members]) => (name === this.injectedServerName ? n : n + members.length),
      0,
    );
    const pinProxied = proxiedCount <= this.alwaysLoadLimit;
    for (const [serverName, members] of groups) {
      servers[serverName] = this.buildInjectedServer(kit, serverName, members, pinProxied);
    }
    return servers;
  }

  /** One in-process MCP server publishing `members` under `serverName`. */
  private buildInjectedServer(
    kit: McpServerKit,
    serverName: string,
    members: readonly InjectedTool[],
    pinProxied: boolean,
  ): SdkMcpServerConfig {
    const isBraidsOwn = serverName === this.injectedServerName;
    const server = new kit.Server(
      { name: serverName, version: INJECTED_SERVER_VERSION },
      {
        capabilities: { tools: {} },
        instructions: isBraidsOwn
          ? "Tools provided by the braid harness itself. They behave exactly as " +
            "described in the session's system prompt, where they are referred to " +
            "by their unprefixed names."
          : `Tools from the "${serverName}" MCP server, relayed by the braid ` +
            `harness over its own connection to that server so both of braid's ` +
            `engines see the same tools under the same names.`,
      },
    );

    const tools = members.map((tool) => ({
      name: tool.serverTool,
      description: tool.definition.description,
      // Published verbatim — braid's schemas are already JSON Schema, and the
      // whole point of the low-level server is not to rewrite them.
      inputSchema: tool.definition.inputSchema as { type: "object" },
      ...(tool.definition.readOnly === true
        ? { annotations: { readOnlyHint: true } }
        : {}),
      // braid's own tools are always pinned: a coordinator that cannot see
      // `Delegate` in its prompt will never think to look for it. Proxied MCP
      // tools are pinned only while the roster is small enough to be worth the
      // per-turn tokens (see `pinProxied`).
      ...(isBraidsOwn || pinProxied ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
    }));

    server.setRequestHandler(kit.ListToolsRequestSchema, () => ({ tools }));
    server.setRequestHandler(kit.CallToolRequestSchema, async (request, extra) => {
      const result = await this.callInjectedTool(
        `mcp__${serverName}__${request.params.name}`,
        request.params.arguments,
        injectedToolCallId(request.params._meta, extra.requestId),
      );
      return {
        content: [{ type: "text" as const, text: result.output }],
        isError: result.isError,
      };
    });

    return {
      type: "sdk",
      name: serverName,
      // The Agent SDK types `instance` as its own bundled `McpServer`, but at
      // runtime it only ever calls `instance.connect(transport)` — which the
      // low-level `Server` implements identically. Verified against 0.3.222.
      instance: server as unknown as Extract<
        SdkMcpServerConfig,
        { type: "sdk" }
      >["instance"],
    };
  }

  /**
   * Execute one injected tool call through the shared runtime.
   *
   * `exposedName` is the full `mcp__<server>__<tool>` the model called; the
   * lookup maps it back to the name the rest of the harness knows the tool by,
   * which for a proxied MCP tool is the same string and for `Delegate` is the
   * bare one.
   *
   * Never throws: an MCP handler that rejects surfaces to the model as a
   * transport-level error instead of a recoverable tool result.
   */
  private async callInjectedTool(
    exposedName: string,
    args: unknown,
    toolCallId: string,
  ): Promise<{ output: string; isError: boolean }> {
    const runTool = this.deps.runTool;
    const tool = this.injected.get(exposedName);
    if (!runTool || !tool) {
      return { output: `Unknown tool: ${exposedName}`, isError: true };
    }

    const invocation: ToolInvocation = {
      toolCallId,
      sessionRef: this.sessionRef,
      cwd: this.opts.cwd,
      depth: this.opts.depth,
      permissions: this.opts.permissions,
      // Read at call time, not at build time: `interrupt()`/`dispose()` swap the
      // controller between queries, and a tool must observe the live one.
      abortSignal: this.controller.signal,
    };
    if (this.opts.label !== undefined) invocation.label = this.opts.label;

    try {
      const result = await runTool(tool.braidName, args ?? {}, invocation);
      return { output: result.output, isError: result.isError };
    } catch (err) {
      return {
        output: `${tool.braidName} failed: ${describe(err)}`,
        isError: true,
      };
    }
  }

  // ── permissions ───────────────────────────────────────────────────────────

  /**
   * The SDK's tool gate, wired to braid's shared evaluator so one settings.json
   * governs both engines. Arrow property: the SDK calls it unbound.
   *
   * Injected tools arrive here under their `mcp__<server>__<tool>` name; they
   * are mapped back to the braid name first, so a rule written as `Delegate`
   * matches on this engine exactly as it does on the OpenRouter one. Without
   * that mapping every injected tool would fall through to the default `ask`
   * verdict and be denied — the "spurious denial" the double gate must not
   * cause. The second gate, inside `runTool`, then re-checks the same name with
   * the same evaluator and necessarily agrees.
   */
  private readonly canUseTool: CanUseTool = async (
    toolName,
    input,
  ): Promise<SdkPermissionResult> => {
    const name = this.injected.get(toolName)?.braidName ?? toolName;
    let decision: PermissionDecision;
    try {
      decision = this.opts.permissions.check(name, input);
    } catch (err) {
      // The evaluator contract says it never throws; if it does, fail closed.
      return {
        behavior: "deny",
        message:
          `Permission check for ${name} failed: ${describe(err)}. ` +
          `Denied because braid cannot confirm this call is allowed.`,
      };
    }

    if (decision.verdict === "allow") {
      return { behavior: "allow", updatedInput: input };
    }

    const rule = decision.rule ? ` (rule: ${decision.rule})` : "";
    const reason = decision.reason ? `: ${decision.reason}` : "";

    if (decision.verdict === "deny") {
      return {
        behavior: "deny",
        message: `Permission denied for ${name}${rule}${reason}`,
      };
    }

    // `ask`. Route it to the session's approver when there is one.
    //
    // This engine gates the CLI's NATIVE tools here, before `runTool` — so the
    // approval path in the shared runtime never sees them. Denying outright
    // made the prompt unreachable on the default coordinator (`fable` is an
    // Anthropic model), which is exactly the case the approval loop exists for.
    // Absent an approver — headless, delegated child, daemon — this still
    // denies, and that absence is what keeps a sub-agent from escalating.
    //
    // Remembered approvals short-circuit here the same way they do in the
    // shared runtime: the scope is the exact call the human saw, minted by the
    // SAME `approvalScopeFor` and stored in the session's ONE `ApprovalMemory`
    // (the dep), so an `a` granted on a native tool and one granted on an
    // injected tool are a single set. The evaluator already ran above, so a
    // `deny` rule answered first and a memory hit cannot outvote it — and a hit
    // allows even with no approver present, because the human already answered
    // this exact question earlier in the session.
    const approve = this.opts.requestApproval;
    const scope = approvalScopeFor(name, input, decision, this.opts.cwd);
    const memory = this.deps.approvalMemory?.(this.sessionRef.sessionId);

    if (memory?.has(scope)) {
      return { behavior: "allow", updatedInput: input };
    }

    if (approve) {
      try {
        const outcome = await approve({ toolName: name, input, decision });
        if (outcome.granted) {
          if (outcome.remember === "session") memory?.remember(scope);
          return { behavior: "allow", updatedInput: input };
        }
        const why = outcome.reason ? `: ${outcome.reason}` : "";
        return { behavior: "deny", message: `Permission for ${name} was declined${why}` };
      } catch {
        // A prompt that fails (stream closed, terminal gone) must not become
        // an allow.
        return { behavior: "deny", message: `Permission for ${name} could not be confirmed. Denied.` };
      }
    }

    return {
      behavior: "deny",
      message:
        `Permission for ${name} requires interactive approval${rule}${reason}, ` +
        `which is unavailable in this non-interactive session. Denied. ` +
        `Add an allow rule in settings.json to permit it.`,
    };
  };

  // ── message → event mapping ───────────────────────────────────────────────

  private handle(message: SDKMessage, turn: TurnState): AgentEvent[] {
    switch (message.type) {
      case "stream_event":
        return this.handleStreamEvent(message, turn);
      case "assistant":
        return this.handleAssistant(message, turn);
      case "user":
        return this.handleUser(message, turn);
      case "result":
        return this.handleResult(message, turn);
      case "auth_status": {
        if (!message.error) return [];
        return this.fail(turn, {
          code: "auth",
          message:
            `Claude Code authentication failed: ${message.error}. Braid never ` +
            `handles Anthropic credentials — sign in with the \`claude\` CLI directly.`,
          retryable: false,
        });
      }
      case "system":
        return this.handleSystem(message, turn);
      default:
        return [];
    }
  }

  private handleSystem(
    message: Extract<SDKMessage, { type: "system" }>,
    turn: TurnState,
  ): AgentEvent[] {
    switch (message.subtype) {
      case "init": {
        // The CLI owns the transcript id; adopt it so resume works. The engine
        // re-keys its live-session map at the same moment so a broker that arms
        // a native agent after the settle still finds this session by id.
        if (message.session_id) {
          const priorId = this.sessionRef.sessionId;
          this.sdkSessionId = message.session_id;
          this.sessionRef.sessionId = message.session_id;
          this.onIdSettled?.(message.session_id, priorId);
        }
        return [];
      }
      case "model_refusal_no_fallback": {
        // Terminal refusal: no fallback model ran.
        return this.beginRefusal(
          turn,
          message.api_refusal_category ?? undefined,
          message.api_refusal_explanation ?? message.content,
        );
      }
      case "model_refusal_fallback": {
        // A fallback model answered, so the turn is not over — but the broker
        // still wants to know this model refused.
        return [
          {
            type: "notice",
            level: "warn",
            message:
              `${message.original_model} refused` +
              (message.api_refusal_category
                ? ` (category: ${message.api_refusal_category})`
                : "") +
              `; retried on ${message.fallback_model}`,
          },
        ];
      }
      case "api_retry": {
        return [
          {
            type: "notice",
            level: "warn",
            message:
              `Anthropic API request failed (${message.error}); ` +
              `retrying ${message.attempt + 1}/${message.max_retries}`,
          },
        ];
      }
      case "informational": {
        if (message.level !== "warning") return [];
        return [{ type: "notice", level: "warn", message: message.content }];
      }
      default:
        return [];
    }
  }

  private handleStreamEvent(
    message: Extract<SDKMessage, { type: "stream_event" }>,
    turn: TurnState,
  ): AgentEvent[] {
    if (message.parent_tool_use_id) return []; // sub-agent chatter
    const event = message.event;

    if (event.type === "message_start") {
      turn.streamingId = event.message.id;
      return [];
    }
    if (event.type !== "content_block_delta") return [];

    const delta = event.delta;
    if (delta.type === "text_delta") {
      if (delta.text.length === 0) return [];
      if (turn.streamingId) turn.streamed.add(turn.streamingId);
      turn.text += delta.text;
      return [{ type: "text_delta", text: delta.text }];
    }
    if (delta.type === "thinking_delta") {
      if (delta.thinking.length === 0) return [];
      if (turn.streamingId) turn.streamed.add(turn.streamingId);
      return [{ type: "thinking_delta", text: delta.thinking }];
    }
    return [];
  }

  private handleAssistant(
    message: SDKAssistantMessage,
    turn: TurnState,
  ): AgentEvent[] {
    if (message.parent_tool_use_id) return [];
    const events: AgentEvent[] = [];

    // Text and thinking already went out as deltas for this message id; the
    // complete frame is still the only source of tool_use blocks.
    const alreadyStreamed = turn.streamed.has(message.message.id);

    for (const block of message.message.content) {
      switch (block.type) {
        case "text": {
          if (alreadyStreamed || block.text.length === 0) break;
          turn.text += block.text;
          events.push({ type: "text_delta", text: block.text });
          break;
        }
        case "thinking": {
          if (alreadyStreamed || block.thinking.length === 0) break;
          events.push({ type: "thinking_delta", text: block.thinking });
          break;
        }
        case "tool_use": {
          turn.toolNames.set(block.id, block.name);
          events.push({
            type: "tool_call",
            id: block.id,
            name: block.name,
            input: block.input,
          });
          break;
        }
        default:
          break;
      }
    }

    if (message.error && message.error !== "max_output_tokens") {
      events.push(...this.fail(turn, assistantError(message.error)));
    }

    if (message.message.stop_reason === "refusal") {
      const details = message.message.stop_details;
      events.push(
        ...this.beginRefusal(
          turn,
          details?.category ?? undefined,
          details?.explanation ?? undefined,
        ),
      );
    }

    return events;
  }

  private handleUser(
    message: Extract<SDKMessage, { type: "user" }>,
    turn: TurnState,
  ): AgentEvent[] {
    if (message.parent_tool_use_id) return [];
    const content = message.message.content;
    if (typeof content === "string") return [];

    const events: AgentEvent[] = [];
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      events.push({
        type: "tool_result",
        id: block.tool_use_id,
        name: turn.toolNames.get(block.tool_use_id) ?? "unknown",
        output: renderToolResult(block.content),
        isError: block.is_error === true,
      });
    }
    return events;
  }

  private handleResult(
    message: Extract<SDKMessage, { type: "result" }>,
    turn: TurnState,
  ): AgentEvent[] {
    turn.finished = true;
    const events: AgentEvent[] = [];

    // costUsd is intentionally absent: subscription usage is flat-rate, and a
    // synthetic dollar figure would corrupt the ledger's metered/subscription
    // split. `message.total_cost_usd` is deliberately ignored.
    events.push({ type: "usage", usage: toTurnUsage(message.usage) });

    if (message.subtype === "success") {
      turn.resultText = typeof message.result === "string" ? message.result : "";
      if (message.stop_reason === "refusal") {
        events.push(...this.beginRefusal(turn, undefined, undefined));
      } else if (message.is_error) {
        events.push(
          ...this.fail(
            turn,
            classifyResultFailure(
              message.result,
              message.api_error_status ?? undefined,
              message.terminal_reason,
            ),
          ),
        );
      } else {
        turn.resultStop = successStopReason(
          message.stop_reason,
          message.terminal_reason,
        );
        if (turn.resultStop === "interrupted") this.interrupted = true;
      }
      return events;
    }

    if (message.subtype === "error_max_budget_usd") {
      events.push(
        ...this.fail(turn, {
          code: "budget_exhausted",
          message: "Claude Code stopped: the configured USD budget was exhausted",
          retryable: false,
        }),
      );
      return events;
    }

    if (message.subtype === "error_max_turns") {
      // Contract gap: braid's StopReason union has no "max_turns".
      events.push(
        ...this.fail(turn, {
          code: "internal",
          message: `Claude Code stopped after reaching the turn limit (${message.num_turns} turns)`,
          retryable: false,
        }),
      );
      return events;
    }

    if (message.subtype === "error_max_structured_output_retries") {
      events.push(
        ...this.fail(turn, {
          code: "protocol",
          message:
            "Claude Code stopped: the model could not produce output matching the requested schema",
          retryable: false,
        }),
      );
      return events;
    }

    // error_during_execution
    const detail = message.errors.join("; ");
    events.push(
      ...this.fail(turn, classifyResultFailure(detail, undefined, message.terminal_reason)),
    );
    return events;
  }

  /**
   * Record a terminal failure once. A result message routinely restates a
   * failure the assistant frame already reported, and the broker should see one
   * error per turn, not an echo. An aborted turn is not an error at all.
   */
  private fail(turn: TurnState, failure: HarnessError): AgentEvent[] {
    if (failure.code === "interrupted") {
      this.interrupted = true;
      return [];
    }
    if (turn.failure) return [];
    turn.failure = failure;
    return [errorEvent(failure)];
  }

  /** Record a refusal once and emit its legible signal. */
  private beginRefusal(
    turn: TurnState,
    category: string | undefined,
    explanation: string | undefined,
  ): AgentEvent[] {
    if (turn.refusal) return [];
    turn.refusal = { category, explanation };
    const error: HarnessError = {
      code: "refusal",
      message: explanation
        ? `the model refused this request: ${explanation}`
        : "the model refused this request",
      retryable: false,
    };
    if (category) error.category = category;
    return [errorEvent(error)];
  }

  private stopReason(turn: TurnState): StopReason {
    if (this.interrupted) return "interrupted";
    if (turn.refusal) return "refusal";
    if (turn.failure) {
      if (turn.failure.code === "budget_exhausted") return "budget_exhausted";
      if (turn.failure.code === "interrupted") return "interrupted";
      if (turn.failure.code === "refusal") return "refusal";
      return "error";
    }
    return turn.resultStop ?? "end_turn";
  }

  private isAbort(err: unknown): boolean {
    if (this.controller.signal.aborted) return true;
    if (err instanceof Error) {
      return err.name === "AbortError" || err.name === "TimeoutError";
    }
    return false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Prompt channel
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A push-based `AsyncIterable<SDKUserMessage>`.
 *
 * Streaming-input mode is what keeps one CLI process alive across turns — it is
 * also the only mode in which the SDK's control requests (`interrupt()`) work.
 * Exactly one consumer (the SDK) reads this, so a single waiter slot suffices.
 */
class PromptStream implements AsyncIterable<SDKUserMessage> {
  private readonly pending: SDKUserMessage[] = [];
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | undefined;
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: message, done: false });
      return;
    }
    this.pending.push(message);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = undefined;
      waiter({ value: undefined, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: (): Promise<IteratorResult<SDKUserMessage>> => {
        const next = this.pending.shift();
        if (next) return Promise.resolve({ value: next, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
          this.waiter = resolve;
        });
      },
      return: (): Promise<IteratorResult<SDKUserMessage>> => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

type SdkMessageParam = SDKUserMessage["message"];
type SdkPromptContent = SdkMessageParam["content"];

function toSdkUserMessage(input: UserInput): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: toPromptContent(input) },
    parent_tool_use_id: null,
  };
}

function toPromptContent(input: UserInput): SdkPromptContent {
  if (input.type === "text") return input.text;
  return input.blocks.map(toPromptBlock);
}

function toPromptBlock(block: ContentBlock): Exclude<SdkPromptContent, string>[number] {
  if (block.type === "text") return { type: "text", text: block.text };
  return {
    type: "image",
    source: {
      type: "base64",
      // braid's ContentBlock carries an open string; the SDK's param type
      // enumerates the four formats the API accepts. Validation belongs to the
      // API, not to a cast here.
      media_type: block.mediaType as "image/jpeg" | "image/png" | "image/gif" | "image/webp",
      data: block.dataBase64,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// SDK loading
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Deferred so importing this module costs nothing: the engine registry can be
 * built (and the OpenRouter path exercised) without pulling in the SDK bundle.
 */
async function loadSdkQuery(): Promise<SdkQueryFn> {
  const mod = await import("@anthropic-ai/claude-agent-sdk");
  return mod.query;
}

// ─────────────────────────────────────────────────────────────────────────────
// Usage, stop reasons, errors
// ─────────────────────────────────────────────────────────────────────────────

type SdkResultUsage = Extract<SDKMessage, { type: "result" }>["usage"];

/**
 * `tokensIn` is the full billed input footprint (fresh + cache writes + cache
 * reads) so that `tokensCached` is genuinely a subset of it, as `TurnUsage`
 * documents. The Anthropic wire format reports these three separately.
 */
export function toTurnUsage(usage: SdkResultUsage | undefined): TurnUsage {
  const raw = usage as Record<string, unknown> | undefined;
  const fresh = numberOr(raw?.["input_tokens"]);
  const cacheRead = numberOr(raw?.["cache_read_input_tokens"]);
  const cacheWrite = numberOr(raw?.["cache_creation_input_tokens"]);
  return {
    tokensIn: fresh + cacheRead + cacheWrite,
    tokensOut: numberOr(raw?.["output_tokens"]),
    tokensCached: cacheRead,
    // costUsd omitted on purpose — see the module header.
  };
}

type SdkTerminalReason =
  Extract<SDKMessage, { type: "result" }> extends { terminal_reason?: infer R }
    ? R
    : never;

function successStopReason(
  stopReason: string | null,
  terminal: SdkTerminalReason | undefined,
): StopReason {
  if (terminal === "aborted_streaming" || terminal === "aborted_tools") {
    return "interrupted";
  }
  if (terminal === "budget_exhausted") return "budget_exhausted";
  switch (stopReason) {
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default:
      return "end_turn";
  }
}

/** Map the SDK's assistant-frame error codes onto braid's HarnessError codes. */
export function assistantError(
  code: NonNullable<SDKAssistantMessage["error"]>,
): HarnessError {
  switch (code) {
    case "authentication_failed":
      return {
        code: "auth",
        message:
          "Claude Code could not authenticate. Braid never handles Anthropic " +
          "credentials — sign in with the `claude` CLI directly (`claude /login`).",
        retryable: false,
      };
    case "oauth_org_not_allowed":
      return {
        code: "auth",
        message:
          "the Claude account's organization is not permitted to use this model",
        retryable: false,
      };
    case "billing_error":
      return {
        code: "budget_exhausted",
        message: "the Claude account reported a billing problem",
        retryable: false,
      };
    case "rate_limit":
      return {
        code: "rate_limit",
        message: "rate limited by the Anthropic API",
        retryable: true,
      };
    case "overloaded":
      return {
        code: "model_unavailable",
        message: "the Anthropic API is overloaded",
        retryable: true,
      };
    case "model_not_found":
      return {
        code: "model_unavailable",
        message: "the requested Claude model is not available to this account",
        retryable: false,
      };
    case "invalid_request":
      return {
        code: "protocol",
        message: "the Anthropic API rejected the request as invalid",
        retryable: false,
      };
    case "server_error":
      return {
        code: "internal",
        message: "the Anthropic API returned a server error",
        retryable: true,
      };
    case "max_output_tokens":
      return {
        code: "internal",
        message: "the model hit its maximum output length",
        retryable: false,
      };
    default:
      return {
        code: "internal",
        message: `Claude Code reported an unknown error (${String(code)})`,
        retryable: false,
      };
  }
}

/** Classify a terminal result failure from its text, HTTP status, and reason. */
export function classifyResultFailure(
  detail: string,
  status: number | undefined,
  terminal: SdkTerminalReason | undefined,
): HarnessError {
  const suffix = detail.trim().length > 0 ? `: ${truncate(detail.trim(), 500)}` : "";

  if (terminal === "aborted_streaming" || terminal === "aborted_tools") {
    return { code: "interrupted", message: `the turn was interrupted${suffix}`, retryable: false };
  }
  if (terminal === "budget_exhausted") {
    return { code: "budget_exhausted", message: `budget exhausted${suffix}`, retryable: false };
  }
  if (terminal === "prompt_too_long") {
    return {
      code: "protocol",
      message: `the assembled prompt exceeds the model's context window${suffix}`,
      retryable: false,
    };
  }
  if (terminal === "max_turns") {
    return {
      code: "internal",
      message: `Claude Code stopped after reaching the turn limit${suffix}`,
      retryable: false,
    };
  }

  if (status !== undefined) {
    const fromStatus = classifyStatus(status, suffix);
    if (fromStatus) return fromStatus;
  }
  return classifyText(detail, suffix);
}

function classifyStatus(status: number, suffix: string): HarnessError | undefined {
  if (status === 401 || status === 403) {
    return {
      code: "auth",
      message: `Claude Code is not authenticated (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status === 429) {
    return {
      code: "rate_limit",
      message: `rate limited by the Anthropic API (HTTP 429)${suffix}`,
      retryable: true,
    };
  }
  if (status === 404) {
    return {
      code: "model_unavailable",
      message: `model not found (HTTP 404)${suffix}`,
      retryable: false,
    };
  }
  if (status === 529 || status === 503 || status === 502 || status === 504) {
    return {
      code: "model_unavailable",
      message: `the Anthropic API is unavailable (HTTP ${status})${suffix}`,
      retryable: true,
    };
  }
  if (status >= 400 && status < 500) {
    return {
      code: "protocol",
      message: `the Anthropic API rejected the request (HTTP ${status})${suffix}`,
      retryable: false,
    };
  }
  if (status >= 500) {
    return {
      code: "internal",
      message: `Anthropic API server error (HTTP ${status})${suffix}`,
      retryable: true,
    };
  }
  return undefined;
}

const AUTH_MARKERS =
  /(authentication|unauthorized|invalid[ _-]?api[ _-]?key|oauth|not logged in|please (run )?\/?login|log ?in to claude|no credentials|credential)/i;
const RATE_MARKERS = /(rate[ _-]?limit|too many requests|usage limit reached|429)/i;
const OVERLOAD_MARKERS = /(overloaded|service unavailable|502|503|529)/i;
const BILLING_MARKERS = /(credit balance|insufficient credits|billing|payment required|402)/i;
const MODEL_MARKERS = /(model .*not (found|available)|unknown model|invalid model)/i;

/**
 * Classify a free-text failure. Reading an error *message* is not reading a
 * credential — nothing here inspects the environment or any token value.
 */
export function classifyText(detail: string, suffix = ""): HarnessError {
  const text = detail ?? "";
  const tail = suffix.length > 0 ? suffix : text.trim().length > 0 ? `: ${truncate(text.trim(), 500)}` : "";

  if (AUTH_MARKERS.test(text)) {
    return {
      code: "auth",
      message:
        `Claude Code could not authenticate${tail}. Braid never handles Anthropic ` +
        `credentials — sign in with the \`claude\` CLI directly.`,
      retryable: false,
    };
  }
  if (BILLING_MARKERS.test(text)) {
    return { code: "budget_exhausted", message: `the Claude account cannot be billed${tail}`, retryable: false };
  }
  if (RATE_MARKERS.test(text)) {
    return { code: "rate_limit", message: `rate limited by the Anthropic API${tail}`, retryable: true };
  }
  if (OVERLOAD_MARKERS.test(text)) {
    return { code: "model_unavailable", message: `the Anthropic API is unavailable${tail}`, retryable: true };
  }
  if (MODEL_MARKERS.test(text)) {
    return { code: "model_unavailable", message: `the requested Claude model is unavailable${tail}`, retryable: false };
  }
  return { code: "internal", message: `Claude Code failed${tail}`, retryable: false };
}

function classifyThrown(err: unknown): HarnessError {
  const detail = describe(err);
  const classified = classifyText(detail);
  if (classified.code !== "internal") return classified;
  return {
    code: "internal",
    message: `Claude Agent SDK failure: ${detail}`,
    retryable: false,
    cause: err,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Small helpers
// ─────────────────────────────────────────────────────────────────────────────

type SdkToolResultContent = Extract<
  Exclude<SdkPromptContent, string>[number],
  { type: "tool_result" }
>["content"];

/** Flatten a tool_result payload into the string braid's event contract wants. */
function renderToolResult(content: SdkToolResultContent): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return safeJson(content);

  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && "type" in block) {
      if (block.type === "text" && typeof block.text === "string") {
        parts.push(block.text);
        continue;
      }
      if (block.type === "image") {
        parts.push("[image]");
        continue;
      }
    }
    parts.push(safeJson(block));
  }
  return parts.join("\n");
}

function errorEvent(error: HarnessError): AgentEvent {
  return { type: "error", error };
}

function numberOr(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return safeJson(err);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function hashProject(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 12);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

/** Mirror an external abort onto the per-query controller. Returns unsubscribe. */
function linkSignal(
  external: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!external) return () => undefined;
  if (external.aborted) {
    controller.abort(external.reason);
    return () => undefined;
  }
  const onAbort = (): void => controller.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}
