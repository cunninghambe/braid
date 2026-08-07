/**
 * Argument parsing for the braid CLI.
 *
 * Deliberately dependency-free: the surface is small, and a hand-rolled parser
 * keeps startup fast and avoids a commander/yargs dependency in the hot path.
 */

export interface ParsedArgs {
  command: "run" | "models" | "skills" | "agents" | "usage" | "doctor" | "audit" | "inspect" | "help" | "version";
  /** Headless prompt (-p/--print). When absent in `run`, the REPL is requested. */
  prompt?: string;
  /** Coordinator model selector (-m/--model). */
  model?: string;
  /** Start a security session (--security): routes to models without cyber classifiers. */
  security: boolean;
  /** Run as a named agent from the registry (--agent). */
  agent?: string;
  outputFormat: "text" | "json";
  /** Continue the most recent session (-c/--continue). */
  continueSession: boolean;
  /** Resume a specific session id (resume <id>). */
  resumeId?: string;
  /**
   * `resume` was typed with no id.
   *
   * Distinct from "no resume requested": the user asked to reopen a session and
   * did not say which. Falling through to a fresh session would silently
   * discard the request — and, because a fresh session gets a new id, would
   * make the session they meant to reach harder to find. `resolveResume` turns
   * this into an error.
   */
  resumeWithoutId: boolean;
  /** usage scope flags. */
  scope: "session" | "today" | "month";
  groupBy: "model" | "agent";
  /** models --refresh: force a catalog re-fetch. */
  refresh: boolean;
  /** models --cards: print capability cards with their as-of dates. */
  cards: boolean;
  /** skills show <name> */
  target?: string;
  /** Extra allow rules for this run only (--allow, repeatable). File deny rules still win. */
  allow: string[];
  /** Allow every tool call without prompting (--dangerously-allow-all). */
  allowAll: boolean;
  /** audit --verdict: only records with this verdict ("allow" | "ask" | "deny"). */
  auditVerdict?: string;
  /** audit --tool: only records for this tool name, e.g. "Bash". */
  auditTool?: string;
  /** audit --limit: show at most this many, the most recent. */
  auditLimit?: number;
  /** inspect <id>: the session to view. */
  inspectId?: string;
  /** inspect --last N: only the last N turns. */
  inspectLast?: number;
  cwd: string;
  /** Extra positional args, unparsed. */
  rest: string[];
}

const HELP = `braid — one coding harness for Claude (subscription) and OpenRouter models

Usage:
  braid                          Interactive REPL (default coordinator)
  braid -p "<prompt>"            Headless run, prints the result
  braid -m <alias> -p "<...>"    Run with a specific coordinator model
  braid --security -p "<...>"    Security session (kimi + flash: no cyber classifiers)
  braid --agent <name> -p "..."  Run as a named agent
  braid -c | braid resume <id>   Continue / resume a session

Commands:
  models [--refresh] [--cards]   Show the model registry and resolved slugs
  skills [list|show <name>]      Show discovered skills
  agents                         Show the agent registry
  usage [--session|--today|--month] [--by agent]
  audit [--today] [--verdict allow|ask|deny] [--tool <name>] [--limit N]
                                  Show the security audit log
  inspect <id> [--last N] [--json]
                                  Show a session timeline: turns, tool calls,
                                  audit verdicts, delegations, and cost
  doctor                         Verify environment, auth, and config

Options:
  -p, --print <prompt>           Headless mode
  -m, --model <alias>            Coordinator model
      --security                 Run on models without cyber classifiers
      --agent <name>             Run as a named agent
      --output-format <fmt>      text (default) | json
      --json                     Emit JSON instead of text (same as --output-format json)
      --allow <rule>             Grant a permission rule for this run only,
                                 e.g. --allow "Bash(git *)" --allow Glob
                                 (repeatable; deny rules in settings still win)
      --dangerously-allow-all    Skip allow/ask checks and prompting; persisted
                                 deny rules still apply. Use only on code you
                                 trust with a model you are supervising.
  -c, --continue                 Continue the most recent session
  -h, --help                     Show this help
  -v, --version                  Show version
`;

export function helpText(): string {
  return HELP;
}

export function parseArgs(argv: string[], cwd: string): ParsedArgs {
  const out: ParsedArgs = {
    command: "run",
    security: false,
    outputFormat: "text",
    continueSession: false,
    resumeWithoutId: false,
    scope: "session",
    groupBy: "model",
    refresh: false,
    cards: false,
    allow: [],
    allowAll: false,
    cwd,
    rest: [],
  };

  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined) continue;

    switch (a) {
      case "-p":
      case "--print":
        out.prompt = argv[++i] ?? "";
        continue;
      case "-m":
      case "--model":
        out.model = argv[++i];
        continue;
      case "--security":
        out.security = true;
        continue;
      case "--agent":
        out.agent = argv[++i];
        continue;
      case "--output-format":
        out.outputFormat = argv[++i] === "json" ? "json" : "text";
        continue;
      case "--json":
        out.outputFormat = "json";
        continue;
      case "-c":
      case "--continue":
        out.continueSession = true;
        continue;
      case "--allow": {
        const rule = argv[++i];
        if (rule) out.allow.push(rule);
        continue;
      }
      case "--dangerously-allow-all":
        out.allowAll = true;
        continue;
      case "--refresh":
        out.refresh = true;
        continue;
      case "--cards":
        out.cards = true;
        continue;
      case "--session":
        out.scope = "session";
        continue;
      case "--today":
        out.scope = "today";
        continue;
      case "--month":
        out.scope = "month";
        continue;
      case "--by":
        out.groupBy = argv[++i] === "agent" ? "agent" : "model";
        continue;
      case "--verdict":
        out.auditVerdict = argv[++i];
        continue;
      case "--tool":
        out.auditTool = argv[++i];
        continue;
      case "--limit": {
        const raw = Number(argv[++i]);
        if (Number.isFinite(raw) && raw > 0) out.auditLimit = Math.floor(raw);
        continue;
      }
      case "--last": {
        const raw = Number(argv[++i]);
        if (Number.isFinite(raw) && raw > 0) out.inspectLast = Math.floor(raw);
        continue;
      }
      case "-h":
      case "--help":
        out.command = "help";
        return out;
      case "-v":
      case "--version":
        out.command = "version";
        return out;
      default:
        if (a.startsWith("-")) {
          out.rest.push(a);
          continue;
        }
        positional.push(a);
    }
  }

  const head = positional[0];
  if (head === "models" || head === "skills" || head === "agents" || head === "usage" || head === "doctor" || head === "audit" || head === "inspect") {
    out.command = head;
    out.target = positional[2] ?? positional[1];
    if (head === "inspect") out.inspectId = positional[1];
  } else if (head === "resume") {
    out.command = "run";
    const id = positional[1];
    if (id === undefined) out.resumeWithoutId = true;
    else out.resumeId = id;
  } else if (head !== undefined && out.prompt === undefined) {
    // Bare positional is treated as the prompt: `braid "fix the test"`
    out.prompt = positional.join(" ");
  }

  return out;
}
