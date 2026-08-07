/**
 * Tests for `braid doctor`'s pure helpers: the inert-prefix rule scan and the
 * remediation-line output shape.
 *
 * `runDoctor` end-to-end is covered by test/e2e/cli-commands.e2e.test.ts; the
 * inert-prefix scan and `formatDoctor` are factored into pure functions so the
 * warning logic and the `  fix: …` output shape are unit-testable without a
 * fake $HOME or a compiled CLI.
 */

import { describe, expect, it } from "vitest";

import { findInertPrefixRules, formatDoctor, type CheckResult } from "./doctor.js";

describe("findInertPrefixRules", () => {
  it("flags a command-prefix rule whose path-ish prefix can never match a continuation", () => {
    expect(findInertPrefixRules(["Bash(rm -rf /home/brad/.ssh:*)"])).toEqual([
      { rule: "Bash(rm -rf /home/brad/.ssh:*)", suggestion: "Bash(rm -rf /home/brad/.ssh*)" },
    ]);
  });

  it("suggests dropping the colon, not the path", () => {
    const [hit] = findInertPrefixRules(["Shell(/usr/bin/git:*)"]);
    expect(hit).toEqual({ rule: "Shell(/usr/bin/git:*)", suggestion: "Shell(/usr/bin/git*)" });
  });

  it("covers every command shell alias the evaluator knows", () => {
    const rules = findInertPrefixRules([
      "Bash(/opt/app/bin/tool:*)",
      "Shell(/opt/app/bin/tool:*)",
      "PowerShell(/opt/app/bin/tool:*)",
      "Pwsh(/opt/app/bin/tool:*)",
    ]);
    expect(rules).toHaveLength(4);
    expect(rules.map((r) => r.suggestion)).toEqual([
      "Bash(/opt/app/bin/tool*)",
      "Shell(/opt/app/bin/tool*)",
      "PowerShell(/opt/app/bin/tool*)",
      "Pwsh(/opt/app/bin/tool*)",
    ]);
  });

  it("leaves a slash-free prefix alone — `Bash(ssh:*)` is the shape that works", () => {
    expect(findInertPrefixRules(["Bash(ssh:*)", "Bash(git clone:*)"])).toEqual([]);
  });

  it("leaves an already-open prefix ending in whitespace alone", () => {
    // A trailing space makes the prefix open-ended, so it is not the inert case.
    expect(findInertPrefixRules(["Bash(rm -rf /tmp/x :*)"])).toEqual([]);
  });

  it("leaves glob and bare-tool rules alone", () => {
    expect(
      findInertPrefixRules([
        "Bash(rm -rf /home/brad/.ssh*)", // glob: `*` extends the path fine
        "Bash(git *)",
        "WebSearch",
        "WebFetch(domain:example.com)",
      ]),
    ).toEqual([]);
  });

  it("reports each distinct rule once even when a monkey-built caller repeats it", () => {
    expect(
      findInertPrefixRules([
        "Bash(/a/b:*)",
        "Bash(/a/b:*)",
        "Bash(/a/b:*)",
        "  Bash(/a/b:*)  ",
      ]),
    ).toEqual([{ rule: "Bash(/a/b:*)", suggestion: "Bash(/a/b*)" }]);
  });
});

describe("formatDoctor remediation lines", () => {
  const withFix: CheckResult[] = [
    { name: "node", status: "ok", detail: "v22" },
    {
      name: "OPENROUTER_API_KEY",
      status: "warn",
      detail: "not set",
      fix: "export OPENROUTER_API_KEY=… (get a key at openrouter.ai/keys)",
    },
    { name: "mcp servers", status: "fail", detail: "unparseable", fix: "repair ~/.claude.json" },
    { name: "ripgrep", status: "fail", detail: "declared but missing", fix: "npm install" },
  ];

  it("prints a `  fix:` line, indented, under every non-ok check", () => {
    const out = formatDoctor(withFix);
    const fixLines = out.split("\n").filter((l) => l.startsWith("  fix: "));
    expect(fixLines).toEqual([
      "  fix: export OPENROUTER_API_KEY=… (get a key at openrouter.ai/keys)",
      "  fix: repair ~/.claude.json",
      "  fix: npm install",
    ]);
  });

  it("places each fix directly beneath its own check, before the next", () => {
    const lines = formatDoctor(withFix).split("\n");
    const rg = lines.findIndex((l) => l.includes("ripgrep"));
    // The FAIL row for ripgrep is immediately followed by its fix, not a PASS row.
    expect(lines[rg]).toContain("FAIL");
    expect(lines[rg + 1]).toBe("  fix: npm install");
    // The fix for OPENROUTER_API_KEY sits between its own WARN row and the next check.
    const or = lines.findIndex((l) => l.includes("OPENROUTER_API_KEY"));
    expect(lines[or + 1]).toBe("  fix: export OPENROUTER_API_KEY=… (get a key at openrouter.ai/keys)");
    expect(lines[or + 2]).toContain("mcp servers");
  });

  it("emits no fix line for an ok check even if one was attached", () => {
    const out = formatDoctor([
      { name: "node", status: "ok", detail: "v22", fix: "should not print" },
    ]);
    expect(out).not.toContain("fix:");
    expect(out).toContain("All checks passed.");
  });
});
