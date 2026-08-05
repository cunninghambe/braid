import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { UsageRecord } from "../types.js";
import { createSessionBudget, type SessionBudget } from "./budget.js";
import { appendUsage, formatUsageTable, ledgerPath, summarize } from "./ledger.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "braid-usage-"));
});

afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    ts: "2026-08-05T12:00:00.000Z",
    sessionId: "s1",
    engine: "openrouter",
    model: "flash",
    tokensIn: 1000,
    tokensOut: 100,
    tokensCached: 200,
    costUsd: 0.05,
    ...overrides,
  };
}

describe("appendUsage", () => {
  it("appends one newline-terminated JSON line per record", async () => {
    await appendUsage(record({ sessionId: "a" }), home);
    await appendUsage(record({ sessionId: "b" }), home);
    const text = await readFile(ledgerPath(home), "utf8");
    const lines = text.split("\n").filter((l) => l.length > 0);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).sessionId).toBe("a");
    expect(JSON.parse(lines[1]!).sessionId).toBe("b");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("never throws, even when the target directory can't be created", async () => {
    // homeDir itself is a plain file, so `mkdir(homeDir/.braid/usage, {recursive: true})`
    // must fail (ENOTDIR) — appendUsage must swallow that, not throw.
    const fileAsHome = join(home, "im-a-file");
    await writeFile(fileAsHome, "x");
    await expect(appendUsage(record(), fileAsHome)).resolves.toBeUndefined();
  });
});

describe("summarize", () => {
  it("groups by model, summing metered cost and excluding subscription from dollars", async () => {
    await appendUsage(
      record({ sessionId: "s1", model: "fable", engine: "anthropic", tokensIn: 1_200_000, tokensOut: 48_000, tokensCached: 890_000, costUsd: undefined }),
      home,
    );
    await appendUsage(
      record({ sessionId: "s1", model: "kimi", engine: "openrouter", tokensIn: 310_000, tokensOut: 12_000, tokensCached: 260_000, costUsd: 1.19 }),
      home,
    );
    await appendUsage(
      record({ sessionId: "s1", model: "flash", engine: "openrouter", tokensIn: 2_100_000, tokensOut: 190_000, tokensCached: 1_600_000, costUsd: 0.41 }),
      home,
    );

    const result = await summarize({ scope: "session", sessionId: "s1", groupBy: "model", homeDir: home });
    expect(result.groups).toHaveLength(3);

    const fable = result.groups.find((g) => g.key === "fable")!;
    expect(fable.tokensIn).toBe(1_200_000);
    expect(fable.costUsd).toBeUndefined();
    expect(fable.hasSubscriptionUsage).toBe(true);

    const kimi = result.groups.find((g) => g.key === "kimi")!;
    expect(kimi.costUsd).toBeCloseTo(1.19);
    expect(kimi.hasSubscriptionUsage).toBe(false);

    // Grand total: token totals include everything; costUsd sums only the metered records.
    expect(result.total.tokensIn).toBe(1_200_000 + 310_000 + 2_100_000);
    expect(result.total.costUsd).toBeCloseTo(1.19 + 0.41);
    expect(result.total.hasSubscriptionUsage).toBe(true);
  });

  it("scopes by session id, ignoring records from other sessions", async () => {
    await appendUsage(record({ sessionId: "s1", model: "flash", costUsd: 0.1 }), home);
    await appendUsage(record({ sessionId: "s2", model: "flash", costUsd: 0.2 }), home);

    const result = await summarize({ scope: "session", sessionId: "s1", groupBy: "model", homeDir: home });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.costUsd).toBeCloseTo(0.1);
  });

  it("scopes by today, excluding records from other days", async () => {
    await appendUsage(record({ ts: "2026-08-05T08:00:00.000Z", model: "flash", costUsd: 0.1 }), home);
    await appendUsage(record({ ts: "2026-08-04T08:00:00.000Z", model: "flash", costUsd: 0.2 }), home);

    const result = await summarize({
      scope: "today",
      groupBy: "model",
      homeDir: home,
      now: new Date("2026-08-05T20:00:00.000Z"),
    });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.costUsd).toBeCloseTo(0.1);
  });

  it("scopes by month, excluding records from other months", async () => {
    await appendUsage(record({ ts: "2026-08-01T08:00:00.000Z", model: "flash", costUsd: 0.1 }), home);
    await appendUsage(record({ ts: "2026-07-31T08:00:00.000Z", model: "flash", costUsd: 0.2 }), home);

    const result = await summarize({
      scope: "month",
      groupBy: "model",
      homeDir: home,
      now: new Date("2026-08-20T00:00:00.000Z"),
    });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]!.costUsd).toBeCloseTo(0.1);
  });

  it("groups by agent label, falling back to (root) for unlabeled records", async () => {
    await appendUsage(record({ sessionId: "s1", label: "test-writer", costUsd: 0.3 }), home);
    await appendUsage(record({ sessionId: "s1", label: undefined, costUsd: 0.4 }), home);

    const result = await summarize({ scope: "session", sessionId: "s1", groupBy: "agent", homeDir: home });
    const keys = result.groups.map((g) => g.key).sort();
    expect(keys).toEqual(["(root)", "test-writer"]);
  });

  it("returns an empty result for a missing ledger file", async () => {
    const result = await summarize({ scope: "today", groupBy: "model", homeDir: join(home, "never-written") });
    expect(result.groups).toEqual([]);
    expect(result.total.tokensIn).toBe(0);
    expect(result.total.costUsd).toBeUndefined();
  });
});

