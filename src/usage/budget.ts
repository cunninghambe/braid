/**
 * Budgets, metering, and the reserve rule (SPEC.md §6.9).
 *
 * `CostBudget` (types.ts) is the minimal contract engines charge against.
 * `SessionBudget` extends it with the two-cap enforcement a real session
 * needs: a per-session ceiling and a rolling per-day ceiling, either of which
 * can bind. Delegation slices a budget for a child; charges a child makes
 * propagate up through every ancestor, so the root always reflects the whole
 * subtree's spend — that's what makes the day cap and the reserve threshold
 * meaningful across a fan-out of background children.
 */

import type { CostBudget } from "../types.js";

// ─────────────────────────────────────────────────────────────────────────────
// Contract
// ─────────────────────────────────────────────────────────────────────────────

export type BudgetBoundBy = "session" | "day";

export interface SessionBudget extends CostBudget {
  readonly dayLimitUsd: number;
  /** Total spend attributed to today, including this budget's own charges
   *  and everything charged by its descendants (via propagation). */
  spentTodayUsd(): number;
  /** Which cap is currently at or past its ceiling, if any. When both are,
   *  reports whichever is further over (by fraction of its own limit). */
  boundBy(): BudgetBoundBy | undefined;
  /** False once spend has crossed 95% of either cap — the last ~5% is
   *  reserved for wrap-up, so new background children should not start. */
  canStartBackgroundChild(): boolean;
  /** True once spend has gone past `limit * (1 + graceFraction)` on either
   *  cap — the hard stop after the grace buffer given to finish a turn. */
  graceExceeded(graceFraction: number): boolean;
  /** A child budget carved from this one's *remaining* headroom: `fraction`
   *  of `remainingUsd()` at slice time. The child shares this budget's day
   *  cap, and every charge the child makes propagates up to this budget (and
   *  from there to its own ancestors, all the way to the root). */
  sliceFor(fraction: number): SessionBudget;
}

// ─────────────────────────────────────────────────────────────────────────────
// Implementation
// ─────────────────────────────────────────────────────────────────────────────

class SessionBudgetImpl implements SessionBudget {
  readonly limitUsd: number;
  readonly dayLimitUsd: number;

  /** Cumulative spend charged directly against this instance, including
   *  everything propagated up from descendants. */
  private ownSpent = 0;

  /** Spend already on the books for today *before* this budget existed.
   *  Only meaningful at the root — children defer to their parent instead. */
  private readonly todayBaselineUsd: number;
  private readonly parent: SessionBudgetImpl | undefined;

  constructor(opts: {
    limitUsd: number;
    dayLimitUsd: number;
    spentTodayUsd?: number;
    parent?: SessionBudgetImpl;
  }) {
    this.limitUsd = opts.limitUsd;
    this.dayLimitUsd = opts.dayLimitUsd;
    this.todayBaselineUsd = opts.spentTodayUsd ?? 0;
    this.parent = opts.parent;
  }

  spentUsd(): number {
    return this.ownSpent;
  }

  remainingUsd(): number {
    return Math.max(0, this.limitUsd - this.ownSpent);
  }

  spentTodayUsd(): number {
    return this.parent ? this.parent.spentTodayUsd() : this.todayBaselineUsd + this.ownSpent;
  }

  charge(usd: number): boolean {
    this.ownSpent += usd;
    // Propagate first so any ancestor's spentTodayUsd()/spentUsd() reads
    // below are already consistent with this charge.
    this.parent?.charge(usd);
    return !this.isExhausted();
  }

  boundBy(): BudgetBoundBy | undefined {
    const sessionOver = this.ownSpent >= this.limitUsd;
    const dayOver = this.spentTodayUsd() >= this.dayLimitUsd;
    if (!sessionOver && !dayOver) return undefined;
    if (sessionOver && !dayOver) return "session";
    if (dayOver && !sessionOver) return "day";
    // Both over: report whichever cap is further exceeded, proportionally.
    const sessionFrac = fractionOf(this.ownSpent, this.limitUsd);
    const dayFrac = fractionOf(this.spentTodayUsd(), this.dayLimitUsd);
    return dayFrac >= sessionFrac ? "day" : "session";
  }

  canStartBackgroundChild(): boolean {
    const sessionFrac = fractionOf(this.ownSpent, this.limitUsd);
    const dayFrac = fractionOf(this.spentTodayUsd(), this.dayLimitUsd);
    return sessionFrac < 0.95 && dayFrac < 0.95;
  }

  graceExceeded(graceFraction: number): boolean {
    const sessionCeiling = this.limitUsd * (1 + graceFraction);
    const dayCeiling = this.dayLimitUsd * (1 + graceFraction);
    return this.ownSpent > sessionCeiling || this.spentTodayUsd() > dayCeiling;
  }

  sliceFor(fraction: number): SessionBudget {
    if (!(fraction > 0) || fraction > 1) {
      throw new RangeError(`sliceFor: fraction must be in (0, 1], got ${fraction}`);
    }
    return new SessionBudgetImpl({
      limitUsd: this.remainingUsd() * fraction,
      dayLimitUsd: this.dayLimitUsd,
      parent: this,
    });
  }

  private isExhausted(): boolean {
    return this.ownSpent >= this.limitUsd || this.spentTodayUsd() >= this.dayLimitUsd;
  }
}

/** `spent / limit`, treating a non-positive limit as already exhausted rather
 *  than dividing by zero (an `Infinity` limit — subscription budgets —
 *  correctly yields 0 for any finite spend). */
function fractionOf(spent: number, limit: number): number {
  if (limit <= 0) return spent > 0 ? Infinity : 0;
  return spent / limit;
}

// ─────────────────────────────────────────────────────────────────────────────
// Factory
// ─────────────────────────────────────────────────────────────────────────────

export interface CreateSessionBudgetOpts {
  /** Hard ceiling in USD for this session subtree. `Infinity` for subscription. */
  limitUsd: number;
  /** Rolling per-day ceiling in USD, shared across every session in the day. */
  dayLimitUsd: number;
  /** How much of the day's cap is already spent, from sources outside this
   *  budget (e.g. earlier sessions today, read from the usage ledger). */
  spentTodayUsd?: number;
}

/** Root session budget: enforces both the per-session and per-day caps. */
export function createSessionBudget(opts: CreateSessionBudgetOpts): SessionBudget {
  return new SessionBudgetImpl({
    limitUsd: opts.limitUsd,
    dayLimitUsd: opts.dayLimitUsd,
    spentTodayUsd: opts.spentTodayUsd ?? 0,
  });
}
