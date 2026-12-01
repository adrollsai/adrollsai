/**
 * When does a plan that was just paid for actually end?
 *
 * WHY THIS FILE EXISTS
 * A ₹1,179 trial was paid for on 2026-12-01 at 07:15:02 UTC, and at 07:15:05 the Razorpay
 * webhook wrote `subscription_valid_until` equal to the instant of the payment — a plan that
 * had already expired before the payment screen had even closed. `decidePaywall` (the one
 * entitlement rule) saw a date in the past, downgraded the account to `expired`, and the
 * customer who had just paid was redirected to the paywall.
 *
 * The cause was arithmetic, not logic:
 *
 *     planValidUntil.setMonth(planValidUntil.getMonth() + durationMonths)
 *
 * with `durationMonths: 0.23` (seven days, expressed as a fraction of a month). `Date#setMonth`
 * takes the fractional month literally and, because 0.23 of a month is less than a day *of the
 * month number*, the day-of-month never advances: `new Date().setMonth(m + 0.23)` returns the
 * date it started with. Verified against node: setting `2026-12-01T07:15:05Z` produced
 * `2026-12-01T07:15:05Z`.
 *
 * So the rule this module enforces is:
 *
 *   1. A plan declared in DAYS is added in whole days.
 *   2. A plan declared in whole MONTHS is added in whole months.
 *   3. A fractional number of months is split — whole months plus the remainder converted to
 *      days at a documented 30-day month — rather than being truncated. 0.23 -> 7 days.
 *   4. Whatever the input, a plan that has just been paid for can never end at or before the
 *      moment it started. If the arithmetic would produce that, it is corrected to one day and
 *      reported as `basis: 'fallback'` so the caller can log it instead of shipping it silently.
 *
 * PURE on purpose — no clock, no database, no Supabase — so the boundaries can be tested rather
 * than discovered by a paying customer. See `scripts/verify-payment-activation.ts`.
 */

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** The convention used when a plan is expressed as a fraction of a month. */
export const DAYS_PER_MONTH_FOR_FRACTIONS = 30;

export interface PlanDurationInput {
  durationDays?: number | null;
  durationMonths?: number | null;
}

export type PlanEndBasis = 'days' | 'months' | 'fractional-months' | 'fallback';

export interface PlanEndDate {
  /** The moment the paid-for period ends. Always strictly later than `now`. */
  end: Date;
  /** How the number was arrived at, so a caller can log a surprising one. */
  basis: PlanEndBasis;
  /** Whole-ish days granted, for logging and for sanity assertions. */
  days: number;
}

function positiveNumber(value: unknown): number | null {
  const n = Number(value);
  if (value === null || value === undefined || value === '') return null;
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function addDays(from: Date, days: number): Date {
  const end = new Date(from.getTime());
  end.setDate(end.getDate() + days);
  return end;
}

function addMonths(from: Date, months: number): Date {
  const end = new Date(from.getTime());
  end.setMonth(end.getMonth() + months);
  return end;
}

/**
 * A paid plan is never born already over.
 *
 * This is the guard that turns the whole class of bug into "the customer is fine and we logged
 * a warning" instead of "the customer paid and cannot get in".
 */
function neverAlreadyOver(
  candidate: Date,
  now: Date,
  basis: PlanEndBasis,
): PlanEndDate {
  if (candidate.getTime() > now.getTime()) {
    return {
      end: candidate,
      basis,
      days: Math.max(0, (candidate.getTime() - now.getTime()) / MS_PER_DAY),
    };
  }
  const end = addDays(now, 1);
  return { end, basis: 'fallback', days: 1 };
}

/**
 * The end of the period being paid for.
 *
 * `now` is passed in, never read from the clock, so every boundary is testable.
 */
export function planEndDate(
  duration: PlanDurationInput | null | undefined,
  now: Date = new Date(),
): PlanEndDate {
  const days = positiveNumber(duration?.durationDays);
  if (days !== null) {
    const whole = Math.max(1, Math.round(days));
    return neverAlreadyOver(addDays(now, whole), now, 'days');
  }

  const months = positiveNumber(duration?.durationMonths);
  if (months !== null) {
    if (Number.isInteger(months)) {
      return neverAlreadyOver(addMonths(now, months), now, 'months');
    }
    // A fraction of a month must not be truncated to nothing. Split it: the whole months are
    // added as months, and the remainder is expressed in days at the documented 30-day month.
    // 0.23 months -> 0 months + round(0.23 * 30) = 7 days.
    const wholeMonths = Math.floor(months);
    const remainderDays = Math.max(
      1,
      Math.round((months - wholeMonths) * DAYS_PER_MONTH_FOR_FRACTIONS),
    );
    const base = wholeMonths > 0 ? addMonths(now, wholeMonths) : now;
    return neverAlreadyOver(addDays(base, remainderDays), now, 'fractional-months');
  }

  // The plan declares no duration at all. One day is wrong in principle and right in practice:
  // it keeps the account reachable, it is logged as a fallback, and it is never a silent
  // "expired at the moment of purchase".
  return neverAlreadyOver(addDays(now, 1), now, 'fallback');
}
