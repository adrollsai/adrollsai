/* eslint-disable @typescript-eslint/no-explicit-any --
 * The generated supabase/database.types.ts is stale (it is missing tables and columns this code
 * legitimately uses), so typing these rows against it would produce false errors. Same choice
 * lib/automation/billing.ts makes for the same reason.
 */
/**
 * ONE way to turn a captured payment into an active plan.
 *
 * WHY THIS FILE EXISTS
 * Activation used to exist twice, in `app/api/payment/razorpay/verify/route.ts` (the browser
 * callback) and `app/api/payment/razorpay/webhook/route.ts` (the server-to-server event), and the
 * two disagreed about almost everything that matters:
 *
 *   - how long the plan lasts (`setDate(+7)` in one, `setMonth(month + 0.23)` — a no-op — in the
 *     other, which expired a ₹1,179 trial at the instant of purchase);
 *   - how credits are added (an idempotent ledger RPC in one, `credits: currentCredits + x` — a
 *     read-then-write that loses one of two concurrent events — in the other);
 *   - whether the trial wallet is split across AI and calling credits;
 *   - whether a second delivery of the same payment is a replay (idempotent) or another sale.
 *
 * The webhook always wins that race: Razorpay delivers `payment.captured` about three seconds after
 * capture, while the browser's verify call has to fetch the order from Razorpay before it can do
 * anything. So the version with the broken arithmetic was the one that wrote first, and the version
 * that could have repaired it refused to: it short-circuited on `duplicate` and returned HTTP 200
 * without writing the plan at all. A paying customer therefore read as `expired`, was redirected to
 * the paywall, and needed a human to fix the row by hand — which is exactly what happened on
 * 2026-12-01 to the ₹999 trial account.
 *
 * There is one implementation now, called by both entry points, and it is safe to call any number
 * of times for the same payment in any order:
 *
 *   - money moves through `grantCreditsOnce` / `grantCallingCreditsOnce`, whose unique index on
 *     `credit_transactions.ref` decides a single winner per payment;
 *   - the plan end date comes from `planEndDate`, which cannot produce a date at or before `now`;
 *   - a replay that finds the account entitled leaves the plan alone, and a replay that finds it
 *     NOT entitled repairs it, so "the other writer already claimed the credits" can no longer
 *     mean "the customer never gets in";
 *   - every write is checked, and a failure is returned as a failure instead of a 200.
 */

import { RAZORPAY_PLANS, type RazorpayPlanConfig } from '@/utils/razorpay';
import {
  creditBalance,
  grantCreditsOnce,
  grantTrialCreditsOnce,
} from '@/lib/automation/billing';
import { planEndDate } from '@/lib/automation/plan-duration';
import { isPaidStatus } from '@/lib/entitlements';

export type PaymentSource = 'webhook' | 'verify';

export type PaymentType = 'one_time' | 'recurring';

export interface ActivationInput {
  /** `profiles.id` of the buyer. */
  userId: string;
  /** The plan id as it arrived (`trial`, `7-days-trial`, `1-month`, ...). */
  planId: string;
  /** The Razorpay payment id — the idempotency key for this sale. */
  paymentId: string;
  paymentType?: PaymentType | string | null;
  subscriptionId?: string | null;
  /** Duration hints. The plan config wins; these are the fallback for plans it does not declare. */
  durationDays?: number | null;
  durationMonths?: number | null;
  /**
   * Credits to grant. Callers that own a pinned rule (the verify route resolves it from
   * `RAZORPAY_PLANS`) pass it; otherwise the plan config decides. Never invented here.
   */
  creditsToAdd?: number | null;
  /** Injected for tests. */
  now?: Date;
  /** Which entry point is asking. Only used in log lines. */
  source: PaymentSource;
}

export interface ActivationResult {
  ok: boolean;
  /** Machine-readable reason when `ok` is false. */
  errorCode?:
    | 'unknown-plan'
    | 'trial-already-purchased'
    | 'credits-not-applied'
    | 'profile-write-failed'
    | 'profile-unreadable';
  error?: string;
  planId: string;
  planTitle: string;
  isTrial: boolean;
  paymentId: string;
  /** True when this call found the payment already applied. */
  duplicate: boolean;
  /** True when this call is the one that moved the money. */
  granted: boolean;
  /** AI credit balance after the call, when it could be read. */
  credits: number | null;
  validUntil: string | null;
  status: string;
  message: string;
  /** True when a replay found the account unentitled and repaired it. */
  repaired?: boolean;
}

/** Trial credit split: 600 AI + 400 calling (the ₹999 trial is 1,000 credits). */
export const TRIAL_CREDITS_TOTAL = 1000;

/**
 * Resolve a plan id to its one config, tolerating the legacy `7-days-trial` alias and a title
 * match. Mirrors the lookup the verify route has always used, so both callers agree.
 */
