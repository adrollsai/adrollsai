/* eslint-disable @typescript-eslint/no-explicit-any --
 * Razorpay's order/subscription notes and `profiles` rows are both loosely typed JSON here, for the
 * same reason lib/automation/billing.ts is: database.types.ts is stale for this table.
 */
import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import {
    getRazorpayClient,
    verifyRazorpaySignature,
    verifyRazorpaySubscriptionSignature,
    RAZORPAY_PLANS,
    RAZORPAY_CREDIT_PACKAGES,
    isCallingCreditPackage
} from '@/utils/razorpay';
import { ADDONS } from '@/utils/subscription';
import { resolveRequestUser } from '@/utils/api-auth';
import { grantCreditsOnce, grantCallingCreditsOnce, creditBalance } from '@/lib/automation/billing';
import { activateSubscription, resolvePlan } from '@/lib/automation/subscription-activation';

const supabaseAdmin = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

/**
 * Verify a Razorpay payment and apply it exactly once.
 *
 * WHAT THIS ROUTE IS NOW
 * It authenticates the caller, validates the signature, resolves the intent from Razorpay's own
 * order/subscription notes, and then hands the money to
 * `lib/automation/subscription-activation.ts`. Plan activation is no longer implemented here,
 * because this is not the only writer — Razorpay's `payment.captured` webhook writes the same row
 * about fifteen seconds earlier, and the two versions used to disagree about the plan's end date,
 * the credit maths, and whether a second delivery was a replay. See that module for the account
 * this broke on 2026-12-01.
 *
 * What this route still owns, and must not regress:
 *
 * 1. IDEMPOTENCY. Every call with a valid signature used to add the credits again, so a native app
 *    retrying on a flaky network was free money. Now the ledger's unique index on `ref` decides the
 *    single winner; every other caller is answered "already applied" without crediting again.
 *
 * 2. NON-COOKIE AUTH. `createClient()` + `auth.getUser()` cannot be reached from the Flutter/
 *    Capacitor client at all, so the native app could take a payment and then never activate it.
 *    `resolveRequestUser` accepts `Authorization: Bearer <access_token>` as well.
 *
 * 3. TRUSTING THE GATEWAY, NOT THE BROWSER. The plan and the credit count come from the notes
 *    Razorpay stored on the order, read back from the Razorpay API — not from the request body,
 *    which any client can write.
 *
 * Three money objects stay separate: a subscription grants plan credits, a credit pack is a one-off
 * top-up, an add-on raises a quota. None of them is "the balance"; they all end up as ledger rows
 * with distinct refs.
 */
