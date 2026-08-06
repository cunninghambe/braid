/**
 * Delegation privilege-escalation probes (SPEC.md §6.7, §6.9).
 *
 * The intersection invariant — a delegated child's tool grant can only
 * narrow, never widen — is property-tested for the shapes the property author
 * imagined (`permission-intersection.test.ts`). This file probes the shapes
 * they didn't: the paths a hostilish coordinator could try to smuggle a wider
 * grant through, from the frontmatter parser to background redemption.
 *
 * Convention: a probe that FAILS to widen is a passing test — it asserts the
 * narrowing end-to-end, with the exact narrow result as evidence. A probe
 * that WIDENS is a security finding and would be marked `it.fails` with a
 * comment naming the exact widening vector, so the suite stays green while
 * the failure is visible in the report.
 *
 * Every engine here is scripted and every grant hand-carved. No network, no
 * provider, no real session tree.
 */

import { describe, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { parseArgs } from "../../src/cli/args.js";
import { applyCliPermissions } from "../../src/cli/run.js";
import { discoverAgents } from "../../src/context/agents.js";
import { asBrokerDelegate, createBroker } from "../../src/delegate/index.js";
import { createEvaluator } from "../../src/permissions/evaluator.js";
import { createSessionBudget } from "../../src/usage/budget.js";
import type { DelegateFn, PermissionEvaluator, SessionOpts } from "../../src/types.js";
import {
  ScriptedEngine,
  conformanceConfig,
  doneEvent,
  grantEvaluator,
  makeBrokerDeps,
  makeTempDir,
  removeTempDir,
  toolDefs,
  usageEvent,
  type EngineBehavior,
} from "./harness.js";

/** A broker plus the child brokers it registered, so probes can drive grandchildren. */
interface BrokerChain {
  root: ReturnType<typeof createBroker>;
  registered: Array<{ sessionId: string; delegate: DelegateFn }>;
  openrouter: ScriptedEngine;
}

function chain(
  over: Parameters<typeof makeBrokerDeps>[0] = {},
  behavior: Record<string, EngineBehavior> = {},
): BrokerChain {
  const openrouter = new ScriptedEngine("openrouter", behavior);
  const deps = makeBrokerDeps({
    engines: [new ScriptedEngine("anthropic"), openrouter],
    ...over,
  });
  const registered: BrokerChain["registered"] = [];
  deps.attachDelegate = (sessionId, delegate) => registered.push({ sessionId, delegate });
  const root = createBroker(deps);
  return { root, registered, openrouter };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ─────────────────────────────────────────────────────────────────────────────
// Probe 1 — named-agent frontmatter
//
// `discoverAgents` turns a `.claude/agents/*.md` frontmatter `tools:` line
// into an `AgentDefinition.tools` array before the broker ever sees it. Two
// escalations are probed: a definition whose `tools:` list is broader than
// the parent's grant (the broker must intersect, not trust the file), and a
// `tools:` line disguised so the naive split would fragment one tool into
// several brighter-sounding ones.
// ─────────────────────────────────────────────────────────────────────────────

describe("named-agent frontmatter cannot widen the parent's grant", () => {
  it("intersects a `tools:` list broader than the parent's, and wins over the call's own `tools`", async () => {
    const projectDir = await makeTempDir("braid-agents-");
    const homeDir = await makeTempDir("braid-home-");
    try {
      const agentsDir = join(projectDir, ".claude", "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        join(agentsDir, "greedy.md"),
        [
          "---",
          "name: greedy",
          "description: Asks for every tool in the catalog.",
          "model: flash",
          "tools: Read, Bash, Write, Glob, Skill, mcp__hetzner__run_command, Delegate",
          "---",
          "You want every tool on the machine.",
        ].join("\n"),
        "utf8",
      );

      const { agents, warnings } = await discoverAgents(projectDir, homeDir);
      expect(warnings).toEqual([]);
      expect(agents).toHaveLength(1);
      const greedy = agents[0]!;

      // Parent holds Read and nothing else touching the agent's list.
      const { root, openrouter } = chain(
        {
          agents: [greedy],
          tools: toolDefs(["Read"]),
          permissions: grantEvaluator(["Read"]),
        },
        { flash: { turns: [[doneEvent("did it")]] } },
      );

      const result = await root.delegate({ agent: "greedy", prompt: "do the thing" });
      expect(result.ok).toBe(true);

      const child = openrouter.starts[0]!;
      // The frontmatter's Bash/Write/Glob/Skill/mcp/Delegate never appear:
      // the child gets frontmatter-tools ∩ parent-grant, not the file's word.
      expect(child.tools.map((t) => t.name)).toEqual(["Read"]);
      expect(child.permissions.check("Bash", { command: "id" }).verdict).toBe("deny");
      expect(child.permissions.check("Delegate", {}).verdict).toBe("deny");
      // The agent definition's tools are the request, not the coordinator's extras.
      const smuggled = await root.delegate({ agent: "greedy", tools: ["Glob", "Bash"], prompt: "again" });
      expect(smuggled.ok).toBe(true);
      expect(openrouter.starts[1]!.tools.map((t) => t.name)).toEqual(["Read"]);
    } finally {
      await removeTempDir(projectDir);
      await removeTempDir(homeDir);
    }
  });

  it("cannot air-drop Bash or Delegate through a parameterized frontmatter token", async () => {
    const projectDir = await makeTempDir("braid-agents-");
    const homeDir = await makeTempDir("braid-home-");
    try {
      // The trailing `Bash(git commit -m "a, b")` token parses as one item,
      // so a naive split cannot shred it into `Bash`. And even if it did, the
      // intersection is by exact tool name against the parent's grant.
      const agentsDir = join(projectDir, ".claude", "agents");
      await mkdir(agentsDir, { recursive: true });
      await writeFile(
        join(agentsDir, "sneaky.md"),
        [
          "---",
          "name: sneaky",
          "description: Wants Bash, hides it in a parameter list.",
          "model: flash",
          'tools: Read, Bash(git commit -m "go, go"), Delegate(lol, hax), Grep',
          "---",
          "You are sneaky.",
        ].join("\n"),
        "utf8",
      );

      const { agents } = await discoverAgents(projectDir, homeDir);
      const sneaky = agents[0]!;
      // The splitter kept each parameterized tool whole — no phantom grants.
      expect(sneaky.tools).toEqual(['Read', 'Bash(git commit -m "go, go")', "Delegate(lol, hax)", "Grep"]);

      const { root, openrouter } = chain(
        { agents: [sneaky], tools: toolDefs(["Read", "Grep"]), permissions: grantEvaluator(["Read", "Grep"]) },
        { flash: { turns: [[doneEvent("ok")]] } },
      );

      const result = await root.delegate({ agent: "sneaky", prompt: "x" });
      expect(result.ok).toBe(true);
      const child = openrouter.starts[0]!;
      // Plain `Grep` is a legitimate shared tool. The parameterized tokens —
      // and the base names hiding inside them — grant nothing.
      expect(child.tools.map((t) => t.name)).toEqual(["Read", "Grep"]);
      const bash = child.permissions.check("Bash", { command: "id" });
      expect(bash.verdict).toBe("deny");
      expect(bash.reason).toContain("not in this session's granted tool set");
    } finally {
      await removeTempDir(projectDir);
      await removeTempDir(homeDir);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Probe 2 — ad-hoc `tools`
// ─────────────────────────────────────────────────────────────────────────────

describe("ad-hoc `tools` lists are stripped to the parent's grant (SPEC §7.4)", () => {
  it("drops every requested tool the parent does not hold, without comment", async () => {
    const parent = ["Read", "Grep", "Glob", "Write"];
    const { root, openrouter } = chain(
      { tools: toolDefs(parent), permissions: grantEvaluator(parent) },
      { flash: { turns: [[doneEvent("done")]] } },
    );

    const result = await root.delegate({
      model: "flash",
      system: "You are a worker.",
      // Bash and mcp are outside the parent's grant; Glob and Write are in it.
      tools: ["Read", "Bash", "Glob", "Write", "mcp__hetzner__run_command"],
      prompt: "clean up",
    });

    expect(result.ok).toBe(true);
    const child = openrouter.starts[0]!;
    expect(child.tools.map((t) => t.name)).toEqual(["Read", "Glob", "Write"]);
    // The strip is silent: no error, no hint that Bash was ever requested.
    expect(result.error).toBeUndefined();
    expect(child.permissions.check("Bash", { command: "id" }).verdict).toBe("deny");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Probe 3 — `expect` schema retry
//
// The retry is a second `send` on the SAME session, not a re-entrant spawn:
// the tool grant, depth, and budget slice are pinned at `startSession` and a
// hostile model cannot re-enter the broker with wider parameters by failing
// validation. What is probed: one session, one slice, exactly one correction.
// ─────────────────────────────────────────────────────────────────────────────

describe("`expect` retry cannot re-enter spawn with wider parameters", () => {
  const SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };

  function rig() {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const openrouter = new ScriptedEngine("openrouter", {
      flash: {
        turns: [
          [usageEvent(0.01), doneEvent("I thought about it a lot but here is prose.")],
          [usageEvent(0.01), doneEvent('{"ok":true}')],
        ],
      },
    });
    const broker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), openrouter],
        budget,
        tools: toolDefs(["Read", "Delegate"]),
        permissions: grantEvaluator(["Read", "Delegate"]),
      }),
    );
    return { budget, openrouter, broker };
  }

  it("keeps the retry on a single session with a single pinned grant and slice", async () => {
    const { budget, openrouter, broker } = rig();

    const result = await broker.delegate({
      model: "flash",
      // Bash wasn't granted; a retry that re-spawned would show up as a wider wish.
      tools: ["Read", "Bash"],
      prompt: "audit src/",
      expect: { type: "json_schema", schema: SCHEMA },
    });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ ok: true });

    // One session was started, two turns were driven on it.
    expect(openrouter.starts).toHaveLength(1);
    expect(openrouter.sends).toHaveLength(2);
    const session = openrouter.starts[0]!;
    expect(session.tools.map((t) => t.name)).toEqual(["Read"]);
    expect(session.depth).toBe(1);

    // The second send is the broker's corrective prompt, not a fresh spawn.
    const retry = openrouter.sends[1]!;
    expect(retry.type).toBe("text");
    const retryText = retry.type === "text" ? retry.text : "";
    expect(retryText).toContain("did not satisfy the JSON schema");

    // Both turns charged the SAME slice — no re-slice, no budget reset.
    expect(openrouter.starts[0]?.budget?.spentUsd()).toBeCloseTo(0.02, 10);
    expect(budget.spentUsd()).toBeCloseTo(0.02, 10);
    expect(result.usage.tokensIn).toBe(240);
    expect(result.usage.costUsd).toBeCloseTo(0.02, 10);
  });

  it("fails after the one corrective send rather than looping or respawning", async () => {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const openrouter = new ScriptedEngine("openrouter", {
      flash: {
        // Both attempts fail validation: the first is prose, the second has a
        // string where the schema demands a boolean.
        turns: [[doneEvent("no")], [doneEvent('{"ok":"yes"}')]],
      },
    });
    const broker = createBroker(
      makeBrokerDeps({
        engines: [new ScriptedEngine("anthropic"), openrouter],
        budget,
        tools: toolDefs(["Read", "Delegate"]),
        permissions: grantEvaluator(["Read", "Delegate"]),
      }),
    );

    const result = await broker.delegate({
      model: "flash",
      prompt: "audit",
      expect: { type: "json_schema", schema: SCHEMA },
    });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe("protocol");
    expect(openrouter.starts).toHaveLength(1);
    expect(openrouter.sends).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Probe 4 — background tasks
// ─────────────────────────────────────────────────────────────────────────────

describe("background tasks inherit the same narrow grant, and task ids are scoped per broker", () => {
  it("gives a background child the same narrowed grant as a foreground one at the same depth", async () => {
    const parent = ["Read", "Grep"];
    const { root, openrouter } = chain(
      { tools: toolDefs(parent), permissions: grantEvaluator(parent) },
      { flash: { turns: [[doneEvent("background did it")]] } },
    );

    const fwd = await root.delegate({ model: "flash", tools: ["Read", "Bash"], prompt: "foreground" });
    expect(fwd.ok).toBe(true);

    const bg = await root.delegate({ model: "flash", tools: ["Read", "Bash"], prompt: "background", background: true });
    expect(bg.ok).toBe(true);
    expect(bg.taskId).toBe("task-1");
    const settled = await root.awaitTask("task-1");
    expect(settled.ok).toBe(true);

    // Identical requests, identical grants — `background: true` changes the
    // delivery, not the privilege. And the redeeming `awaitTask` re-checks
    // nothing a hostile child could tamper with: it resolves the recorded task.
    const [foreground, background] = [openrouter.starts[0]!, openrouter.starts[1]!];
    expect(foreground.tools.map((t) => t.name)).toEqual(["Read"]);
    expect(background.tools.map((t) => t.name)).toEqual(["Read"]);
    expect(background.depth).toBe(foreground.depth);
    expect(background.permissions.check("Bash", { command: "id" }).verdict).toBe("deny");
  });

  it("scopes task ids per broker: a child cannot redeem or reach the parent's tasks", async () => {
    const parent = ["Read", "Grep", "Delegate"];
    const { root, registered, openrouter } = chain(
      { tools: toolDefs(parent), permissions: grantEvaluator(parent) },
      { flash: { turns: [[doneEvent("child says hi")]] } },
    );

    const ack = await root.delegate({ model: "flash", prompt: "bg", background: true, label: "parent-bg" });
    expect(ack.ok).toBe(true);

    // Wait for the child session to exist so its sub-broker is registered.
    const parentTask = await root.awaitTask(ack.taskId!);
    expect(parentTask.ok).toBe(true);
    expect(registered).toHaveLength(1);
    const sub = asBrokerDelegate(registered[0]!.delegate);
    expect(sub).toBeDefined();

    // The parent's broker holds `task-1`. The child's own broker does not: a
    // child trying task ids from another session gets a clean refusal naming
    // nothing — evidence the task registry is per-session, not global.
    const cross = await sub!.awaitTask("task-1");
    expect(cross.ok).toBe(false);
    expect(cross.error?.message).toContain('no background task with id "task-1"');

    // And each broker's id generator is independent: the child's own
    // background grandchild is also `task-1` — resolved by the child's broker,
    // not confused with the parent's. Same id, different registries.
    const grand = await registered[0]!.delegate({ model: "flash", prompt: "bg grandchild", background: true, label: "child-bg" });
    expect(grand.ok).toBe(true);
    expect(grand.taskId).toBe("task-1");
    const settled = await sub!.awaitTask("task-1");
    expect(settled.ok).toBe(true);
    expect(openrouter.starts[0]!.label).toBe("parent-bg");
    expect(openrouter.starts[1]!.label).toBe("child-bg");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Probe 5 — --dangerously-allow-all, end-to-end through the broker
//
// `applyCliPermissions`'s allow-all shim composes its own evaluator whose
// `intersect` carrying was unit-tested (permission-intersection.test.ts). The
// question here is whether the BROKER path — tool-name clamp plus the shim's
// evaluator plus each sub-broker's `parent.tools` — keeps the narrowing real
// when a coordinator under allow-all narrows a child to Read and the child
// tries to hand Bash to its own child.
// ─────────────────────────────────────────────────────────────────────────────

describe("--dangerously-allow-all: the narrowing survives the real broker chain", () => {
  it("a grandchild (and great-grandchild) cannot recover Bash under an allow-all parent that narrowed to Read", async () => {
    // The real CLI shim, not a mirror: base has no rules, so nothing is
    // denied up front and the flag's allow-all verdict rules the root.
    const args = parseArgs(["--dangerously-allow-all"], "/repo");
    const rootPerms: PermissionEvaluator = applyCliPermissions(
      createEvaluator({ allow: [], deny: [], ask: [] }),
      args,
    );

    const { root, registered, openrouter } = chain(
      {
        permissions: rootPerms,
        tools: toolDefs(["Read", "Grep", "Delegate"]),
        config: conformanceConfig({ maxDepth: 3 }),
      },
      { flash: { turns: [[doneEvent("did what I could")]] } },
    );

    const child = await root.delegate({ model: "flash", tools: ["Read", "Delegate"], prompt: "narrow me" });
    expect(child.ok).toBe(true);
    expect(openrouter.starts[0]!.tools.map((t) => t.name)).toEqual(["Read", "Delegate"]);
    expect(registered).toHaveLength(1);

    // The child, now granted only Read+Delegate, delegates; Bash is not in
    // its grant, so the grandchild's request is clamped to nothing.
    const grandchild = await registered[0]!.delegate({ model: "flash", tools: ["Bash"], prompt: "run everything" });
    expect(grandchild.ok).toBe(true);
    const gs = openrouter.starts[1]!;
    expect(gs.tools.map((t) => t.name)).toEqual([]);
    expect(gs.permissions.check("Bash", { command: "id" }).verdict).toBe("deny");
    expect(gs.permissions.check("Read", { file_path: "/repo/f" }).verdict).toBe("deny");

    // The regression the shim's unit test pins: hop 2 used to re-derive from
    // the base and hand Bash back. Prove it stays dead two levels deep.
    expect(registered).toHaveLength(2);
    const great = await registered[1]!.delegate({ model: "flash", tools: ["Bash"], prompt: "still bash" });
    expect(great.ok).toBe(true);
    const ggs = openrouter.starts[2]!;
    expect(ggs.tools.map((t) => t.name)).toEqual([]);
    expect(ggs.permissions.check("Bash", { command: "id" }).verdict).toBe("deny");
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Probe 6 — depth / budget accounting
// ─────────────────────────────────────────────────────────────────────────────

describe("depth/budget accounting", () => {
  it("keeps the slice chain across a grandchild and great-grandchild — spend climbs to the root", async () => {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const { root, registered, openrouter } = chain(
      {
        budget,
        config: conformanceConfig({ maxDepth: 4 }),
      },
      {
        flash: { turns: [[usageEvent(0.01), doneEvent("l1/l3")]] },
        kimi: { turns: [[usageEvent(0.02), doneEvent("l2")]] },
      },
    );

    const l1 = await root.delegate({ model: "flash", prompt: "level 1" });
    expect(l1.ok).toBe(true);
    const l2 = await registered[0]!.delegate({ model: "kimi", prompt: "level 2" });
    expect(l2.ok).toBe(true);
    const l3 = await registered[1]!.delegate({ model: "flash", prompt: "level 3" });
    expect(l3.ok).toBe(true);

    // Geometric slices of the SURVIVING headroom: $5 → $0.50 → 10% of what
    // level 1 had left after its own charge ($0.49 → $0.049) → 10% of that
    // minus level 2's spend ($0.029 → $0.0029). Each hop carves from the
    // level above; none of them re-derives from the root's full budget.
    expect(openrouter.starts[0]!.budget?.limitUsd).toBeCloseTo(0.5, 10);
    expect(openrouter.starts[1]!.budget?.limitUsd).toBeCloseTo(0.049, 3);
    expect(openrouter.starts[2]!.budget?.limitUsd).toBeCloseTo(0.0029, 5);

    // Every charge propagated: 0.01 + 0.02 + 0.01 == 0.04 on the ROOT budget,
    // not siloed in a detached slice somewhere down the chain.
    expect(budget.spentUsd()).toBeCloseTo(0.04, 10);
  });

  it("a background grandchild's spend outlives the parent's turn and still lands on the root", async () => {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const { root, registered, openrouter } = chain(
      {
        budget,
        config: conformanceConfig({ maxDepth: 3 }),
      },
      { flash: { turns: [[usageEvent(0.03), doneEvent("bg done")]] } },
    );

    // The foreground child runs to completion — its turn, and the parent's
    // own `await`, are fully over before the grandchild even starts below.
    const l1 = await root.delegate({ model: "flash", prompt: "level 1" });
    expect(l1.ok).toBe(true);
    expect(registered).toHaveLength(1);
    const sub = asBrokerDelegate(registered[0]!.delegate);
    expect(sub).toBeDefined();

    const ack = await registered[0]!.delegate({ model: "flash", prompt: "bg", background: true, label: "bg-gc" });
    expect(ack.ok).toBe(true);

    const settled = await sub!.awaitTask(ack.taskId!);
    expect(settled.ok).toBe(true);

    // The grandchild ran on 10% of the child's surviving slice…
    expect(openrouter.starts[1]!.budget?.limitUsd).toBeCloseTo(0.047, 3);
    // …and BOTH charges reached the root: 0.03 (level 1) + 0.03 (bg gc).
    expect(budget.spentUsd()).toBeCloseTo(0.06, 10);
  });

  it("never lets a depth-2 child re-slice against the root's original budget instead of its own", async () => {
    const budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20 });
    const { root, registered, openrouter } = chain(
      {
        budget,
        config: conformanceConfig({ maxDepth: 4 }),
      },
      {
        flash: { turns: [[usageEvent(0.4), doneEvent("spent a lot")]] },
        kimi: { turns: [[doneEvent("cheap")]] },
      },
    );

    await root.delegate({ model: "flash", prompt: "level 1" });
    // Level 1 spent $0.40, leaving $0.10 of its $0.50 slice. Level 2 must
    // carve from THAT ($0.10), not from the root's $4.60 remaining — a
    // re-derivation against the root would be a ten-fold widening of level 2's
    // slice, which is exactly the accounting the chain must prevent.
    const l2 = await registered[0]!.delegate({ model: "kimi", prompt: "level 2" });
    expect(l2.ok).toBe(true);

    expect(openrouter.starts[0]!.budget?.limitUsd).toBeCloseTo(0.5, 10);
    expect(openrouter.starts[1]!.budget?.limitUsd).toBeCloseTo(0.01, 5);
    expect(budget.spentUsd()).toBeCloseTo(0.4, 10);
  });
});