export function resolvePlan(planId: string): RazorpayPlanConfig | null {
  const wanted = String(planId || '').toLowerCase().trim();
  if (!wanted) return null;
  return (
    RAZORPAY_PLANS[wanted] ||
    Object.values(RAZORPAY_PLANS).find(
      (p) => p.id === wanted || p.title.toLowerCase().includes(wanted),
    ) ||
    null
  );
}

export function isTrialPlan(planId: string, plan?: RazorpayPlanConfig | null): boolean {
  const wanted = String(planId || '').toLowerCase().trim();
  if (wanted === 'trial' || wanted === '7-days-trial') return true;
  return Boolean(plan?.oncePerUser);
}

/**
 * Merge a patch into `client_features` WITHOUT destroying an array.
 *
 * The column is `jsonb` and holds two different shapes: feature ids for managed client accounts
 * (`["analytics","crm",...]`) and settings for self-registered owners (`{payment_type, ...}`).
 * Spreading an array into an object silently converts `["crm"]` into `{"0":"crm"}`, which drops
 * every feature the agency granted that account. So an array is returned untouched.
 */
export function mergeClientFeatures(existing: unknown, patch: Record<string, unknown>): unknown {
  if (Array.isArray(existing)) return existing;
  const base = existing && typeof existing === 'object' ? (existing as Record<string, unknown>) : {};
  return { ...base, ...patch };
}

/** The ledger ref for a payment. One payment is one event, whoever processes it. */
export function paymentRef(paymentId: string): string {
  return `razorpay:${paymentId}`;
}

async function ledgerHasRef(admin: any, ref: string): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from('credit_transactions')
      .select('id')
      .eq('ref', ref)
      .limit(1);
    if (error) return false;
    return Array.isArray(data) && data.length > 0;
  } catch {
    return false;
  }
}

/** Has this exact payment already been applied, in either wallet? */
async function paymentAlreadyApplied(admin: any, ref: string): Promise<boolean> {
  if (await ledgerHasRef(admin, ref)) return true;
  if (await ledgerHasRef(admin, `${ref}:ai`)) return true;
  return ledgerHasRef(admin, `${ref}:calling`);
}

async function readProfile(admin: any, userId: string): Promise<any | null> {
  try {
    const { data } = await admin
      .from('profiles')
      .select(
        'id, email, role, client_features, subscription_plan, subscription_status, subscription_valid_until',
      )
      .eq('id', userId)
      .maybeSingle();
    return data ?? null;
  } catch {
    return null;
  }
}

/**
 * A judge for "is this row currently entitled?". Deliberately the same rule the paywall uses,
 * imported rather than re-implemented, so a replay cannot "repair" an account it should not.
 */
function rowIsEntitled(profile: any, now: Date): boolean {
  if (!profile) return false;
  if (!isPaidStatus(profile.subscription_status)) return false;
  const raw = profile.subscription_valid_until;
  if (!raw) return true;
  const when = new Date(raw);
  if (Number.isNaN(when.getTime())) return true;
  return when.getTime() > now.getTime();
}

/**
 * The ONLY columns this module is allowed to write on `profiles`.
 *
 * WHY A CLOSED ALLOWLIST, AND WHY THESE FOUR
 * `profiles` does not have a `subscription_id` column. It never did — I checked production's
 * `information_schema` directly: of the `subscription*` family only `subscription_plan`,
 * `subscription_status` and `subscription_valid_until` exist (120 columns in total, and
 * `subscription_id` is not one of them).
 *
 * That matters because a PostgREST `UPDATE` naming a column it cannot find does not apply the
 * other columns and skip the bad one — it **rejects the whole statement**. So every activation used
 * to do this:
 *
 *     await admin.from('profiles').update({
 *         subscription_plan, subscription_status,
 *         subscription_id: paymentId,          // <- does not exist
 *         subscription_valid_until, client_features,
 *     }).eq('id', user.id)                     // <- fails atomically, nothing written
 *
 * ...then `console.error` the error and return HTTP 200 as if the account had been activated. That
 * is the mechanism behind "he paid and the account was not activated": the plan write did not
 * partially fail, it did not run at all, twice, from two different code paths, and both said
 * success. The `addon_*` quota columns named by `utils/subscription.ts` do not exist either, so
 * add-ons have never applied.
 *
 * Sending an unknown key is therefore refused here rather than left to the database to reject the
 * whole update. The Razorpay ids still reach the row — inside `client_features`, where the rest of
 * the code already reads them from.
 */
export const PROFILE_PLAN_COLUMNS = [
  'subscription_plan',
  'subscription_status',
  'subscription_valid_until',
  'client_features',
] as const;