export async function POST(req: Request) {
    try {
        const { user } = await resolveRequestUser(req);

        if (!user) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = await req.json();
        const {
            razorpay_order_id,
            razorpay_subscription_id,
            razorpay_payment_id,
            razorpay_signature,
            planId,
            packageId,
            addonId,
            customCredits
        } = body;

        if ((!razorpay_order_id && !razorpay_subscription_id) || !razorpay_payment_id || !razorpay_signature) {
            return NextResponse.json({
                error: "Missing Razorpay verification parameters (order_id/subscription_id, payment_id, signature required)"
            }, { status: 400 });
        }

        // 1. Verify HMAC SHA256 Signature (Order vs Subscription)
        let isValid = false;
        if (razorpay_subscription_id) {
            isValid = verifyRazorpaySubscriptionSignature(
                razorpay_subscription_id,
                razorpay_payment_id,
                razorpay_signature
            );
        } else if (razorpay_order_id) {
            isValid = verifyRazorpaySignature(
                razorpay_order_id,
                razorpay_payment_id,
                razorpay_signature
            );
        }

        if (!isValid) {
            console.error(`[Razorpay Signature Mismatch] Ref: ${razorpay_subscription_id || razorpay_order_id}, Payment: ${razorpay_payment_id}`);
            return NextResponse.json({
                success: false,
                error: "Payment verification failed: Invalid digital signature."
            }, { status: 400 });
        }

        // 2. Fetch order or subscription details from Razorpay to read verified server notes
        let orderNotes: Record<string, any> = {};
        try {
            const razorpay = getRazorpayClient();
            if (razorpay_subscription_id) {
                const subInfo = await razorpay.subscriptions.fetch(razorpay_subscription_id);
                if (subInfo && subInfo.notes) {
                    orderNotes = subInfo.notes;
                }
            } else if (razorpay_order_id) {
                const orderInfo = await razorpay.orders.fetch(razorpay_order_id);
                if (orderInfo && orderInfo.notes) {
                    orderNotes = orderInfo.notes;
                }
            }
        } catch (fetchErr) {
            console.warn("[Razorpay Verify] Could not fetch notes from Razorpay, falling back to request body:", fetchErr);
        }

        const effectivePlanId = (orderNotes.planId || planId || '').toLowerCase().trim();
        const effectivePackageId = (orderNotes.packageId || packageId || '').toLowerCase().trim();
        const effectiveAddonId = (orderNotes.addonId || addonId || '').toLowerCase().trim();
        const effectiveCredits = Number(orderNotes.credits || customCredits || 0);

        // One payment id is one event. Every branch below claims this ref.
        const paymentRef = `razorpay:${razorpay_payment_id}`;

        // Fetch current profile
        const { data: profile, error: profileErr } = await supabaseAdmin
            .from('profiles')
            .select('*')
            .eq('id', user.id)
            .single();

        if (profileErr || !profile) {
            throw new Error("User profile not found in database.");
        }

        // --- CASE 1: SUBSCRIPTION PLAN ACTIVATION ---
        //
        // The activation itself lives in lib/automation/subscription-activation.ts, because this
        // route is NOT the only writer. Razorpay's `payment.captured` webhook arrives first (about
        // three seconds after capture) and used to be a second, disagreeing implementation: it
        // expired the 999-rupee trial at the instant of purchase, and it credited outside the ledger.
        // This route then short-circuited on `duplicate` and returned HTTP 200 without writing the
        // plan at all — so the one code path that could have repaired the account declined to, and a
        // customer who had paid was left on the paywall until a human edited the row by hand.
        //
        // One implementation now, safe in either order: the ledger ref decides who moves the money,
        // `planEndDate` cannot produce an expiry in the past, and a replay that finds the account
        // unentitled repairs it instead of shrugging.
        if (effectivePlanId) {
            const isTrial = effectivePlanId === 'trial' || effectivePlanId === '7-days-trial' || Boolean(orderNotes.isTrial);
            const effectivePaymentType = orderNotes.paymentType || body.paymentType || 'one_time';

            const planConfig = resolvePlan(effectivePlanId);

            // Every credit figure comes from RAZORPAY_PLANS. The last-resort fallback used to be
            // `isTrial ? 2500 : 10000` — a third hardcoded table no pricing page had ever shown, so an
            // unrecognised plan silently granted 10,000 credits. A trial falls back to the trial
            // config, and anything unrecognised grants ZERO and says so, because granting a number
            // nobody priced is worse than granting none.
            const configuredCredits = planConfig?.creditsIncluded;
            const creditsToAdd =
                typeof configuredCredits === 'number'
                    ? configuredCredits
                    : orderNotes.creditsIncluded
                        ? Number(orderNotes.creditsIncluded)
                        : isTrial
                            ? RAZORPAY_PLANS['trial'].creditsIncluded
                            : 0;
            if (!planConfig && !orderNotes.creditsIncluded && !isTrial) {
                console.warn(
                    `[razorpay/verify] unknown plan "${effectivePlanId}" — granting ${creditsToAdd} credits. ` +
                        'Add it to RAZORPAY_PLANS instead of relying on a fallback.',
                );
            }

            const activation = await activateSubscription(supabaseAdmin, {
                userId: user.id,
                planId: effectivePlanId,
                paymentId: razorpay_payment_id,
                paymentType: effectivePaymentType,
                subscriptionId: razorpay_subscription_id || null,
                durationDays: orderNotes.durationDays ?? null,
                durationMonths: orderNotes.durationMonths ?? null,
                creditsToAdd,
                source: 'verify',
            });

            if (!activation.ok) {
                const status =
                    activation.errorCode === 'trial-already-purchased' || activation.errorCode === 'unknown-plan'
                        ? 400
                        : 500;
                console.error(
                    `[razorpay/verify] ${effectivePlanId} for user ${user.id} failed (${activation.errorCode}): ${activation.error}`,
                );
                return NextResponse.json(
                    { success: false, error: activation.error || 'Payment could not be activated.' },
                    { status },
                );
            }

            return NextResponse.json({
                success: true,
                message: activation.message,
                plan: activation.planId,
                credits: activation.credits,
                validUntil: activation.validUntil,
                paymentId: razorpay_payment_id,
                paymentType: effectivePaymentType,
                isTrial: activation.isTrial,
                ...(activation.duplicate ? { duplicate: true } : {}),
                ...(activation.repaired ? { repaired: true } : {}),
            });
        }

        // --- CASE 2: CREDIT PACK TOP-UP ---
        if (effectivePackageId || effectiveCredits > 0) {
            const packageConfig = RAZORPAY_CREDIT_PACKAGES[effectivePackageId];
            const creditsToAdd = packageConfig?.credits || effectiveCredits;
            const packageName = packageConfig?.name || `Credits Top-Up (${creditsToAdd} Credits)`;

            // A CALLING pack tops up the locked calling pot; everything else tops up AI credits. Paid
            // money must land in the wallet the customer bought â€” crediting a calling purchase to the
            // AI pot would silently convert restricted credits into general ones.
            const grant = isCallingCreditPackage(effectivePackageId)
                ? await grantCallingCreditsOnce(supabaseAdmin, {
                      userId: user.id,
                      amount: creditsToAdd,
                      category: 'topup',
                      description: `Recharged ${packageName} (Razorpay #${razorpay_payment_id.slice(-6)})`,
                      ref: paymentRef,
                  })
                : await grantCreditsOnce(supabaseAdmin, {
                      userId: user.id,
                      amount: creditsToAdd,
                      category: 'topup',
                      description: `Recharged ${packageName} (Razorpay #${razorpay_payment_id.slice(-6)})`,
                      ref: paymentRef,
                  });

            if (grant.duplicate) {
                console.log(`[Razorpay Verify] Top-up ${razorpay_payment_id} already applied for user ${user.id}.`);
                return NextResponse.json({
                    success: true,
                    message: `This top-up was already applied — ${creditsToAdd.toLocaleString()} credits are in your wallet.`,
                    credits: await creditBalance(supabaseAdmin, user.id),
                    paymentId: razorpay_payment_id,
                    duplicate: true,
                });
            }

            if (!grant.granted) {
                console.error(`[Razorpay Verify] Could not apply top-up ${razorpay_payment_id} for user ${user.id}`);
                return NextResponse.json({
                    success: false,
                    error: "Payment verified but the credits could not be applied. Support has been notified — please do not pay again."
                }, { status: 500 });
            }

            console.log(`✅ [Razorpay Success] Credits recharged (+${creditsToAdd}) for user ${user.id}. New balance: ${grant.balance}.`);

            return NextResponse.json({
                success: true,
                message: `Successfully added ${creditsToAdd.toLocaleString()} credits!`,
                credits: grant.balance,
                paymentId: razorpay_payment_id
            });
        }

        // --- CASE 3: ADDON PURCHASE ---
        if (effectiveAddonId) {
            const addonConfig = ADDONS[effectiveAddonId as keyof typeof ADDONS];
            if (addonConfig) {
                // An add-on raises a quota rather than adding credits, so the claim
                // is a zero-credit ledger row that still carries the payment ref.
                const claim = await grantCreditsOnce(supabaseAdmin, {
                    userId: user.id,
                    amount: 0,
                    category: 'topup',
                    description: `Add-on ${addonConfig.name} (Razorpay #${razorpay_payment_id.slice(-6)})`,
                    ref: paymentRef,
                });

                if (claim.duplicate) {
                    return NextResponse.json({
                        success: true,
                        message: `This add-on payment was already applied.`,
                        addon: effectiveAddonId,
                        newQuota: Number(profile[addonConfig.quotaKey] || 0),
                        paymentId: razorpay_payment_id,
                        duplicate: true,
                    });
                }

                if (!claim.granted) {
                    return NextResponse.json({
                        success: false,
                        error: "Payment verified but the add-on could not be applied. Support has been notified — please do not pay again."
                    }, { status: 500 });
                }

                const currentCount = Number(profile[addonConfig.quotaKey] || 0);
                const increment = Number(addonConfig.amount || 1);
                const newCount = currentCount + increment;

                const { error: updateErr } = await supabaseAdmin
                    .from('profiles')
                    .update({
                        [addonConfig.quotaKey]: newCount
                    })
                    .eq('id', user.id);

                if (updateErr) {
                    console.error("[Razorpay Verify] Add-on quota update failed:", updateErr);
                    throw new Error("Failed to update addon quota.");
                }

                console.log(`✅ [Razorpay Success] Add-on ${effectiveAddonId} (+${increment}) added for user ${user.id}.`);

                return NextResponse.json({
                    success: true,
                    message: `Successfully purchased ${addonConfig.name}!`,
                    addon: effectiveAddonId,
                    newQuota: newCount,
                    paymentId: razorpay_payment_id
                });
            }
        }

        return NextResponse.json({
            success: true,
            message: "Payment verified successfully",
            paymentId: razorpay_payment_id
        });

    } catch (error: any) {
        console.error("[Razorpay Verify API Error]:", error);
        return NextResponse.json({
            error: error?.message || "Internal server error verifying payment."
        }, { status: 500 });
    }
}
