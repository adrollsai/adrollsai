/* eslint-disable @typescript-eslint/no-explicit-any --
 * Razorpay payloads are loosely typed JSON and `profiles` rows come back untyped for the same
 * reason lib/automation/billing.ts is `any`: database.types.ts is stale.
 */
/**
 * What to do with a Razorpay server-to-server event.
 *
 * WHY THIS IS NOT INSIDE THE ROUTE FILE
 * `app/api/payment/razorpay/webhook/route.ts` may only export HTTP verbs and Next's route config, so
 * the decision logic cannot live there and be called from a test. It lives here instead, which also
 * keeps the route to what it should be: check the signature, hand over the payload, map the result
 * onto a status code.
 *
 * WHAT THIS REPLACED
 * The route used to be a second, independent implementation of activation, and it is the one that
 * left a paying customer locked out:
 *
 *   1. It computed the plan end date with `setMonth(getMonth() + durationMonths)`. The trial is
 *      `durationMonths: 0.23`, and `Date#setMonth` returns the SAME instant for a fraction smaller
 *      than one day-of-month — so `subscription_valid_until` was written as the moment of the
 *      payment. This event arrives about three seconds after capture, before the browser's verify
 *      call can finish, so the account read as `expired` and the customer was sent back to the
 *      paywall he had just paid to leave.
 *   2. It credited with `credits: currentCredits + creditsToAdd` — a read-then-write, so two
 *      concurrent events both read the same starting balance and one grant was lost — and it wrote
 *      no ledger row with a ref, which is why one ₹1,179 payment produced TWO identical `+1000`
 *      rows (`payment.captured` and `order.paid` both fire) that nothing could dedupe.
 *   3. It ignored every write error, so an activation that did nothing returned HTTP 200.
 *   4. It did not treat a trial as a trial: no `has_purchased_trial` flag (so the one-trial-per-user
 *      rule could be side-stepped), no calling-credit split (so the trialist could not place a
 *      single call), and `active` instead of `trialing`.
 *
 * None of that is re-implemented here. Plan activation goes through the one shared
 * `activateSubscription`; credit top-ups go through the same idempotent ledger RPCs the rest of the
 * app uses; and every failure is returned as a failure so the route can answer non-2xx and let
 * Razorpay retry — which is safe precisely because a retry is idempotent.
 */

import { RAZORPAY_CREDIT_PACKAGES, isCallingCreditPackage } from '@/utils/razorpay';
import { ADDONS } from '@/utils/subscription';
import { grantCallingCreditsOnce, grantCreditsOnce, creditBalance } from '@/lib/automation/billing';
import { activateSubscription, paymentRef } from '@/lib/automation/subscription-activation';

export const HANDLED_EVENTS = new Set(['payment.captured', 'order.paid', 'subscription.charged']);

export interface WebhookOutcome {
  ok: boolean;
  /** The HTTP status the route should answer with. Non-2xx makes Razorpay retry. */
  status: number;
  message: string;
  event?: string;
  handled?: 'subscription' | 'topup' | 'addon' | 'ignored';
  userId?: string;
  duplicate?: boolean;
  credits?: number | null;
}

/**
 * The notes on a Razorpay object, merged across the entities the event carries.
 *
 * Order notes are the authoritative copy (create-order writes them), payment notes normally carry
 * the same values, and a subscription charge carries them on the subscription. Merging all three
 * means an event shape we have not seen still resolves the buyer.
 */
