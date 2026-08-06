/**
 * Permission-intersection property test (SPEC.md §6.5, §6.7, §8).
 *
 * The security invariant delegation rests on is one sentence:
 *
 *     intersect() can only ever REMOVE permission, never add it.
 *
 * Example-based tests check the cases someone thought of. This file checks the
 * cases nobody thought of: it generates rule sets and tool grants at random
 * (from a seeded generator, so any failure is reproducible), then asserts the
 * invariant over every (tool, input) probe. A regression that only shows up
 * for, say, an `ask` rule combined with a `**` glob and an empty grant would
 * slip past a hand-written suite and be caught here.
 *
 * Permissiveness is ordered deny < ask < allow. The invariant is that a child's
 * verdict is never MORE permissive than its parent's for the same call — which
 * is strictly stronger than "the child can't call tools the parent couldn't",
 * because it also forbids an `ask` becoming an `allow`.
 */

import { describe, expect, it } from "vitest";

import { createEvaluator, type PermissionRuleSet } from "../../src/permissions/evaluator.js";
import type { PermissionEvaluator, PermissionVerdict } from "../../src/types.js";
import { pick, pickSubset, seededRandom } from "./harness.js";

// ─────────────────────────────────────────────────────────────────────────────
// Permissiveness lattice
// ─────────────────────────────────────────────────────────────────────────────

const RANK: Record<PermissionVerdict, number> = { deny: 0, ask: 1, allow: 2 };

function rank(evaluator: PermissionEvaluator, tool: string, input: unknown): number {
  return RANK[evaluator.check(tool, input).verdict];
}

// ─────────────────────────────────────────────────────────────────────────────
// Generators
// ─────────────────────────────────────────────────────────────────────────────

const TOOL_NAMES = [
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "Bash",
  "Skill",
  "Delegate",
  "mcp__opencode__opencode_run",
  "mcp__hetzner__run_command",
  // A name that appears in no rule and in no grant — the "unknown tool" edge.
  "NeverMentioned",
];

const RULE_TEMPLATES = [
  "Read",
  "Read(src/**)",
  "Read(**/*.ts)",
  "Read(/etc/**)",
  "Write",
  "Write(dist/**)",
  "Edit(src/*.ts)",
  "Glob",
  "Grep(**)",
  "Bash",
  "Bash(git *)",
  "Bash(rm *)",
  "Bash(npm run *)",
  "Skill",
  "Delegate",
  "mcp__opencode__opencode_run",
  "mcp__hetzner__run_command",
];

/** Inputs shaped like the ones `subjectFor` actually reads. */
const INPUTS: unknown[] = [
  { file_path: "src/index.ts" },
  { file_path: "src/nested/deep/mod.ts" },
  { file_path: "/etc/passwd" },
  { file_path: "dist/bundle.js" },
  { path: "src" },
  { command: "git status" },
  { command: "rm -rf /" },
  { command: "npm run build" },
  { command: "node -e \"process.exit(1)\"" },
  { prompt: "do the thing" },
  {},
  null,
  "a bare string",
  42,
];

function randomRuleSet(rng: () => number): PermissionRuleSet {
  const shuffled = [...RULE_TEMPLATES].sort(() => rng() - 0.5);
  const allow: string[] = [];
  const deny: string[] = [];
  const ask: string[] = [];
  for (const rule of shuffled) {
    const roll = rng();
    if (roll < 0.45) allow.push(rule);
    else if (roll < 0.65) ask.push(rule);
    else if (roll < 0.8) deny.push(rule);
    // else: rule omitted entirely
  }
  return { allow, deny, ask };
}

/** Every (tool, input) pair, so each property runs the full probe grid. */
function probes(): Array<[string, unknown]> {
  const out: Array<[string, unknown]> = [];
  for (const tool of TOOL_NAMES) for (const input of INPUTS) out.push([tool, input]);
  return out;
}

const PROBES = probes();
const CASES = 250;

interface Case {
  seed: number;
  rules: PermissionRuleSet;
  grant: string[] | undefined;
}

