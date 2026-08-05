/**
 * Shell tool - PowerShell on Windows, bash elsewhere. Captures combined
 * stdout+stderr, reports a non-zero exit code in the output text, kills the
 * process tree on timeout, and persists the working directory across calls
 * within a session by mutating ToolContext.cwd in place (the executor is
 * expected to reuse one ToolContext per session, so this propagates to every
 * subsequent tool call - including path confinement roots for Read/Write/
 * Edit/Glob/Grep - exactly like a real interactive shell's cwd would).
 */
import { spawn, execFile } from "node:child_process";
import type { ToolContext, ToolHandler, ToolResult } from "../types.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
// Distinctive marker used to smuggle the post-command cwd out through stdout
// without disturbing the model-facing output (stripped before returning).
const CWD_MARKER = "@@BRAID_CWD@@";

interface ShellInput {
  command: string;
  timeout: number;
  description?: string;
}

function parseInput(input: unknown): ShellInput | { error: string } {
  if (typeof input !== "object" || input === null) {
    return { error: "Input must be an object." };
  }
  const obj = input as Record<string, unknown>;

  const command = obj["command"];
  if (typeof command !== "string" || command.length === 0) {
    return { error: "command must be a non-empty string." };
  }

  const timeoutRaw = obj["timeout"];
  let timeout = DEFAULT_TIMEOUT_MS;
  if (timeoutRaw !== undefined) {
    if (typeof timeoutRaw !== "number" || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0) {
      return { error: "timeout must be a positive number of milliseconds." };
    }
    timeout = Math.min(timeoutRaw, MAX_TIMEOUT_MS);
  }

  const descriptionRaw = obj["description"];
  if (descriptionRaw !== undefined && typeof descriptionRaw !== "string") {
    return { error: "description must be a string." };
  }

  const result: ShellInput = { command, timeout };
  if (descriptionRaw !== undefined) result.description = descriptionRaw;
  return result;
}

function buildWrappedCommand(command: string): string {
  if (process.platform === "win32") {
    return [
      command,
      "$__braid_exit = 0",
      "if ($LASTEXITCODE -ne $null) { $__braid_exit = $LASTEXITCODE }",
      "elseif (-not $?) { $__braid_exit = 1 }",
      `Write-Output "${CWD_MARKER}$($PWD.Path)"`,
      "exit $__braid_exit",
    ].join("\n");
  }
  return [
    command,
    "__braid_exit=$?",
    `printf '\\n${CWD_MARKER}%s\\n' "$PWD"`,
    "exit $__braid_exit",
  ].join("\n");
}

function killTree(pid: number): void {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], () => {
      /* best-effort; process may have already exited */
    });
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  }
}

/** Strips the trailing cwd marker line from combined output, if present. */
function extractCwdMarker(combined: string): { output: string; cwd?: string } {
  const idx = combined.lastIndexOf(CWD_MARKER);
  if (idx === -1) {
    return { output: combined.replace(/\n+$/, "") };
  }
  const before = combined.slice(0, idx);
  const after = combined.slice(idx + CWD_MARKER.length);
  const newlineIdx = after.indexOf("\n");
  const cwdLine = (newlineIdx === -1 ? after : after.slice(0, newlineIdx)).trim();
  const rest = newlineIdx === -1 ? "" : after.slice(newlineIdx + 1);
  const output = (before.replace(/\n$/, "") + rest).replace(/\n+$/, "");
  return { output, cwd: cwdLine.length > 0 ? cwdLine : undefined };
}

export const shellTool: ToolHandler = {
  definition: {
    // Named "Bash" for permission-rule parity with Claude Code, NOT because it
    // runs bash — on Windows it runs PowerShell. The name is the identifier
    // that `settings.json` rules like `Bash(git *)` match against, and sharing
    // one permission config across both harnesses is the whole point. Renaming
    // this to "Shell" silently voids every existing Bash(...) rule.
    name: "Bash",
    description:
      "Executes a shell command (PowerShell on Windows, bash elsewhere) and returns combined " +
      "stdout+stderr. Non-zero exit codes are reported in the output. The working directory persists " +
      "across calls within a session.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command to execute." },
        timeout: {
          type: "number",
          description: "Timeout in milliseconds. Default 120000, max 600000.",
        },
        description: { type: "string", description: "Short human-readable description of the command." },
      },
      required: ["command"],
    },
  },

  async run(input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const parsed = parseInput(input);
    if ("error" in parsed) {
      return { output: parsed.error, isError: true };
    }

    const wrapped = buildWrappedCommand(parsed.command);
    const cwd = ctx.cwd;
    const isWindows = process.platform === "win32";
    const bin = isWindows ? "powershell.exe" : "/bin/bash";
    const args = isWindows ? ["-NoProfile", "-NonInteractive", "-Command", wrapped] : ["-c", wrapped];

    return new Promise<ToolResult>((resolve) => {
      const child = spawn(bin, args, {
        cwd,
        windowsHide: true,
        detached: !isWindows,
      });

      let combined = "";
      let timedOut = false;
      let settled = false;

      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) killTree(child.pid);
      }, parsed.timeout);

      child.stdout.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf-8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        combined += chunk.toString("utf-8");
      });

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ output: `Failed to start shell: ${(err as Error).message}`, isError: true });
      });

      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const { output, cwd: newCwd } = extractCwdMarker(combined);
        if (newCwd) {
          ctx.cwd = newCwd;
        }

        if (timedOut) {
          resolve({
            output: `${output}\n\n[Command timed out after ${parsed.timeout}ms and was terminated]`,
            isError: true,
            meta: { timedOut: true, exitCode: code, cwd: ctx.cwd },
          });
          return;
        }

        const exitCode = code ?? 0;
        const suffix = exitCode !== 0 ? `\n\n[exit code: ${exitCode}]` : "";
        resolve({
          output: `${output}${suffix}`,
          isError: false,
          meta: { exitCode, cwd: ctx.cwd },
        });
      });
    });
  },
};