describe("formatUsageTable", () => {
  it("renders aligned columns with cost and a budget-share bar, per SPEC §6.9", async () => {
    await appendUsage(
      record({ sessionId: "s1", model: "fable", engine: "anthropic", tokensIn: 1_200_000, tokensOut: 48_000, tokensCached: 890_000, costUsd: undefined }),
      home,
    );
    await appendUsage(
      record({ sessionId: "s1", model: "kimi", engine: "openrouter", tokensIn: 310_000, tokensOut: 12_000, tokensCached: 260_000, costUsd: 1.19 }),
      home,
    );
    await appendUsage(
      record({ sessionId: "s1", model: "flash", engine: "openrouter", tokensIn: 2_100_000, tokensOut: 190_000, tokensCached: 1_600_000, costUsd: 0.41 }),
      home,
    );

    const result = await summarize({ scope: "session", sessionId: "s1", groupBy: "model", homeDir: home });
    const table = formatUsageTable(result, { budgetLimitUsd: 5 });
    const lines = table.split("\n");

    expect(lines[0]).toMatch(/^model\s+engine\s+tok in\s+tok out\s+cached\s+cost\s+budget share$/);

    const fableLine = lines.find((l) => l.startsWith("fable"))!;
    expect(fableLine).toContain("anthropic");
    expect(fableLine).toContain("1.2M");
    expect(fableLine).toContain("48k");
    expect(fableLine).toContain("890k");
    expect(fableLine).toContain("(subscription)");

    const kimiLine = lines.find((l) => l.startsWith("kimi"))!;
    expect(kimiLine).toContain("310k");
    expect(kimiLine).toContain("12k");
    expect(kimiLine).toContain("260k");
    expect(kimiLine).toContain("$1.19");
    // 1.19 / 5 = 23.8% -> rounds to 24%, with a proportional filled bar.
    expect(kimiLine).toContain("24%");

    const flashLine = lines.find((l) => l.startsWith("flash"))!;
    expect(flashLine).toContain("$0.41");
    expect(flashLine).toContain("8%");

    // All data rows (excluding header/total) share the header's column count.
    const headerCols = lines[0]!.trim().split(/\s{2,}/);
    expect(headerCols).toEqual(["model", "engine", "tok in", "tok out", "cached", "cost", "budget share"]);
  });

  it("groups by agent without an engine column", async () => {
    await appendUsage(record({ sessionId: "s1", label: "reviewer", costUsd: 0.5 }), home);
    const result = await summarize({ scope: "session", sessionId: "s1", groupBy: "agent", homeDir: home });
    const table = formatUsageTable(result);
    expect(table.split("\n")[0]).toMatch(/^agent\s+tok in\s+tok out\s+cached\s+cost\s+budget share$/);
    expect(table).not.toContain("anthropic");
  });
});