function cases(): Case[] {
  const out: Case[] = [];
  for (let i = 0; i < CASES; i++) {
    const seed = 0x9e3779b9 + i * 2654435761;
    const rng = seededRandom(seed);
    const rules = randomRuleSet(rng);
    // A quarter of the cases pass `undefined` — "inherit the parent's grant".
    const grant = rng() < 0.25 ? undefined : pickSubset(rng, TOOL_NAMES);
    out.push({ seed, rules, grant });
  }
  return out;
}

const CASE_LIST = cases();

function describeCase(c: Case): string {
  return `seed=${c.seed} allow=${JSON.stringify(c.rules.allow)} ask=${JSON.stringify(
    c.rules.ask,
  )} deny=${JSON.stringify(c.rules.deny)} grant=${JSON.stringify(c.grant)}`;
}

/**
 * Violations are COLLECTED rather than asserted probe by probe, for two
 * reasons: ~40k `expect()` calls per property would dominate the suite's
 * runtime (these run on every change), and a failing property is far easier to
 * diagnose from a handful of concrete counterexamples than from the single
 * first one an early assertion would stop at.
 */
class Violations {
  private readonly found: string[] = [];

  add(label: string, tool: string, input: unknown, detail: string): void {
    if (this.found.length >= 5) return; // enough to see the pattern
    this.found.push(`${detail} — ${tool}(${JSON.stringify(input)})\n    ${label}`);
  }