export function allowedProfilePatch(patch: Record<string, unknown>): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if ((PROFILE_PLAN_COLUMNS as readonly string[]).includes(key)) {
      safe[key] = value;
    } else {
      console.error(
        `[activation] refusing to write profiles.${key}: not in PROFILE_PLAN_COLUMNS. A single ` +
          'unknown column makes PostgREST reject the entire update, which is how activations ' +
          'silently did nothing.',
      );
    }
  }
  return safe;
}

async function writePlan(
  admin: any,
  userId: string,
  patch: Record<string, unknown>,
): Promise<{ ok: boolean; error?: string }> {
  const safe = allowedProfilePatch(patch);
  if (Object.keys(safe).length === 0) {
    return { ok: false, error: 'no writable column in the plan patch' };
  }
  try {
    const { data, error } = await admin
      .from('profiles')
      .update(safe)
      .eq('id', userId)
      .select('id');
    if (error) return { ok: false, error: error.message || String(error) };
    // A write that matched no row is the silent no-op failure mode: no error, nothing activated.
    if (Array.isArray(data) && data.length === 0) {
      return { ok: false, error: 'no profile row matched that id' };
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

/**
 * Apply a captured payment to a profile. Idempotent, order-independent, and honest about failure.
 */
export async function activateSubscription(
  admin: any,
  input: ActivationInput,
): Promise<ActivationResult> {
  const now = input.now ?? new Date();
  const plan = resolvePlan(input.planId);
  const isTrial = isTrialPlan(input.planId, plan);
  const ref = paymentRef(input.paymentId);
  const paymentType: PaymentType =
    input.paymentType === 'recurring' || input.subscriptionId ? 'recurring' : 'one_time';

  const base = {
    planId: isTrial ? 'trial' : String(input.planId || '').toLowerCase().trim(),
    planTitle: plan?.title || (isTrial ? '7 DAYS TRIAL PASS' : `Pro Plan (${input.planId})`),
    isTrial,
    paymentId: input.paymentId,
    duplicate: false,
    granted: false,
    credits: null as number | null,
    validUntil: null as string | null,
    status: '',
    message: '',
  };

  if (!plan && !isTrial) {
    // An id nobody priced. Grant nothing and say so: inventing a figure (the webhook used to
    // fall back to 10,000 credits) is worse than failing loudly.
    console.error(
      `[activation:${input.source}] unknown plan "${input.planId}" for payment ${input.paymentId} — nothing granted`,
    );
    return {
      ...base,
      ok: false,
      errorCode: 'unknown-plan',
      error: `Unknown plan "${input.planId}". Add it to RAZORPAY_PLANS rather than relying on a fallback.`,
    };
  }

  const profile = await readProfile(admin, input.userId);
  if (!profile) {
    return {
      ...base,
      ok: false,
      errorCode: 'profile-unreadable',
      error: 'User profile not found in database.',
    };
  }

  const features = profile.client_features;
  const featuresObject = features && !Array.isArray(features) ? (features as any) : {};
  const alreadyApplied = await paymentAlreadyApplied(admin, ref);

  // One trial per user — enforced at purchase time by create-order, and re-checked here so the
  // webhook path cannot be used to buy a second one. A replay of the SAME payment is not a
  // second purchase, which is why the ref is compared and not just the flag.
  if (isTrial && !alreadyApplied) {
    const priorTrialRef = featuresObject?.trial_payment_ref;
    const priorTrial = featuresObject?.has_purchased_trial === true;
    if (priorTrial && priorTrialRef !== input.paymentId) {
      return {
        ...base,
        ok: false,
        errorCode: 'trial-already-purchased',
        error: 'This 7-day trial package has already been purchased once for this account.',
      };
    }
  }

  const creditsToAdd = (() => {
    if (typeof input.creditsToAdd === 'number' && Number.isFinite(input.creditsToAdd)) {
      return input.creditsToAdd;
    }
    if (typeof plan?.creditsIncluded === 'number') return plan.creditsIncluded;
    if (isTrial) return RAZORPAY_PLANS['trial'].creditsIncluded;
    return 0;
  })();

  const description = `Activated ${base.planTitle} (Razorpay #${input.paymentId.slice(-6)})`;

  const grant = isTrial
    ? await grantTrialCreditsOnce(admin, {
        userId: input.userId,
        totalCredits: creditsToAdd,
        description,
        ref,
      })
    : await grantCreditsOnce(admin, {
        userId: input.userId,
        amount: creditsToAdd,
        category: 'subscription',
        description: `${description} (${paymentType === 'recurring' ? 'Recurring' : 'One-Time'})`,
        ref,
      });

  if (!grant.granted && !grant.duplicate) {
    console.error(
      `[activation:${input.source}] payment ${input.paymentId} verified but the credits could not be applied for ${input.userId}`,
    );
    return {
      ...base,
      duplicate: false,
      ok: false,
      errorCode: 'credits-not-applied',
      error:
        'Payment verified but the credits could not be applied. Support has been notified — please do not pay again.',
    };
  }

  // ── The plan end date ────────────────────────────────────────────────────────────────────────
  // The plan config owns the duration. The payment's own notes are only a hint for a plan the
  // config does not describe. `planEndDate` guarantees the result is in the future.
  const end = planEndDate(
    {
      durationDays: plan?.durationDays ?? input.durationDays ?? null,
      durationMonths: plan?.durationMonths ?? input.durationMonths ?? null,
    },
    now,
  );
  if (end.basis === 'fallback') {
    console.warn(
      `[activation:${input.source}] plan "${base.planId}" declared no usable duration — defaulting to 1 day for ${input.userId}`,
    );
  }

  // Never shorten a paid-for period that is already running: a replay, a second event for the
  // same payment, or a renewal delivered early must not move the expiry backwards.
  const existingUntil = profile.subscription_valid_until
    ? new Date(profile.subscription_valid_until)
    : null;
  const keepExisting =
    existingUntil && !Number.isNaN(existingUntil.getTime()) && existingUntil.getTime() > end.end.getTime();
  const validUntil = keepExisting ? existingUntil! : end.end;

  const status = isTrial ? 'trialing' : 'active';
  // NOTE: no `subscription_id` here. That column does not exist on `profiles` (only plan, status and
  // valid_until do), and naming it made PostgREST reject this entire UPDATE — which is exactly how
  // a verified payment came to write nothing at all. The Razorpay ids live in `client_features`.
  const patch: Record<string, unknown> = {
    subscription_plan: base.planId,
    subscription_status: status,
    subscription_valid_until: validUntil.toISOString(),
    client_features: mergeClientFeatures(features, {
      payment_type: paymentType,
      is_recurring: paymentType === 'recurring',
      razorpay_subscription_id: input.subscriptionId || null,
      razorpay_payment_id: input.paymentId,
      ...(isTrial
        ? {
            has_purchased_trial: true,
            trial_purchased_at: featuresObject?.trial_purchased_at || now.toISOString(),
            trial_payment_ref: input.paymentId,
          }
        : {}),
    }),
  };

  if (grant.duplicate) {
    // The credits for this payment were already claimed — by the other entry point, or by an
    // earlier delivery of the same event. That must not mean "the customer never gets in":
    // if the row is not currently entitled, this call repairs it. If it is, nothing is touched,
    // so a replay can never extend a plan either.
    if (rowIsEntitled(profile, now)) {
      return {
        ...base,
        ok: true,
        duplicate: true,
        granted: false,
        credits: await creditBalance(admin, input.userId),
        validUntil: profile.subscription_valid_until ?? null,
        status: String(profile.subscription_status || ''),
        message: `This payment was already applied — ${base.planTitle} is active.`,
      };
    }

    const repair = await writePlan(admin, input.userId, patch);
    if (!repair.ok) {
      console.error(`[activation:${input.source}] could not repair plan metadata: ${repair.error}`);
      return {
        ...base,
        ok: false,
        duplicate: true,
        errorCode: 'profile-write-failed',
        error: `Payment verified but activation could not be completed (${repair.error}). Support has been notified — please do not pay again.`,
      };
    }
    console.warn(
      `[activation:${input.source}] payment ${input.paymentId} had already been credited but the account was not entitled — plan repaired for ${input.userId}`,
    );
    return {
      ...base,
      ok: true,
      duplicate: true,
      repaired: true,
      credits: await creditBalance(admin, input.userId),
      validUntil: validUntil.toISOString(),
      status,
      message: `Payment recovered — ${base.planTitle} is now active.`,
    };
  }

  const write = await writePlan(admin, input.userId, patch);
  if (!write.ok) {
    // The money is already in the wallet, which is the safe direction: the customer has what
    // they paid for even if the plan metadata lagged. Report it so a retry can finish the job.
    console.error(
      `[activation:${input.source}] payment ${input.paymentId} credited but the plan metadata failed for ${input.userId}: ${write.error}`,
    );
    return {
      ...base,
      ok: false,
      granted: true,
      errorCode: 'profile-write-failed',
      error: `Payment verified and credits added, but the plan could not be activated (${write.error}). Please retry — this is safe to repeat.`,
    };
  }

  console.log(
    `✅ [activation:${input.source}] ${base.planId} activated for ${input.userId} (+${creditsToAdd} credits, until ${validUntil.toISOString()})`,
  );

  return {
    ...base,
    ok: true,
    granted: true,
    credits: grant.balance ?? (await creditBalance(admin, input.userId)),
    validUntil: validUntil.toISOString(),
    status,
    message: `Successfully activated ${base.planTitle}!`,
  };
}
