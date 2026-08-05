/**
 * Usage ledger (SPEC.md §6.9).
 *
 * The substrate for cost tracking: every engine request appends one
 * `UsageRecord` to an append-only JSONL file at `~/.braid/usage/ledger.jsonl`.
 * Anthropic (subscription) records carry token counts but omit `costUsd` —
 * flat-rate, no per-call price, inventing one would be noise. Everything in
 * this module is a read-only view over that file, computed fresh on each call
 * (the ledger is expected to stay small enough that this is fine; SQLite is
 * the documented escape hatch if query performance ever demands it).
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { EngineId, UsageRecord } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Paths
// ─────────────────────────────────────────────────────────────────────────────

/** `~/.braid/usage/ledger.jsonl` */
export function ledgerPath(homeDir: string = homedir()): string {
  return join(homeDir, ".braid", "usage", "ledger.jsonl");
}

// ─────────────────────────────────────────────────────────────────────────────
// Append
// ─────────────────────────────────────────────────────────────────────────────

/** Directories we've already `mkdir -p`'d this process, so a hot append path
 *  costs exactly one `appendFile` call as required. */
const ensuredDirs = new Set<string>();

/**
 * Append one usage record. Crash-safe-ish: one `appendFile` call, newline
 * terminated. Never throws into the caller — a broken ledger must not take
 * down an in-flight session, so failures are swallowed and warned about.
 */
