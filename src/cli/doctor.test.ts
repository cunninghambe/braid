/**
 * Tests for `braid doctor`'s pure rule-scanning helper.
 *
 * `runDoctor` end-to-end is covered by test/e2e/cli-commands.e2e.test.ts; the
 * inert-prefix scan is factored into a pure function so the warning logic is
 * unit-testable without a fake $HOME or a compiled CLI.
 */

import { describe, expect, it } from "vitest";

import { findInertPrefixRules } from "./doctor.js";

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