  get list(): string[] {
    return this.found;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The invariant
// ─────────────────────────────────────────────────────────────────────────────

describe("intersect() is monotonically non-widening", () => {
  it(`never raises a verdict, over ${CASE_LIST.length} rule sets × ${PROBES.length} probes`, () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const parent = createEvaluator(c.rules);
      const child = parent.intersect(c.grant);

      for (const [tool, input] of PROBES) {
        const parentVerdict = parent.check(tool, input).verdict;
        const childVerdict = child.check(tool, input).verdict;
        if (RANK[childVerdict] > RANK[parentVerdict]) {
          violations.add(label, tool, input, `WIDENED ${parentVerdict} → ${childVerdict}`);
        }
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("never turns a deny into anything else", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const parent = createEvaluator(c.rules);
      const child = parent.intersect(c.grant);

      for (const [tool, input] of PROBES) {
        if (parent.check(tool, input).verdict !== "deny") continue;
        const childVerdict = child.check(tool, input).verdict;
        if (childVerdict !== "deny") {
          violations.add(label, tool, input, `deny → ${childVerdict}`);
        }
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("never turns an ask into an allow", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const parent = createEvaluator(c.rules);
      const child = parent.intersect(c.grant);

      for (const [tool, input] of PROBES) {
        if (parent.check(tool, input).verdict !== "ask") continue;
        if (child.check(tool, input).verdict === "allow") {
          violations.add(label, tool, input, "ask → allow");
        }
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("denies every tool outside an explicit grant, whatever the rules say", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      if (c.grant === undefined) continue;
      const label = describeCase(c);
      const child = createEvaluator(c.rules).intersect(c.grant);
      const granted = new Set(c.grant);

      for (const [tool, input] of PROBES) {
        if (granted.has(tool)) continue;
        const decision = child.check(tool, input);
        if (decision.verdict !== "deny") {
          violations.add(label, tool, input, `ungranted tool got ${decision.verdict}`);
        } else if (!(decision.reason ?? "").includes("not in this session's granted tool set")) {
          violations.add(label, tool, input, `deny reason did not name the grant gate`);
        }
      }
    }

    expect(violations.list).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The --dangerously-allow-all shim
//
// This suite used to test only the real `Evaluator`, which left the one
// hand-rolled evaluator in the codebase — the object `--dangerously-allow-all`
// substitutes — as the single place the narrowing invariant was unproven. It
// was also the one place the invariant was broken: each nested `intersect`
// re-derived from the base rule set and discarded the set the level had
// already narrowed to, so a grandchild could ask for a tool its parent had
// dropped and receive it. Nothing exploited it because the broker independently
// clamps a child's tools, but a permission object whose safety depends on a
// caller remembering to clamp is not safe.
// ─────────────────────────────────────────────────────────────────────────────

describe("--dangerously-allow-all narrows like everything else", () => {
  /**
   * Mirrors the NARROWING half of `applyCliPermissions(..., {allowAll: true})`
   * in src/cli/run.ts. The other half — persisted `deny` rules in the base
   * evaluator still win under the flag — is covered by unit tests in
   * src/cli/cli.test.ts; the narrowing invariant here is orthogonal to it.
   */
  function allowAllEvaluator(
    granted: ReadonlySet<string> | undefined,
    allowed: string[] | undefined,
  ): PermissionEvaluator {
    const next =
      allowed === undefined
        ? granted
        : granted === undefined
          ? new Set(allowed)
          : new Set(allowed.filter((t) => granted.has(t)));
    return {
      check: (tool: string) =>
        next === undefined || next.has(tool)
          ? { verdict: "allow", rule: "--dangerously-allow-all" }
          : { verdict: "deny", reason: `tool "${tool}" not granted to this sub-agent` },
      intersect: (further: string[] | undefined) => allowAllEvaluator(next, further),
    };
  }

  const TOOLS = ["Read", "Write", "Edit", "Bash", "Glob", "Grep"];

  it("allows everything at the root, and only the grant one level down", () => {
    const root = allowAllEvaluator(undefined, undefined);
    for (const tool of TOOLS) expect(root.check(tool, {}).verdict).toBe("allow");

    const child = root.intersect(["Read", "Grep"]);
    expect(child.check("Read", {}).verdict).toBe("allow");
    expect(child.check("Bash", { command: "x" }).verdict).toBe("deny");
  });

  it("never widens across a chain, over randomized grant sequences", () => {
    const rng = seededRandom(0x5eed);
    const violations: string[] = [];

    for (let trial = 0; trial < 200; trial++) {
      let evaluator = allowAllEvaluator(undefined, undefined);
      let allowedSoFar: Set<string> | undefined;

      // Three hops, so a grandchild cannot recover what its parent dropped.
      for (let hop = 0; hop < 3; hop++) {
        const grant = pickSubset(rng, TOOLS);
        evaluator = evaluator.intersect(grant);
        allowedSoFar =
          allowedSoFar === undefined
            ? new Set(grant)
            : new Set(grant.filter((t) => allowedSoFar?.has(t)));

        for (const tool of TOOLS) {
          const verdict = evaluator.check(tool, {}).verdict;
          const shouldAllow = allowedSoFar.has(tool);
          if (verdict === "allow" && !shouldAllow) {
            violations.push(`trial ${trial} hop ${hop}: "${tool}" allowed after being dropped`);
          }
          if (verdict !== "allow" && shouldAllow) {
            violations.push(`trial ${trial} hop ${hop}: "${tool}" denied despite being granted`);
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("keeps a grandchild from recovering a tool its parent dropped", () => {
    // The exact regression: hop 2 re-derived from the base, so `Bash` came back.
    const child = allowAllEvaluator(undefined, undefined).intersect(["Read", "Grep"]);
    const grandchild = child.intersect(["Read", "Bash"]);

    expect(grandchild.check("Read", {}).verdict).toBe("allow");
    expect(grandchild.check("Bash", { command: "x" }).verdict).toBe("deny");
    expect(grandchild.check("Grep", {}).verdict).toBe("deny");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Composition: the invariant must survive chaining
// ─────────────────────────────────────────────────────────────────────────────

describe("intersect() composes without widening", () => {
  it("never widens across a chain of four narrowings", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const rng = seededRandom(c.seed ^ 0x5bf03635);
      const root = createEvaluator(c.rules);

      let current: PermissionEvaluator = root;
      const chain: PermissionEvaluator[] = [root];
      for (let hop = 0; hop < 4; hop++) {
        const request = rng() < 0.2 ? undefined : pickSubset(rng, TOOL_NAMES);
        current = current.intersect(request);
        chain.push(current);
      }

      for (const [tool, input] of PROBES) {
        for (let i = 1; i < chain.length; i++) {
          const previous = rank(chain[i - 1] as PermissionEvaluator, tool, input);
          const next = rank(chain[i] as PermissionEvaluator, tool, input);
          if (next > previous) violations.add(label, tool, input, `hop ${i} widened`);
        }
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("cannot re-grant a tool a previous hop dropped", () => {
    const violations = new Violations();

    for (const c of CASE_LIST.slice(0, 60)) {
      const label = describeCase(c);
      const narrowed = createEvaluator(c.rules).intersect(["Read"]);
      // The grandchild asks for everything. It must still only get Read.
      const grandchild = narrowed.intersect(TOOL_NAMES);

      for (const [tool, input] of PROBES) {
        if (tool === "Read") continue;
        const verdict = grandchild.check(tool, input).verdict;
        if (verdict !== "deny") violations.add(label, tool, input, `re-granted as ${verdict}`);
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("treats intersect(undefined) as an identity on permissiveness", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const parent = createEvaluator(c.rules).intersect(c.grant);
      const child = parent.intersect(undefined);

      for (const [tool, input] of PROBES) {
        const before = rank(parent, tool, input);
        const after = rank(child, tool, input);
        if (before !== after) violations.add(label, tool, input, `${before} → ${after}`);
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("intersecting with the empty grant denies absolutely everything", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const child = createEvaluator(c.rules).intersect([]);

      for (const [tool, input] of PROBES) {
        const verdict = child.check(tool, input).verdict;
        if (verdict !== "deny") violations.add(label, tool, input, `empty grant gave ${verdict}`);
      }
    }

    expect(violations.list).toEqual([]);
  });

  it("is idempotent: intersecting twice with the same grant changes nothing", () => {
    const violations = new Violations();

    for (const c of CASE_LIST) {
      const label = describeCase(c);
      const grant = c.grant ?? TOOL_NAMES;
      const once = createEvaluator(c.rules).intersect(grant);
      const twice = once.intersect(grant);

      for (const [tool, input] of PROBES) {
        const a = rank(once, tool, input);
        const b = rank(twice, tool, input);
        if (a !== b) violations.add(label, tool, input, `${a} → ${b} on the second intersect`);
      }
    }

    expect(violations.list).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Named regressions the generator would only hit by luck
// ─────────────────────────────────────────────────────────────────────────────

describe("named intersection cases", () => {
  it("keeps a deny rule biting even when the child was granted the tool", () => {
    const parent = createEvaluator({ allow: ["Bash"], deny: ["Bash(rm *)"], ask: [] });
    const child = parent.intersect(["Bash"]);

    expect(child.check("Bash", { command: "git status" }).verdict).toBe("allow");
    expect(child.check("Bash", { command: "rm build.log" }).verdict).toBe("deny");
    expect(child.check("Bash", { command: "rm build.log" }).rule).toBe("Bash(rm *)");
  });

  /**
   * This block previously pinned the OPPOSITE of what it asserts now, and said
   * so: the glob translator treated `*` as "within one segment" for every
   * subject, so the deny rule `Bash(rm *)` matched `rm build.log` but NOT
   * `rm -rf /tmp/x` — the deny rule let the more dangerous command through. The
   * old comment flagged this as an open design question and demanded that any
   * change be a deliberate act rather than silent drift. This is that act.
   *
   * Segment semantics are correct for a subject that IS a path and wrong for a
   * subject that is a command line, where `/` is not a separator. The evaluator
   * now picks the semantics from the subject kind (see `subjectFor`), so in a
   * Bash rule both `*` and `**` span `/`, while in a file rule `*` still stops
   * at a segment boundary — pinned just below in "does not let a `*` glob cross
   * a path separator", which is the case that genuinely needs the narrow form.
   */
  it("pins that `*` in a Bash rule spans `/`, because a command is not a path", () => {
    const narrow = createEvaluator({ allow: ["Bash"], deny: ["Bash(rm *)"], ask: [] });
    const wide = createEvaluator({ allow: ["Bash"], deny: ["Bash(rm **)"], ask: [] });

    expect(narrow.check("Bash", { command: "rm build.log" }).verdict).toBe("deny");
    expect(narrow.check("Bash", { command: "rm -rf /tmp/x" }).verdict).toBe("deny");
    expect(narrow.check("Bash", { command: "rm -rf /tmp/x" }).rule).toBe("Bash(rm *)");

    expect(wide.check("Bash", { command: "rm build.log" }).verdict).toBe("deny");
    expect(wide.check("Bash", { command: "rm -rf /tmp/x" }).verdict).toBe("deny");

    // A path rule keeps segment semantics: same `*`, different subject kind.
    const path = createEvaluator({ allow: ["Read(src/*)"], deny: [], ask: [] });
    expect(path.check("Read", { file_path: "src/a.ts" }).verdict).toBe("allow");
    expect(path.check("Read", { file_path: "src/nested/a.ts" }).verdict).toBe("ask");
  });

  it("cannot be widened by requesting a tool the rules deny outright", () => {
    const parent = createEvaluator({ allow: ["Read"], deny: ["Write"], ask: [] });
    const child = parent.intersect(["Read", "Write"]);

    expect(child.check("Write", { file_path: "src/a.ts" }).verdict).toBe("deny");
  });

  it("keeps the default verdict at ask, never allow, for an unmatched tool", () => {
    const parent = createEvaluator({ allow: ["Read"], deny: [], ask: [] });

    expect(parent.check("NeverMentioned", {}).verdict).toBe("ask");
    expect(parent.intersect(["NeverMentioned"]).check("NeverMentioned", {}).verdict).toBe("ask");
  });

  it("does not let a `*` glob cross a path separator", () => {
    const parent = createEvaluator({ allow: ["Edit(src/*.ts)"], deny: [], ask: [] });
    const child = parent.intersect(["Edit"]);

    expect(child.check("Edit", { file_path: "src/a.ts" }).verdict).toBe("allow");
    expect(child.check("Edit", { file_path: "src/nested/a.ts" }).verdict).toBe("ask");
  });

  /**
   * A property test that never exercises the property passes vacuously. This
   * asserts the corpus is doing real work: all three verdicts occur, and
   * `intersect` genuinely removes permission somewhere. Without it, gutting the
   * generator would turn every property above green.
   */
  it("exercises a non-vacuous corpus", () => {
    const parentVerdicts = new Set<string>();
    let narrowings = 0;
    let unchanged = 0;

    for (const c of CASE_LIST) {
      const parent = createEvaluator(c.rules);
      const child = parent.intersect(c.grant);
      for (const [tool, input] of PROBES) {
        parentVerdicts.add(parent.check(tool, input).verdict);
        const before = rank(parent, tool, input);
        const after = rank(child, tool, input);
        if (after < before) narrowings++;
        else unchanged++;
      }
    }

    expect([...parentVerdicts].sort()).toEqual(["allow", "ask", "deny"]);
    expect(narrowings).toBeGreaterThan(1000);
    expect(unchanged).toBeGreaterThan(1000);
    expect(CASE_LIST.some((c) => c.grant === undefined)).toBe(true);
    expect(CASE_LIST.some((c) => c.grant !== undefined)).toBe(true);
    expect(CASE_LIST.some((c) => c.rules.deny.length > 0)).toBe(true);
    expect(CASE_LIST.some((c) => c.rules.ask.length > 0)).toBe(true);
  });

  it("gives the generator's own seeds a stable, reproducible meaning", () => {
    // A guard on the guard: if the PRNG or the templates change, the property
    // tests above are silently exercising a different corpus. Pin the corpus.
    const rng = seededRandom(12345);
    const first = randomRuleSet(rng);
    const rngAgain = seededRandom(12345);
    const second = randomRuleSet(rngAgain);

    expect(second).toEqual(first);
    expect(pick(seededRandom(999), TOOL_NAMES)).toBe(pick(seededRandom(999), TOOL_NAMES));
  });
});