export function notesOf(eventData: any): Record<string, any> {
  const payload = eventData?.payload || {};
  const merged: Record<string, any> = {};
  for (const entity of [
    payload?.order?.entity,
    payload?.payment?.entity,
    payload?.subscription?.entity,
  ]) {
    const notes = entity?.notes;
    if (notes && typeof notes === 'object' && !Array.isArray(notes)) {
      for (const [key, value] of Object.entries(notes)) {
        if (value !== null && value !== undefined && value !== '') merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Apply one gateway event. Extracted from the route so it can be driven with a fake database in
 * `scripts/verify-payment-activation.ts`; `now` is injectable for the same reason.
 */
export async function handleRazorpayEvent(
  eventData: any,
  admin: any,
  now: Date = new Date(),
): Promise<WebhookOutcome> {
  const event = String(eventData?.event || '');
  const payload = eventData?.payload || {};

  if (!HANDLED_EVENTS.has(event)) {
    return {
      ok: true,
      status: 200,
      message: `ignored ${event || 'unknown event'}`,
      event,
      handled: 'ignored',
    };
  }

  const notes = notesOf(eventData);
  const userId = notes?.userId;
  const paymentEntity = payload?.payment?.entity;
  const subEntity = payload?.subscription?.entity;
  const orderEntity = payload?.order?.entity;
  const paymentId =
    paymentEntity?.id || subEntity?.payment_id || subEntity?.id || orderEntity?.id || '';

  if (!paymentId) {
    // Without a payment id there is no idempotency key and nothing safe to do.
    console.error(`[razorpay/webhook] ${event} carried no payment id — nothing applied`);
    return { ok: false, status: 500, message: 'Payment id missing from webhook payload', event };
  }

  if (!userId) {
    // Not one of ours (no `userId` note). Nothing to apply, and retrying forever would not help.
    console.warn(`[razorpay/webhook] ${event} ${paymentId} carried no userId note — ignored`);
    return {
      ok: true,
      status: 200,
      message: 'no userId note; nothing to apply',
      event,
      handled: 'ignored',
    };
  }

  const planId = String(notes?.planId || '').toLowerCase().trim();
  const packageId = String(notes?.packageId || '').toLowerCase().trim();
  const addonId = String(notes?.addonId || '').toLowerCase().trim();
  const customCredits = Number(notes?.credits || 0);
  const ref = paymentRef(paymentId);

  // 1. A plan was bought.
  if (planId) {
    const result = await activateSubscription(admin, {
      userId,
      planId,
      paymentId,
      paymentType: notes?.paymentType || (event === 'subscription.charged' ? 'recurring' : 'one_time'),
      subscriptionId: subEntity?.id || null,
      durationDays: notes?.durationDays ?? null,
      durationMonths: notes?.durationMonths ?? null,
      now,
      source: 'webhook',
    });

    if (!result.ok) {
      return {
        ok: false,
        status: result.errorCode === 'trial-already-purchased' ? 400 : 500,
        message: result.error || 'Could not activate the plan',
        event,
        handled: 'subscription',
        userId,
      };
    }

    return {
      ok: true,
      status: 200,
      message: result.message,
      event,
      handled: 'subscription',
      userId,
      duplicate: result.duplicate,
      credits: result.credits,
    };
  }

  // 2. A credit pack was bought.
  if (packageId || customCredits > 0) {
    const packageConfig = RAZORPAY_CREDIT_PACKAGES[packageId];
    const creditsToAdd = packageConfig?.credits ?? customCredits;
    if (!(creditsToAdd > 0)) {
      return {
        ok: false,
        status: 500,
        message: `Unknown credit package "${packageId}" with no credit count — nothing granted`,
        event,
        handled: 'topup',
        userId,
      };
    }
    const packageName = packageConfig?.name || `Credits Top-Up (${creditsToAdd} Credits)`;

    // A CALLING pack tops up the locked calling pot. Paying for calling credits must not become
    // general credits, so the wallet is chosen here exactly as the verify route chooses it.
    const grant = isCallingCreditPackage(packageId)
      ? await grantCallingCreditsOnce(admin, {
          userId,
          amount: creditsToAdd,
          category: 'topup',
          description: `Recharged ${packageName} (#${paymentId.slice(-6)})`,
          ref,
        })
      : await grantCreditsOnce(admin, {
          userId,
          amount: creditsToAdd,
          category: 'topup',
          description: `Recharged ${packageName} (#${paymentId.slice(-6)})`,
          ref,
        });

    if (!grant.granted && !grant.duplicate) {
      return { ok: false, status: 500, message: 'Credits could not be applied', event, handled: 'topup', userId };
    }

    return {
      ok: true,
      status: 200,
      message: grant.duplicate
        ? `Top-up already applied — ${creditsToAdd.toLocaleString()} credits are in the wallet.`
        : `Recharged ${creditsToAdd.toLocaleString()} credits.`,
      event,
      handled: 'topup',
      userId,
      duplicate: grant.duplicate,
      credits: grant.balance ?? (await creditBalance(admin, userId)),
    };
  }

  // 3. An add-on was bought: it raises a quota, so the claim is a zero-credit ledger row that still
  // carries the payment ref, which is what makes a replay harmless.
  if (addonId) {
    const addonConfig = ADDONS[addonId as keyof typeof ADDONS];
    if (!addonConfig) {
      return {
        ok: false,
        status: 500,
        message: `Unknown add-on "${addonId}" — nothing applied`,
        event,
        handled: 'addon',
        userId,
      };
    }

    // The quota column is checked BEFORE the payment is claimed, and this order is the point. Every
    // `utils/subscription.ts` add-on names a column (`addon_images`, `addon_videos`, ...) that does
    // not exist on `profiles`, so the increment can never be written. Claiming first and failing
    // afterwards would leave a ledger row saying "applied" and a replay reading it as done — the
    // customer charged for a quota that cannot be raised.
    const { data: profile, error: readErr } = await admin
      .from('profiles')
      .select(addonConfig.quotaKey)
      .eq('id', userId)
      .maybeSingle();
    if (readErr || !profile) {
      console.error(
        `[razorpay/webhook] add-on ${addonId} cannot be applied: profiles.${addonConfig.quotaKey} ` +
          `is not a column — ${readErr?.message || 'no profile row'}`,
      );
      return {
        ok: false,
        status: 500,
        message: `Add-on cannot be applied: profiles.${addonConfig.quotaKey} does not exist. A human must credit this account.`,
        event,
        handled: 'addon',
        userId,
      };
    }

    const claim = await grantCreditsOnce(admin, {
      userId,
      amount: 0,
      category: 'topup',
      description: `Add-on ${addonConfig.name} (#${paymentId.slice(-6)})`,
      ref,
    });
    if (!claim.granted && !claim.duplicate) {
      return {
        ok: false,
        status: 500,
        message: 'Add-on purchase could not be claimed',
        event,
        handled: 'addon',
        userId,
      };
    }
    if (claim.duplicate) {
      return {
        ok: true,
        status: 200,
        message: 'Add-on payment already applied.',
        event,
        handled: 'addon',
        userId,
        duplicate: true,
      };
    }

    const newCount =
      Number((profile as any)[addonConfig.quotaKey] || 0) + Number(addonConfig.amount || 1);
    const { error: writeErr } = await admin
      .from('profiles')
      .update({ [addonConfig.quotaKey]: newCount })
      .eq('id', userId);
    if (writeErr) {
      return {
        ok: false,
        status: 500,
        message: `Add-on quota update failed: ${writeErr.message || writeErr}`,
        event,
        handled: 'addon',
        userId,
      };
    }

    return {
      ok: true,
      status: 200,
      message: `Add-on ${addonConfig.name} applied.`,
      event,
      handled: 'addon',
      userId,
    };
  }

  // A payment we recognise but cannot classify. Silence here is how money goes missing, so it is
  // logged loudly and reported as a failure for a human to look at.
  console.error(
    `[razorpay/webhook] ${event} ${paymentId} for ${userId} has no planId, packageId or addonId in its notes — nothing applied`,
  );
  return {
    ok: false,
    status: 500,
    message: 'Payment could not be classified (no planId/packageId/addonId note)',
    event,
    handled: 'ignored',
    userId,
  };
}
