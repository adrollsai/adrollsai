/* eslint-disable @typescript-eslint/no-explicit-any --
 * A gateway webhook payload is arbitrary JSON, and `profiles` rows come back untyped for the same
 * reason lib/automation/billing.ts is: database.types.ts is stale for this table.
 */
import { NextResponse } from 'next/server';
import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import { PLANS, ADDONS } from '@/utils/subscription';
import { RAZORPAY_PLANS } from '@/utils/razorpay';
import { planEndDate } from '@/lib/automation/plan-duration';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export async function POST(req: Request) {
    console.log("--- PHONEPE WEBHOOK TRIGGERED ---");
    try {
        // --- 1. BASIC AUTH VERIFICATION (V2 Standard) ---
        const authHeader = req.headers.get('authorization');
        const expectedUser = process.env.PHONEPE_WEBHOOK_USERNAME;
        const expectedPass = process.env.PHONEPE_WEBHOOK_PASSWORD;

        if (authHeader && authHeader.startsWith('Basic ') && expectedUser) {
            const auth = Buffer.from(authHeader.split(' ')[1], 'base64').toString('ascii');
            const [user, pwd] = auth.split(':');
            if (user !== expectedUser || pwd !== expectedPass) {
                console.error("Webhook Error: Unauthorized Basic Auth");
                return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
            }
        }

        const bodyText = await req.text();
        if (!bodyText) return NextResponse.json({ error: "Empty payload" }, { status: 400 });

        let decodedResponse;
        try {
            const body = JSON.parse(bodyText);
            
            // Handle both legacy base64 'response' and direct V2 JSON
            if (body.response) {
                const decodedPayload = Buffer.from(body.response, 'base64').toString('utf-8');
                decodedResponse = JSON.parse(decodedPayload);
            } else {
                decodedResponse = body;
            }
        } catch (e) {
            return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
        }
        
        console.log("Webhook Decoded:", JSON.stringify(decodedResponse, null, 2));

        const url = new URL(req.url);
        const planId = url.searchParams.get('planId');
        const addonId = url.searchParams.get('addonId');
        const queryUserId = url.searchParams.get('userId');

        const event = decodedResponse.event;
        const payload = decodedResponse.payload || decodedResponse.data || {};
        
        const state = payload.state || decodedResponse.code;
        const isSuccess = event === 'checkout.order.completed' || state === 'COMPLETED' || state === 'SUCCESS' || state === 'PAYMENT_SUCCESS' || state === 'SUBSCRIPTION_SUCCESS';

        // --- HANDLE PAYMENT SUCCESS ---
        if (isSuccess) {
            const merchantUserId = payload.merchantUserId || decodedResponse.data?.merchantUserId || queryUserId;
            const subscriptionId = payload.merchantSubscriptionId || decodedResponse.data?.merchantSubscriptionId || '';
            const userId = merchantUserId; 

            if (userId) {
                const validUntil = new Date();
                validUntil.setMonth(validUntil.getMonth() + 1);

                if (planId) {
                    const planKey = planId.toLowerCase().trim();

                    // ONE source of truth for price and credits: utils/razorpay.ts.
                    //
                    // This block used to carry its own table — 10,000 credits for "monthly", 25,000 for
                    // "quarterly", 100,000 for "yearly" — against plan ids that do not exist
                    // ('1-month', '6-months', '12-months' are the real ones). A payment landing here
                    // therefore granted a number no pricing page had ever shown, and nothing compared
                    // the two. Aliases keep any older links working without inventing figures.
                    const PLAN_ALIAS: Record<string, string> = {
                        monthly: '1-month',
                        growth: '1-month',
                        pro: '1-month',
                        quarterly: '6-months',
                        yearly: '12-months',
                        enterprise: '12-months',
                    };
                    const planConfig =
                        RAZORPAY_PLANS[planKey] ?? RAZORPAY_PLANS[PLAN_ALIAS[planKey] ?? ''] ?? null;

                    // No match means no credits: granting an invented number is worse than granting none.
                    const creditsToAdd = planConfig?.creditsIncluded ?? 0;
                    const monthsValid = planConfig?.durationMonths ?? 1;
                    const planLabel = planConfig?.title ?? planId;
                    if (!planConfig) {
                        console.warn(
                            `[PhonePe callback] unknown planId "${planId}" — no credits granted. ` +
                                'Add it to RAZORPAY_PLANS rather than mapping it here.',
                        );
                    }

                    // Same arithmetic as every other payment path. `planEndDate` never returns a date
                    // at or before `now`, which is the bug that expired a paid trial at the instant of
                    // purchase when the trial's duration was expressed as `durationMonths: 0.23` —
                    // `setMonth(getMonth() + 0.23)` is a no-op. See lib/automation/plan-duration.ts.
                    const { end: planValidUntil } = planEndDate({
                        durationDays: planConfig?.durationDays ?? null,
                        durationMonths: planConfig?.durationMonths ?? monthsValid,
                    });

                    // Fetch current user profile to get credits
                    const { data: profile } = await supabaseAdmin
                        .from('profiles')
                        .select('credits, client_features')
                        .eq('id', userId)
                        .single();

                    const currentCredits = profile?.credits || 0;
                    const newCredits = currentCredits + creditsToAdd;
                    const profileFeatures = profile?.client_features;

                    // NO `subscription_id` here: that column does not exist on `profiles`, and naming
                    // one unknown column makes PostgREST reject the WHOLE update — which is how a
                    // verified payment came to write no plan at all. See
                    // lib/automation/subscription-activation.ts. The gateway id goes in
                    // client_features, and the write is checked.
                    const { error: planWriteErr } = await supabaseAdmin.from('profiles').update({
                        subscription_plan: planKey,
                        subscription_status: 'active',
                        subscription_valid_until: planValidUntil.toISOString(),
                        client_features: {
                            ...(typeof profileFeatures === 'object' && !Array.isArray(profileFeatures) ? profileFeatures : {}),
                            phonepe_subscription_id: subscriptionId || null,
                        },
                        credits: newCredits
                    }).eq('id', userId);

                    if (planWriteErr) {
                        console.error('[PhonePe callback] plan write failed:', planWriteErr.message);
                        return NextResponse.json({ error: 'Plan could not be activated' }, { status: 500 });
                    }

                    // Log subscription transaction
                    if (creditsToAdd > 0) {
                        await supabaseAdmin.from('credit_transactions').insert({
                            user_id: userId,
                            amount: creditsToAdd,
                            category: 'subscription',
                            description: `Activated ${planLabel} (Included Credits)`
                        });
                    }

                    console.log(`✅ Webhook: Plan updated to ${planKey} with +${creditsToAdd} credits for user ${userId}`);
                } else if (addonId) {
                    const addon = ADDONS[addonId as keyof typeof ADDONS];
                    if (addon) {
                        const { data: userProfile } = await supabaseAdmin
                            .from('profiles')
                            .select('*')
                            .eq('id', userId)
                            .single();

                        if (userProfile) {
                            const currentAddonCount = userProfile[addon.quotaKey] || 0;
                            const increment = addon.amount || 1;

                            // `utils/subscription.ts` names quota columns (`addon_images`,
                            // `addon_videos`, ...) that do not exist on `profiles`. This used to
                            // fail silently and report success, so an add-on purchase changed
                            // nothing at all. It is now a loud failure a human can act on.
                            const { error: addonErr } = await supabaseAdmin.from('profiles').update({
                                [addon.quotaKey]: currentAddonCount + increment
                            }).eq('id', userId);
                            if (addonErr) {
                                console.error(
                                    `[PhonePe callback] add-on ${addonId} could not be applied — ` +
                                        `profiles.${addon.quotaKey} does not exist: ${addonErr.message}`,
                                );
                                return NextResponse.json(
                                    { error: `Add-on could not be applied: profiles.${addon.quotaKey} is missing` },
                                    { status: 500 },
                                );
                            }
                            console.log(`✅ Webhook: Add-on ${addonId} purchased (+${increment}) for user ${userId}`);
                        }
                    }
                } else {
                    // Fallback default status update. Same rule: no `subscription_id`, and the write
                    // is checked — an unchecked failure here is a payment that silently activates
                    // nothing while the gateway is told everything went fine.
                    const { error: fallbackErr } = await supabaseAdmin.from('profiles').update({
                        subscription_status: 'active',
                        subscription_valid_until: validUntil.toISOString()
                    }).eq('id', userId);
                    if (fallbackErr) {
                        console.error('[PhonePe callback] default activation failed:', fallbackErr.message);
                        return NextResponse.json({ error: 'Plan could not be activated' }, { status: 500 });
                    }
                    console.log(`✅ Webhook: Default subscription/payment activated for user ${userId}`);
                }
            }
        }

        return NextResponse.json({ success: true });

    } catch (error: any) {
        console.error("Webhook Error:", error);
        return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
    }
}