describe("budget dual-cap enforcement and child slicing (integration with the ledger's numbers)", () => {
  let budget: SessionBudget;

  beforeEach(() => {
    budget = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20, spentTodayUsd: 0 });
  });

  it("charges reduce remainingUsd and report which cap eventually binds", () => {
    expect(budget.charge(3)).toBe(true);
    expect(budget.remainingUsd()).toBeCloseTo(2);
    expect(budget.charge(2)).toBe(false); // now exactly at the session limit
    expect(budget.boundBy()).toBe("session");
  });

  it("the day cap can bind before the session cap when spentTodayUsd is already high", () => {
    const b = createSessionBudget({ limitUsd: 5, dayLimitUsd: 20, spentTodayUsd: 18 });
    expect(b.charge(1)).toBe(true); // session: 1/5, day: 19/20 -> neither exhausted
    expect(b.charge(1.5)).toBe(false); // day: 20.5/20 now over, session still under 5
    expect(b.boundBy()).toBe("day");
  });

  it("sliceFor draws from remaining headroom and propagates charges to the parent", () => {
    budget.charge(1); // remaining = 4
    const child = budget.sliceFor(0.5); // 0.5 * 4 = 2
    expect(child.limitUsd).toBeCloseTo(2);

    child.charge(1);
    expect(child.spentUsd()).toBeCloseTo(1);
    // The charge propagated: the parent's own spend now reflects it too.
    expect(budget.spentUsd()).toBeCloseTo(2); // 1 (own) + 1 (child)
    expect(budget.remainingUsd()).toBeCloseTo(3);
  });

  it("a grandchild's charge propagates all the way to the root", () => {
    const child = budget.sliceFor(1);
    const grandchild = child.sliceFor(1);
    grandchild.charge(0.75);
    expect(budget.spentUsd()).toBeCloseTo(0.75);
    expect(child.spentUsd()).toBeCloseTo(0.75);
  });
});

describe("canStartBackgroundChild / graceExceeded reserve rules", () => {
  it("blocks new background children once spend exceeds 95% of the session cap", () => {
    const b = createSessionBudget({ limitUsd: 10, dayLimitUsd: 100, spentTodayUsd: 0 });
    b.charge(9.4);
    expect(b.canStartBackgroundChild()).toBe(true);
    b.charge(0.2); // 9.6/10 = 96%
    expect(b.canStartBackgroundChild()).toBe(false);
  });

  it("blocks new background children once spend exceeds 95% of the day cap", () => {
    const b = createSessionBudget({ limitUsd: 1000, dayLimitUsd: 20, spentTodayUsd: 19.2 });
    expect(b.canStartBackgroundChild()).toBe(false);
  });

  it("graceExceeded is false within the configured grace fraction and true past it", () => {
    const b = createSessionBudget({ limitUsd: 5, dayLimitUsd: 1000, spentTodayUsd: 0 });
    b.charge(5.3); // 6% over
    expect(b.graceExceeded(0.1)).toBe(false); // within a 10% grace buffer
    b.charge(0.3); // now ~11.2% over
    expect(b.graceExceeded(0.1)).toBe(true);
  });

  it("an Infinity limit (subscription) never blocks background children or exceeds grace", () => {
    const b = createSessionBudget({ limitUsd: Infinity, dayLimitUsd: Infinity, spentTodayUsd: 0 });
    b.charge(1_000_000);
    expect(b.canStartBackgroundChild()).toBe(true);
    expect(b.graceExceeded(0.1)).toBe(false);
    expect(b.boundBy()).toBeUndefined();
  });
});
