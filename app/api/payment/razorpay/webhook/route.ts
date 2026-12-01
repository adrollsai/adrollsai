/* eslint-disable @typescript-eslint/no-explicit-any --
 * A webhook payload is arbitrary JSON from a third party: it must be parsed, inspected and rejected
 * rather than trusted into a type that describes what we hope arrives.
 */
import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { verifyRazorpayWebhookSignature } from '@/utils/razorpay';
import { handleRazorpayEvent } from '@/lib/automation/razorpay-webhook';

/**
 * Razorpay's server-to-server events.
 *
 * WHAT THIS ROUTE IS NOW
 * Check the signature, hand the payload to `lib/automation/razorpay-webhook.ts`, and turn the
 * outcome into a status code. The activation logic is deliberately not here:
 *
 *   - a Next route file may only export HTTP verbs and route config, so anything a test needs to
 *     call has to live outside it;
 *   - and this route used to be a second, independent implementation of activation that disagreed
 *     with the browser's verify call about how long a plan lasts and how credits are added. It is
 *     what expired a ₹1,179 trial at the instant of purchase on 2026-12-01 and left a paying
 *     customer staring at the paywall. See `lib/automation/subscription-activation.ts`.
 *
 * The one thing this file still owns is the RETRY CONTRACT: a failure must not be acknowledged with
 * a 200, because Razorpay retries non-2xx responses and every path is idempotent, so a retry is the
 * right answer to "we could not finish this".
 */

/**
 * Built on first use rather than at import time: a malformed environment should fail the one
 * request that needs the database, not the build.
 */
let cachedAdmin: any = null;
function adminClient(): any {
    if (!cachedAdmin) {
        cachedAdmin = createAdminClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!
        );
    }
    return cachedAdmin;
}

export async function POST(req: Request) {
    try {
        const bodyText = await req.text();
        const signature = req.headers.get('x-razorpay-signature');

        if (!signature || !bodyText) {
            return NextResponse.json({ error: 'Missing webhook signature or payload' }, { status: 400 });
        }

        if (!verifyRazorpayWebhookSignature(bodyText, signature)) {
            console.error('[Razorpay Webhook Error] Invalid signature');
            return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 });
        }

        let eventData: any;
        try {
            eventData = JSON.parse(bodyText);
        } catch {
            return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
        }

        console.log(`[Razorpay Webhook] Received event: ${eventData?.event}`);
        const outcome = await handleRazorpayEvent(eventData, adminClient());

        if (!outcome.ok) {
            return NextResponse.json(
                { status: 'error', received: true, message: outcome.message },
                { status: outcome.status || 500 }
            );
        }

        return NextResponse.json({
            status: 'ok',
            received: true,
            handled: outcome.handled,
            message: outcome.message,
            duplicate: outcome.duplicate ?? false,
        });
    } catch (error: any) {
        console.error('[Razorpay Webhook Error]:', error);
        return NextResponse.json({ error: error.message || 'Webhook processing error' }, { status: 500 });
    }
}