export async function appendUsage(record: UsageRecord, homeDir: string = homedir()): Promise<void> {
  const file = ledgerPath(homeDir);
  try {
    const dir = dirname(file);
    if (!ensuredDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    await appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
  } catch (err) {
    console.warn(`[braid] usage ledger: failed to append record: ${errorMessage(err)}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────────────────────

async function readAllRecords(homeDir: string): Promise<UsageRecord[]> {
  const file = ledgerPath(homeDir);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (isErrnoException(err) && err.code === "ENOENT") return [];
    console.warn(`[braid] usage ledger: could not read ${file}: ${errorMessage(err)}`);
    return [];
  }

  const records: UsageRecord[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    try {
      records.push(JSON.parse(trimmed) as UsageRecord);
    } catch {
      console.warn(`[braid] usage ledger: skipping malformed line in ${file}`);
    }
  }
  return records;
}

// ─────────────────────────────────────────────────────────────────────────────
// Summarize
// ─────────────────────────────────────────────────────────────────────────────

export interface SummarizeOptions {
  scope: "session" | "today" | "month";
  /** Required when `scope === "session"`. */
  sessionId?: string;
  groupBy: "model" | "agent";
  /** Defaults to `os.homedir()`; override for tests. */
  homeDir?: string;
  /** Defaults to `new Date()`; override for deterministic "today"/"month" tests. */
  now?: Date;
}

export interface UsageTotals {
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  /** Sum of metered spend only. Undefined when the group has no metered
   *  records at all — report as "(subscription)", never as $0. */
  costUsd: number | undefined;
  /** True when at least one record in the group was subscription (flat-rate) usage. */
  hasSubscriptionUsage: boolean;
}

export interface UsageGroup extends UsageTotals {
  key: string;
  /** Set only when every record in the group shares one engine (the normal
   *  case for `groupBy: "model"`; omitted for mixed or `groupBy: "agent"` groups). */
  engine?: EngineId;
}

export interface SummaryResult {
  scope: SummarizeOptions["scope"];
  groupBy: SummarizeOptions["groupBy"];
  groups: UsageGroup[];
  total: UsageTotals;
}

interface MutableGroup {
  key: string;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  meteredCostUsd: number;
  meteredCount: number;
  subscriptionCount: number;
  engines: Set<EngineId>;
}

function filterByScope(
  records: UsageRecord[],
  scope: SummarizeOptions["scope"],
  sessionId: string | undefined,
  now: Date,
): UsageRecord[] {
  if (scope === "session") {
    if (!sessionId) return [];
    return records.filter((r) => r.sessionId === sessionId);
  }
  if (scope === "today") {
    const day = now.toISOString().slice(0, 10);
    return records.filter((r) => r.ts.slice(0, 10) === day);
  }
  const month = now.toISOString().slice(0, 7);
  return records.filter((r) => r.ts.slice(0, 7) === month);
}

/**
 * Query the ledger. Groups by model or by delegated-role label, folding each
 * group into token totals plus metered cost — subscription records still
 * count toward tokens but are excluded from (and don't zero out) the dollar
 * sum, per SPEC §6.9.
 */
export async function summarize(options: SummarizeOptions): Promise<SummaryResult> {
  const homeDir = options.homeDir ?? homedir();
  const now = options.now ?? new Date();
  const records = await readAllRecords(homeDir);
  const filtered = filterByScope(records, options.scope, options.sessionId, now);

  const groups = new Map<string, MutableGroup>();
  for (const r of filtered) {
    const key = options.groupBy === "model" ? r.model : (r.label ?? "(root)");
    let g = groups.get(key);
    if (!g) {
      g = {
        key,
        tokensIn: 0,
        tokensOut: 0,
        tokensCached: 0,
        meteredCostUsd: 0,
        meteredCount: 0,
        subscriptionCount: 0,
        engines: new Set(),
      };
      groups.set(key, g);
    }
    g.tokensIn += r.tokensIn;
    g.tokensOut += r.tokensOut;
    g.tokensCached += r.tokensCached;
    g.engines.add(r.engine);
    if (r.costUsd !== undefined) {
      g.meteredCostUsd += r.costUsd;
      g.meteredCount += 1;
    } else {
      g.subscriptionCount += 1;
    }
  }

  const groupList: UsageGroup[] = [...groups.values()]
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((g) => {
      const engines = [...g.engines];
      const out: UsageGroup = {
        key: g.key,
        tokensIn: g.tokensIn,
        tokensOut: g.tokensOut,
        tokensCached: g.tokensCached,
        costUsd: g.meteredCount > 0 ? g.meteredCostUsd : undefined,
        hasSubscriptionUsage: g.subscriptionCount > 0,
      };
      if (engines.length === 1 && engines[0] !== undefined) out.engine = engines[0];
      return out;
    });

  const total: UsageTotals = groupList.reduce<UsageTotals>(
    (acc, g) => ({
      tokensIn: acc.tokensIn + g.tokensIn,
      tokensOut: acc.tokensOut + g.tokensOut,
      tokensCached: acc.tokensCached + g.tokensCached,
      costUsd: g.costUsd !== undefined ? (acc.costUsd ?? 0) + g.costUsd : acc.costUsd,
      hasSubscriptionUsage: acc.hasSubscriptionUsage || g.hasSubscriptionUsage,
    }),
    { tokensIn: 0, tokensOut: 0, tokensCached: 0, costUsd: undefined, hasSubscriptionUsage: false },
  );

  return { scope: options.scope, groupBy: options.groupBy, groups: groupList, total };
}

// ─────────────────────────────────────────────────────────────────────────────
// Formatting — the per-model table from SPEC §6.9
// ─────────────────────────────────────────────────────────────────────────────

export interface FormatUsageTableOptions {
  /** When set, each group's budget-share bar is `costUsd / budgetLimitUsd`.
   *  Otherwise it falls back to the group's share of the grand total metered
   *  spend shown in the table. */
  budgetLimitUsd?: number;
  /** Append a TOTAL row. Defaults to true. */
  showTotal?: boolean;
}

const BAR_WIDTH = 5;
const FILLED = "▮"; // ▮
const EMPTY = "▯"; // ▯

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${trimTrailingZero((n / 1_000_000).toFixed(1))}M`;
  if (n >= 1_000) return `${trimTrailingZero((n / 1_000).toFixed(1))}k`;
  return String(n);
}

function trimTrailingZero(s: string): string {
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}

function formatCostCell(costUsd: number | undefined, hasSubscriptionUsage: boolean): string {
  if (costUsd === undefined) return hasSubscriptionUsage ? "(subscription)" : "$0.00";
  return `$${costUsd.toFixed(2)}`;
}

function budgetBar(fraction: number): string {
  const clamped = Math.max(0, Math.min(1, fraction));
  const filled = Math.round(clamped * BAR_WIDTH);
  const bar = FILLED.repeat(filled) + EMPTY.repeat(BAR_WIDTH - filled);
  return `${bar} ${Math.round(fraction * 100)}%`;
}

function formatShareCell(
  costUsd: number | undefined,
  budgetLimitUsd: number | undefined,
  totalCostUsd: number | undefined,
): string {
  if (costUsd === undefined) return "";
  const denominator = budgetLimitUsd ?? totalCostUsd;
  if (denominator === undefined || denominator <= 0) return "";
  return budgetBar(costUsd / denominator);
}

function renderTable(rows: string[][]): string {
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const widths: number[] = [];
  for (let c = 0; c < colCount; c++) {
    let max = 0;
    for (const row of rows) {
      const cell = row[c] ?? "";
      if (cell.length > max) max = cell.length;
    }
    widths.push(max);
  }
  return rows
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd((widths[i] ?? 0) + 2))
        .join("")
        .trimEnd(),
    )
    .join("\n");
}

/** Renders the `/usage` panel table described in SPEC §6.9. */
export function formatUsageTable(result: SummaryResult, opts: FormatUsageTableOptions = {}): string {
  const showEngine = result.groupBy === "model";
  const showTotal = opts.showTotal ?? true;

  const headers = showEngine
    ? ["model", "engine", "tok in", "tok out", "cached", "cost", "budget share"]
    : ["agent", "tok in", "tok out", "cached", "cost", "budget share"];

  const rows = result.groups.map((g) => {
    const cells = showEngine
      ? [g.key, g.engine ?? "-", formatTokenCount(g.tokensIn), formatTokenCount(g.tokensOut), formatTokenCount(g.tokensCached)]
      : [g.key, formatTokenCount(g.tokensIn), formatTokenCount(g.tokensOut), formatTokenCount(g.tokensCached)];
    cells.push(formatCostCell(g.costUsd, g.hasSubscriptionUsage));
    cells.push(formatShareCell(g.costUsd, opts.budgetLimitUsd, result.total.costUsd));
    return cells;
  });

  const table = [headers, ...rows];

  if (showTotal) {
    const totalCells = showEngine
      ? [
          "TOTAL",
          "-",
          formatTokenCount(result.total.tokensIn),
          formatTokenCount(result.total.tokensOut),
          formatTokenCount(result.total.tokensCached),
        ]
      : [
          "TOTAL",
          formatTokenCount(result.total.tokensIn),
          formatTokenCount(result.total.tokensOut),
          formatTokenCount(result.total.tokensCached),
        ];
    totalCells.push(formatCostCell(result.total.costUsd, result.total.hasSubscriptionUsage));
    totalCells.push("");
    table.push(totalCells);
  }

  return renderTable(table);
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function isErrnoException(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && "code" in err;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
