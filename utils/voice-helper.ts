import { outboundRecipient } from '@/lib/automation/test-mode';
import { refreshGoogleAccessToken, getCalendarTimezone } from '@/utils/google-calendar'
import { sendCAPIEvent } from '@/utils/external-apis'
import { sendBookingConfirmationEmail } from '@/utils/email-helper'
import { hasEnoughCredits } from '@/utils/credits'
import { triggerVobizOutboundCall } from '@/utils/vobiz-helper'
import { isIndianPhoneNumber } from '@/utils/phone-validation'
import { resolveAppUrl, resolveVoiceBridgeHttpUrl } from '@/utils/app-url'
import { loadVoiceChannels, channelCapacity, describeCapacity } from '@/lib/automation/voice-channels'
import { resolveVoiceEngine } from '@/lib/voice/sarvam/config'
import { triggerSarvamOutboundCall } from '@/lib/voice/sarvam/dial'
export { isIndianPhoneNumber }

/**
 * Warms up the Cloud Run Voice Bridge container & pre-warms Gemini session context before Twilio dials.
 */
export async function warmupVoiceBridge(leadId?: string, profileId?: string, campaignId?: string, voiceName?: string): Promise<void> {
    const httpBase = resolveVoiceBridgeHttpUrl()
    if (httpBase) {
        const healthUrl = httpBase + '/health';
        console.log(`[VOICE HELPER] Warming up Voice Bridge container at: ${healthUrl}`);
        try {
            const controller = new AbortController();
            const id = setTimeout(() => controller.abort(), 8000);
            const warmupRes = await fetch(healthUrl, { signal: controller.signal });
            clearTimeout(id);
            if (warmupRes.ok) {
                console.log(`[VOICE HELPER] Voice Bridge container warmed up successfully.`);
            }

            // Trigger session pre-warming if leadId & profileId are provided
            if (leadId && profileId) {
                const prewarmUrl = httpBase + '/prewarm';
                console.log(`[VOICE HELPER] Pre-warming Gemini session at ${prewarmUrl} for lead ${leadId}...`);
                fetch(prewarmUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ leadId, profileId, campaignId, voiceName })
                }).catch(pErr => console.warn('[VOICE HELPER] Prewarm request error:', pErr.message));
            }
        } catch (warmupErr: any) {
            console.warn(`[VOICE HELPER] Voice Bridge warmup failed or timed out:`, warmupErr.message);
        }
    }
}


import { computeValidCallingSlot, isWithinCallingWindow, describeCallingWindow, type CallingWindow } from '@/utils/calling-window'
export { computeValidCallingSlot, isWithinCallingWindow }


/**
 * Triggers an automated outbound AI call for a lead via Twilio and ElevenLabs.
 */
export async function triggerOutboundCall(
    supabaseAdmin: any,
    leadId: string,
    profileId: string,
    isAutoTrigger = false,
    campaignId?: string,
    options?: {
        forceBluesquareDid?: boolean;
        useBluesquareDid?: boolean;
        allowAfterHours?: boolean;
        /**
         * Which pipeline answers the call.
         *
         * The telephony leg is identical for every pipeline: the carrier opens a bidirectional media stream to
         * whatever the answer webhook returns. The DEFAULT answer route points at the Gemini Live bridge, and that
         * endpoint was measured accepting the socket and then sending no audio at all — a call that connects, bills,
         * and is silent. The Gemini TTS-Flash pipeline answers on a different bridge with a different endpoint and
         * is proven working from the demo page, so a caller that needs to be HEARD has to name it here.
         */
        answerPath?: string;
        answerParams?: Record<string, string | undefined | null>;
        /** The TTS-Flash bridge does its own prewarm route, so the Live bridge's warmup must be skipped. */
        skipBridgeWarmup?: boolean;
        /**
         * What this call is for, in the owner's words. Only the Sarvam engine uses it (as an agent
         * variable); the Gemini path reads its script from the campaign/scenario instead.
         */
        callObjective?: string;
        /** Overrides the opening line for this one call. Sarvam only. */
        greeting?: string;
        /** Starting language for this call, e.g. 'hinglish' | 'hindi' | 'english'. Sarvam only. */
        language?: string;
    }
): Promise<{ success: boolean; error?: string; callSid?: string; scheduled?: boolean; scheduledTime?: Date }> {
    try {
        // 1. Fetch credentials from user profile & lead details in parallel
        //
        // The column list is load-bearing: everything read later in this function must be
        // selected here, or it reads as `undefined` and the branch that depends on it
        // silently takes the wrong path. `role` and `voice_name` were read (line ~319 and
        // the dial payload) while never being selected, and `calling_credits` was missing
        // even though calls are billed against that pot and not against `credits`.
        //
        // NOTE: `voice_telephony_provider`, `voice_vobiz_number`, `voice_concurrency_limit`,
        // `voice_cps_limit` and `default_calling_language` are NOT columns on `profiles` in
        // this database — they live inside the `business_info` JSON. Adding them to this
        // select would make PostgREST reject the whole query.
        const [profResult, leadResult] = await Promise.all([
            supabaseAdmin
                .from('profiles')
                .select('elevenlabs_api_key, elevenlabs_agent_id, voice_twilio_sid, voice_twilio_token, voice_twilio_number, google_refresh_token, google_booking_enabled, subscription_status, subscription_valid_until, email, business_info, voice_provider, voice_name, role, calling_credits, credits')
                .eq('id', profileId)
                .single(),
            supabaseAdmin
                .from('leads')
                .select('id, user_id, name, phone, custom_fields')
                .eq('id', leadId)
                .single()
        ])

        let profile = profResult.data
        const lead = leadResult.data

        if (leadResult.error || !lead || !lead.phone) {
            return { success: false, error: 'Lead not found or has no phone number.' }
        }

        // Restrict AI calls to Indian phone numbers (+91)
        if (!isIndianPhoneNumber(lead.phone)) {
            console.warn(`[VOICE HELPER] Outbound AI call blocked for lead ${lead.id} (${lead.phone}): Non-Indian phone number. AI calls are restricted to Indian (+91) numbers.`)
            await supabaseAdmin
                .from('leads')
                .update({ voice_call_status: 'skipped_international' })
                .eq('id', lead.id)

            try {
                await supabaseAdmin.from('lead_history').insert({
                    lead_id: lead.id,
                    action_type: 'REMARK',
                    description: `🚫 Outbound AI call skipped: Phone number (${lead.phone}) is non-Indian. AI calling is restricted to Indian (+91) numbers.`
                })
            } catch (hErr) {
                console.error('[VOICE HELPER] Error recording non-Indian history entry:', hErr)
            }

            return {
                success: false,
                error: `NON_INDIAN_NUMBER: AI voice calling is restricted to Indian (+91) numbers. Lead phone ${lead.phone} is non-Indian.`
            }
        }

        const effectiveProfileId = lead.user_id || profileId
        if (effectiveProfileId !== profileId) {
            const { data: ownerProfile } = await supabaseAdmin
                .from('profiles')
                .select('elevenlabs_api_key, elevenlabs_agent_id, voice_twilio_sid, voice_twilio_token, voice_twilio_number, google_refresh_token, google_booking_enabled, subscription_status, subscription_valid_until, email, business_info, voice_provider')
                .eq('id', effectiveProfileId)
                .maybeSingle()
            if (ownerProfile) {
                profile = ownerProfile
            }
        }

        if (!profile) {
            return { success: false, error: 'Failed to fetch user voice configuration.' }
        }

        // Subscription Validation Check
        const subscriptionStatus = profile.subscription_status?.toLowerCase() || ''
        const subscriptionValidUntil = profile.subscription_valid_until
        const userEmail = profile.email?.toLowerCase() || ''
        const whitelistedEmails = [
            'rchopra489@gmail.com',
            'infobluesquareinfra@gmail.com',
            'khushiramrealtor@gmail.com',
            'rajivkumaraggarwal81@gmail.com',
            'gnrhomes97@gmail.com',
            'alpinenesthomes01@gmail.com',
            'umangassociates5@gmail.com'
        ]
        const isWhitelisted = whitelistedEmails.includes(userEmail)

        const isSubscriptionExpired = subscriptionValidUntil && new Date(subscriptionValidUntil) < new Date()
        // `growth` is a paid plan everywhere else in the product — utils/credits.ts accepts it and
        // the voice settings page offers it — so omitting it here meant a paying tenant whose
        // dashboard said "connected" had every single call refused with SUBSCRIPTION_EXPIRED.
        const PAID_PLANS = ['active', 'trialing', 'pro', 'enterprise', 'growth']
        const isPaid = PAID_PLANS.includes(subscriptionStatus) && !isSubscriptionExpired

        if (!isPaid && !isWhitelisted && !options?.forceBluesquareDid && !options?.useBluesquareDid) {
            return { success: false, error: 'SUBSCRIPTION_EXPIRED' }
        }

        // Concurrency Check: how many lines we actually pay for, not a number written into the code. The channel
        // registry sums the configured Vobiz channels, so buying a fourth line raises the cap by one and nothing
        // here has to change. The old `|| 3` was the whole of "3 channels", which is why a fourth would have been
        // ignored.
        /**
         * WHICH ENGINE WILL ANSWER — resolved before the capacity check, not after.
         *
         * The cap below is Vobiz channel capacity, which is the wrong ceiling for a Sarvam account:
         * Sarvam dials its own lines and enforces its own plan concurrency, so gating it on how many
         * Vobiz channels we happen to own would throttle it to a number that has nothing to do with
         * the engine doing the work. The Bluesquare demo DID is pinned to Gemini for the same reason
         * the later branch pins it: that line exists to demo the Gemini pipeline.
         */
        const voiceEngine = (options?.forceBluesquareDid || options?.useBluesquareDid)
            ? 'gemini_live'
            : resolveVoiceEngine({ businessInfo: profile?.business_info })

        const channels = loadVoiceChannels({
            profileNumber: profile?.voice_vobiz_number,
            businessInfo: profile?.business_info,
            concurrencyLimit: profile.voice_concurrency_limit,
        })
        const maxConcurrent = voiceEngine === 'sarvam'
            ? Math.max(
                1,
                Math.min(
                    Number(process.env.SARVAM_MAX_CONCURRENCY) || 3,
                    Number(profile.voice_concurrency_limit) || Number.MAX_SAFE_INTEGER,
                ),
            )
            : Math.max(
                1,
                Math.min(
                    channelCapacity(channels.channels),
                    // A tenant that has explicitly lowered its own limit keeps that ceiling.
                    Number(profile.voice_concurrency_limit) || Number.MAX_SAFE_INTEGER,
                ),
            )
        const { data: activeLeads } = await supabaseAdmin
            .from('leads')
            .select('id, voice_call_scheduled_at, created_at')
            .eq('user_id', profileId)
            .eq('voice_call_status', 'calling');

        const nowTs = Date.now();
        const activeCalls: any[] = [];

        for (const c of (activeLeads || [])) {
            const rawTs = c.voice_call_scheduled_at || c.created_at;
            const updatedAtTime = rawTs ? new Date(rawTs).getTime() : 0;
            const elapsed = nowTs - updatedAtTime;
            // A row with no usable timestamp can never look "old", so it would
            // hold a concurrency slot forever. Treat a missing timestamp as stale.
            if (!updatedAtTime || Number.isNaN(updatedAtTime) || elapsed >= 7 * 60 * 1000) {
                console.warn(`[VOICE HELPER] Auto-recovering stale call stuck in calling status for lead ${c.id}`);
                await supabaseAdmin
                    .from('leads')
                    .update({ voice_call_status: 'no_answer' })
                    .eq('id', c.id);
            } else {
                activeCalls.push(c);
            }
        }

        if (activeCalls.length >= maxConcurrent && !activeCalls.some(c => c.id === leadId)) {
            console.warn(`[VOICE HELPER] Max concurrency limit (${maxConcurrent}) reached for user ${profileId}. Queuing call for lead ${leadId}.`);
            // Automatically queue this lead so dispatchNextCall dials them as soon as the line frees up
            await supabaseAdmin
                .from('leads')
                .update({ 
                    voice_call_status: 'queued',
                    voice_call_scheduled_at: new Date().toISOString()
                })
                .eq('id', leadId);

            return { 
                success: true, 
                scheduled: true, 
                scheduledTime: new Date() 
            };
        }

        // Check if within window (the account's hours, default 9 AM to 7 PM local time)
        let allowAfterHours = !!(options?.allowAfterHours || options?.forceBluesquareDid || options?.useBluesquareDid)
        // A lead may additionally opt ITSELF in, but it must never switch an explicit instruction
        // back off. This used to assign unconditionally, so every lead carrying custom_fields
        // silently cancelled options.allowAfterHours / useBluesquareDid — the override looked
        // supported and did nothing.
        if (!allowAfterHours && lead && lead.custom_fields) {
            try {
                const customFields = typeof lead.custom_fields === 'string'
                    ? JSON.parse(lead.custom_fields)
                    : lead.custom_fields
                allowAfterHours = !!customFields?.allow_after_hours
            } catch (e) {
                console.warn('[VOICE HELPER] Failed to parse custom_fields for allow_after_hours:', e)
            }
        }

        // Resolve timezone
        let timeZone = 'Asia/Kolkata' // Default fallback timezone
        if (profile && profile.google_refresh_token && profile.google_booking_enabled) {
            try {
                const refreshToken = profile.google_refresh_token
                const accessToken = await refreshGoogleAccessToken(refreshToken)
                timeZone = await getCalendarTimezone(accessToken)
            } catch (tzErr: any) {
                console.warn('[VOICE HELPER] Failed to fetch calendar timezone, defaulting to Asia/Kolkata:', tzErr.message)
            }
        }

        // This is the FIRST gate a call meets, so it has to honour the tenant's own hours too —
        // otherwise a 09:00-20:00 account is still turned away at 19:30 by a rule written here.
        let callingWindow: CallingWindow = {}
        try {
            const biHours = typeof (profile as any)?.business_info === 'string'
                ? JSON.parse((profile as any).business_info)
                : ((profile as any)?.business_info || {})
            const configuredHours = biHours?.calling_hours
            if (configuredHours && (configuredHours.start != null || configuredHours.end != null)) {
                callingWindow = { startHour: Number(configuredHours.start), endHour: Number(configuredHours.end) }
            }
        } catch {
            /* a malformed business_info must not block calls: fall back to the default window */
        }

        const { isWithinWindow, scheduledTime } = computeValidCallingSlot(new Date(), timeZone, allowAfterHours, callingWindow)

        if (!isWithinWindow) {
            const windowLabel = describeCallingWindow(callingWindow)
            // Update lead in DB
            await supabaseAdmin
                .from('leads')
                .update({ 
                    voice_call_scheduled_at: scheduledTime.toISOString(),
                    voice_call_status: 'scheduled_callback'
                })
                .eq('id', leadId)

            // Log to history
            try {
                await supabaseAdmin.from('lead_history').insert({
                    lead_id: leadId,
                    action_type: 'REMARK',
                    description: `🕒 Call prevented outside this account's calling hours (${windowLabel}). Rescheduled for ${scheduledTime.toLocaleString('en-IN', { timeZone })} (${timeZone}).`
                })
            } catch (histErr) {
                console.error('[VOICE HELPER] Failed to insert lead history for scheduling outside hours:', histErr)
            }

            console.log(`[VOICE HELPER] Lead ${leadId} call scheduled for ${scheduledTime.toISOString()} due to outside calling hours (${windowLabel}).`)
            return { success: false, scheduled: true, scheduledTime, error: `Calling hours restricted (${windowLabel}). Call rescheduled.` }
        }
        
        // Credit gate — against the pot the call is actually billed to.
        //
        // This read `hasEnoughCredits(..., 40)`, which measures `profiles.credits` (the AI /
        // creative pot), while `deductCredits(..., 'calling', ...)` at the end of the call
        // debits `profiles.calling_credits`. The two pots are deliberately separate, so the
        // gate was measuring the wrong one in both directions: a tenant with plenty of
        // calling credit but an empty AI pot had every call refused, and a tenant with AI
        // credit but no calling credit dialled happily and was never charged.
        //
        // The floor is one full 5-minute call (the Twilio TimeLimit below), priced by the
        // same function the billing path uses, rather than a magic 40.
        let callingBalance: number | null = null
        try {
            const { availableCallingCredits } = await import('@/utils/credits')
            callingBalance = await availableCallingCredits(supabaseAdmin, profileId)
        } catch (potErr: any) {
            console.warn('[VOICE HELPER] calling-credit read failed, falling back to AI pot:', potErr?.message)
        }
        if (callingBalance === null) {
            // Unreadable: keep the old conservative behaviour rather than allowing a free dial.
            callingBalance = (await hasEnoughCredits(supabaseAdmin, profileId, 40)) ? Number.POSITIVE_INFINITY : 0
        }
        const { callChargeCredits } = await import('@/lib/automation/call-billing')
        const minimumCallingCredits = callChargeCredits(300)
        const hasCredits = (options?.forceBluesquareDid || options?.useBluesquareDid)
            ? true
            : callingBalance >= minimumCallingCredits
        if (!hasCredits) {
            console.warn(`[VOICE HELPER] Outbound call aborted for lead ${leadId}: calling-credit balance ${callingBalance} is below the ${minimumCallingCredits}-credit minimum for user ${profileId}`)
            await supabaseAdmin
                .from('leads')
                .update({ voice_call_status: 'failed' })
                .eq('id', leadId)
            
            try {
                await supabaseAdmin.from('lead_history').insert({
                    lead_id: leadId,
                    action_type: 'REMARK',
                    description: `❌ Outbound call aborted: insufficient calling credits (needs ${minimumCallingCredits}, has ${callingBalance}). Please top up your calling credits to make voice calls.`
                })
            } catch (hErr) {
                console.error('[VOICE HELPER] Failed to write out-of-credits history entry:', hErr)
            }
            return { success: false, error: 'Insufficient calling credits' }
        }

        // Primary Telephony Routing: Vobiz for Indian calls & numbers (if a valid Vobiz number is owned)
        let cleanPhone = (outboundRecipient(lead.phone) || '').replace(/\D/g, '')
        const bi = typeof profile?.business_info === 'string' ? JSON.parse(profile.business_info) : (profile?.business_info || {})
        const isNobogentMaster = profile?.email === 'rchopra489@gmail.com' || profile?.role === 'super_admin'
        
        // Telephony Routing:
        // The carrier is Vobiz for every tenant unless one is explicitly configured otherwise.
        const telephonyProvider = bi?.voice_telephony_provider || profile?.voice_provider || (isNobogentMaster ? 'twilio' : 'vobiz')
        const isBluesquareVoip = !!(options?.forceBluesquareDid || options?.useBluesquareDid)
        const BLUESQUARE_DID = '+917965480905'
        const BLUESQUARE_VOBIZ_AUTH_ID = 'SA_RUY0ZNCH'
        const BLUESQUARE_VOBIZ_AUTH_TOKEN = 'kbcjLH5cXccdZkbbgkcucE2L2Jeul0vvXrhRuVQo0YxFQAfbFnQ5bzfReUSqs3oi'

        /**
         * CALLER ID = THE SHARED POOL, NOT A PER-TENANT NUMBER.
         *
         * The product rule is that every number on the Vobiz account is one pooled resource,
         * rotated across all businesses. So this function deliberately does NOT pin a caller ID
         * from the tenant's profile: `triggerVobizOutboundCall` picks from the live inventory
         * under master credentials, which is the only place the full pool is visible.
         *
         * Pinning was actively harmful in two ways. It let a tenant's `voice_twilio_number` — a
         * stored +91 that may well be another business's line — outrank the pool, and it forced
         * accounts with no claimed number onto `NO_PHONE_NUMBER_ASSIGNED` even though the pool
         * held six active DIDs they were entitled to use.
         *
         * The only caller ID still passed down is the explicit Bluesquare demo line, which is a
         * deliberate, self-contained demo path.
         */
        const vobizNumber = isBluesquareVoip ? BLUESQUARE_DID : undefined

        // Vobiz is chosen on the provider setting alone. Requiring a per-tenant number here dropped
        // tenants with no dedicated DID onto Twilio — where most of them have no credentials at all,
        // so the call simply never happened. The shared pool supplies the caller ID instead.
        const isVobizConfigured = telephonyProvider === 'vobiz' || profile?.voice_provider === 'vobiz' || bi?.voice_telephony_provider === 'vobiz'
        const useVobiz = isBluesquareVoip || isVobizConfigured

        /**
         * VOICE ENGINE — WHICH BRAIN ANSWERS THE CALL.
         *
         * Separate from the carrier on purpose. `voice_telephony_provider` answers "whose number
         * dials", this answers "whose voice thinks". Sarvam is a whole engine: their telephony dials
         * and their ASR/LLM/TTS handle the conversation, so when it is selected there is no Vobiz
         * call to place and no Twilio fallback to reach — the request goes to Sarvam and the outcome
         * comes back on our webhook.
         *
         * `voiceEngine` was resolved above, before the concurrency gate, because the gate differs per
         * engine. It already pins the Bluesquare demo DID to Gemini.
         */
        if (voiceEngine === 'sarvam') {
            const sarvamRes = await triggerSarvamOutboundCall(supabaseAdmin, {
                leadId: lead.id,
                profileId: effectiveProfileId,
                campaignId,
                objective: options?.callObjective || null,
                greeting: options?.greeting || null,
                // Only an EXPLICIT per-call choice is pinned here. The account default must not
                // outrank the lead's own language: the Sarvam engine picks its voice from the
                // STARTING language and keeps it for the whole call, so passing the account default
                // as if it were a decision is how a Punjabi lead ends up spoken to in a Hindi voice.
                language: options?.language || null,
            })
            if (!sarvamRes.success) {
                console.warn(`[VOICE HELPER] Sarvam call attempt failed (${sarvamRes.error}).`)
            }
            return {
                success: sarvamRes.success,
                callSid: sarvamRes.callSid,
                error: sarvamRes.error,
                scheduled: sarvamRes.scheduled,
                scheduledTime: sarvamRes.scheduledTime
            }
        }

        if (useVobiz) {
            const vobizRes = await triggerVobizOutboundCall(supabaseAdmin, {
                leadId: lead.id,
                profileId: effectiveProfileId,
                toPhone: lead.phone,
                // Undefined for a normal tenant, so the shared pool decides the caller ID.
                fromPhone: vobizNumber,
                campaignId,
                voiceName: profile?.voice_name || 'Fenrir',
                allowAfterHours: isBluesquareVoip ? true : allowAfterHours,
                skipCreditCheck: isBluesquareVoip ? true : false,
                customAuthId: isBluesquareVoip ? BLUESQUARE_VOBIZ_AUTH_ID : undefined,
                customAuthToken: isBluesquareVoip ? BLUESQUARE_VOBIZ_AUTH_TOKEN : undefined,
                // Forward the pipeline choice, or every call is answered by the default Live route no matter what
                // the caller asked for — which is exactly how the agent's calls came to be silent while the demo
                // worked: the option existed on the dispatcher and stopped at this line.
                ...(options?.answerPath ? { answerPath: options.answerPath } : {}),
                ...(options?.answerParams ? { answerParams: options.answerParams } : {}),
                ...(options?.skipBridgeWarmup ? { skipBridgeWarmup: true } : {}),
            })
            if (vobizRes.success || vobizRes.scheduled) {
                if (isBluesquareVoip) {
                    supabaseAdmin.from('lead_history').insert({
                        lead_id: lead.id,
                        action_type: 'REMARK',
                        description: `🎙️ VoIP call initiated with Bluesquare Infra DID (${BLUESQUARE_DID}) by Super Admin.`
                    }).then(() => {}).catch(() => {})
                }
                return {
                    success: vobizRes.success,
                    callSid: vobizRes.callUuid,
                    error: vobizRes.error,
                    scheduled: vobizRes.scheduled,
                    scheduledTime: vobizRes.scheduledTime
                }
            }
            console.warn(`[VOICE HELPER] Vobiz call attempt failed (${vobizRes.error}).`)
            return { success: false, error: vobizRes.error || 'Vobiz call failed.' }
        }

        // Secondary / Explicit Twilio Routing: ONLY if user explicitly configured their own Twilio credentials OR isNobogentMaster
        const twilioSid = profile.voice_twilio_sid || (isNobogentMaster ? process.env.MASTER_TWILIO_SID : null)
        const twilioToken = profile.voice_twilio_token || (isNobogentMaster ? process.env.MASTER_TWILIO_TOKEN : null)
        let voiceNumber = profile.voice_twilio_number || (isNobogentMaster ? (process.env.MASTER_TWILIO_NUMBER || '+16592137728') : null)

        // Ensure master account doesn't use an unverified Indian number or dummy number on Twilio
        if (isNobogentMaster && (!voiceNumber || voiceNumber.startsWith('+91') || voiceNumber === '+911171366938')) {
            voiceNumber = process.env.MASTER_TWILIO_NUMBER || '+16592137728'
        }

        if (!twilioSid || !twilioToken || !voiceNumber) {
            console.warn(`[VOICE HELPER] Call aborted for lead ${lead.id}: User ${profile.email} has not connected a Vobiz number or Twilio credentials.`)
            return { success: false, error: 'Voice calling is inactive. No Vobiz number or telephony provider is connected to this account.' }
        }

        // 3. Format phone number to E.164
        if (!cleanPhone.startsWith('+')) {
            if (cleanPhone.length === 10) {
                cleanPhone = '+91' + cleanPhone // Default to India country code if 10 digits
            } else {
                cleanPhone = '+' + cleanPhone
            }
        }

        // Warm up the Cloud Run voice bridge container & pre-warm session before placing the call
        await warmupVoiceBridge(lead.id, profileId, campaignId);


        console.log(`[VOICE HELPER] Dialing lead ${lead.name} (${cleanPhone}) from caller ID ${voiceNumber}...`)

        // 4. Update status to calling & clear stale call data
        await supabaseAdmin
            .from('leads')
            .update({ 
                voice_call_status: 'calling',
                voice_call_summary: null,
                voice_call_transcript: null,
                voice_recording_url: null
            })
            .eq('id', lead.id)

        // 5. Call Twilio REST API
        let appUrl = resolveAppUrl()
        const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Calls.json`
        const twilioAuth = Buffer.from(`${twilioSid}:${twilioToken}`).toString('base64')

        const params = new URLSearchParams()
        params.append('Url', `${appUrl}/api/voice/twiml?leadId=${lead.id}&profileId=${effectiveProfileId}${campaignId ? `&campaignId=${campaignId}` : ''}`)
        params.append('To', cleanPhone)
        params.append('From', voiceNumber.trim())
        params.append('StatusCallback', `${appUrl}/api/voice/status-callback?leadId=${lead.id}`)
        params.append('TimeLimit', '300') // Set hard limit of 5 minutes (300 seconds) for the call
        params.append('Record', 'true') // Ensure outbound call recording is enabled

        const twilioRes = await fetch(twilioUrl, {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${twilioAuth}`,
                'Content-Type': 'application/x-www-form-urlencoded'
            },
            body: params
        })

        const twilioData = await twilioRes.json()

        if (!twilioRes.ok) {
            console.error('[VOICE HELPER] Twilio REST API failed:', twilioData)
            await supabaseAdmin
                .from('leads')
                .update({ voice_call_status: 'failed' })
                .eq('id', lead.id)

            return { success: false, error: twilioData.message || 'Twilio calling failed.' }
        }

        console.log(`[VOICE HELPER] Call initiated successfully. Sid: ${twilioData.sid}`)
        return { success: true, callSid: twilioData.sid }
    } catch (e: any) {
        console.error('[VOICE HELPER] Error initiating call:', e)
        return { success: false, error: e.message || 'Internal error' }
    }
}

/**
 * Automates booking an appointment for a lead, integrating Google Calendar,
 * CRM updates, email confirmation, history logging, and Meta CAPI tracking.
 */
export async function bookAppointment(
    supabaseAdmin: any,
    leadId: string,
    slot: string,
    profileId: string,
    bypassHoursCheck = false,
    source: 'voice_ai' | 'web_calendar' | 'admin' = 'web_calendar'
): Promise<{ success: boolean; meetLink?: string; error?: string }> {
    try {
        console.log(`[VOICE HELPER] Booking appointment for lead ${leadId} at slot ${slot}...`)

        // 1. Fetch Lead Details
        const { data: lead, error: leadError } = await supabaseAdmin
            .from('leads')
            .select('*')
            .eq('id', leadId)
            .maybeSingle()

        if (leadError) throw leadError
        if (!lead) {
            return { success: false, error: 'Lead not found' }
        }

        // 2. Fetch Host Settings
        const { data: profile, error: profileError } = await supabaseAdmin
            .from('profiles')
            .select('google_refresh_token, google_booking_enabled, google_booking_duration, google_booking_hours, business_name, google_calendar_id, facebook_token, selected_page_token, pixel_id, whatsapp_access_token, whatsapp_waba_id, whatsapp_phone_number_id, whatsapp_personal_number, avatar_url, full_name')
            .eq('id', profileId)
            .maybeSingle()

        if (profileError) throw profileError

        let hangoutLink = ''
        let calendarEventId: string | null = null
        let calendarEventCreated = false
        let timeZone = 'Asia/Kolkata' // Default fallback timezone

        // Resolve calendar timezone if integrated
        if (profile && profile.google_refresh_token && profile.google_booking_enabled) {
            try {
                const refreshToken = profile.google_refresh_token
                const accessToken = await refreshGoogleAccessToken(refreshToken)
                timeZone = await getCalendarTimezone(accessToken)
            } catch (tzErr: any) {
                console.warn('[VOICE HELPER] Failed to fetch calendar timezone:', tzErr.message)
            }
        }

        // Convert slot to correct UTC ISO-8601 string based on timezone if it lacks offset
        let formattedSlot = slot
        if (slot && !/Z|[+-]\d{2}:?\d{2}$/.test(slot)) {
            try {
                const parts = slot.split(/[T:-]/)
                if (parts.length >= 5) {
                    const yr = parseInt(parts[0])
                    const mo = parseInt(parts[1]) - 1
                    const dy = parseInt(parts[2])
                    const hr = parseInt(parts[3])
                    const mi = parseInt(parts[4])
                    const se = parts[5] ? parseInt(parts[5]) : 0
                    
                    const utcTs = Date.UTC(yr, mo, dy, hr, mi, se)
                    
                    const getOffset = (tz: string, d: Date) => {
                        const tzStr = d.toLocaleString('en-US', { timeZone: tz })
                        const locD = new Date(tzStr)
                        const utcD = new Date(d.toLocaleString('en-US', { timeZone: 'UTC' }))
                        return (locD.getTime() - utcD.getTime()) / 60000
                    }
                    
                    const offsetMin = getOffset(timeZone, new Date(utcTs))
                    const actualUtc = new Date(utcTs - offsetMin * 60000)
                    formattedSlot = actualUtc.toISOString()
                    console.log(`[VOICE HELPER] Local slot ${slot} converted to UTC: ${formattedSlot} for timezone ${timeZone}`)
                }
            } catch (err: any) {
                console.error('[VOICE HELPER] Failed to convert local slot to UTC timezone:', err.message)
            }
        }

        // Check availability hours & slot validity
        const duration = profile?.google_booking_duration || 30
        const start = new Date(formattedSlot)
        const end = new Date(start.getTime() + (duration * 60000))
        
        let bookingHours = { start: '09:00', end: '17:00' }
        if (profile?.google_booking_hours && typeof profile.google_booking_hours === 'object') {
            const h = profile.google_booking_hours as any
            if (h.start) bookingHours.start = h.start
            if (h.end) bookingHours.end = h.end
        }

        const timeFormatter = new Intl.DateTimeFormat('en-US', {
            timeZone,
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        })
        
        const slotStartFormatted = timeFormatter.format(start)
        const slotEndFormatted = timeFormatter.format(end)

        if (!bypassHoursCheck && (slotStartFormatted < bookingHours.start || slotEndFormatted > bookingHours.end)) {
            console.warn(`[VOICE HELPER] Booking failed: proposed slot ${slotStartFormatted} - ${slotEndFormatted} is outside working hours: ${bookingHours.start} - ${bookingHours.end}`)
            return { success: false, error: 'out_of_hours' }
        }

        // Overlapping event checks (Google Calendar vs local DB fallback)
        let isSlotAvailable = true
        if (profile && profile.google_refresh_token && profile.google_booking_enabled) {
            try {
                const refreshToken = profile.google_refresh_token
                const accessToken = await refreshGoogleAccessToken(refreshToken)
                const calendarId = encodeURIComponent(profile.google_calendar_id || 'primary')
                const timeMin = start.toISOString()
                const timeMax = end.toISOString()

                const checkUrl = `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?timeMin=${timeMin}&timeMax=${timeMax}&singleEvents=true`
                const checkRes = await fetch(checkUrl, {
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                })
                const checkData = await checkRes.json()
                if (checkRes.ok && checkData.items) {
                    const activeEvents = checkData.items.filter((event: any) => event.status !== 'cancelled')
                    if (activeEvents.length > 0) {
                        isSlotAvailable = false
                        console.warn(`[VOICE HELPER] Google Calendar slot taken. Found overlapping events:`, activeEvents)
                    }
                }
            } catch (calErr: any) {
                console.warn('[VOICE HELPER] Google Calendar availability check failed:', calErr.message)
            }
        } else {
            // Check Supabase leads table for overlapping booked slot for this user
            try {
                const { data: overlappingLeads, error: dbErr } = await supabaseAdmin
                    .from('leads')
                    .select('id, name, phone, booked_time')
                    .eq('user_id', profileId)
                    .not('booked_time', 'is', null)
                    .neq('id', leadId)
                
                if (dbErr) throw dbErr

                if (overlappingLeads && overlappingLeads.length > 0) {
                    const currentLeadDigits = lead?.phone ? lead.phone.replace(/\D/g, '').slice(-10) : ''
                    for (const otherLead of overlappingLeads) {
                        const otherDigits = otherLead.phone ? otherLead.phone.replace(/\D/g, '').slice(-10) : ''
                        
                        // If it's the same lead/phone number rebooking, ignore conflict
                        if (currentLeadDigits && otherDigits && currentLeadDigits === otherDigits) {
                            continue
                        }

                        const otherStart = new Date(otherLead.booked_time)
                        const otherEnd = new Date(otherStart.getTime() + (duration * 60000))
                        if (
                            (start >= otherStart && start < otherEnd) ||
                            (end > otherStart && end <= otherEnd) ||
                            (start <= otherStart && end >= otherEnd)
                        ) {
                            if (!bypassHoursCheck) {
                                isSlotAvailable = false
                                console.warn(`[VOICE HELPER] DB fallback slot taken. Overlaps with lead: ${otherLead.name} (${otherLead.booked_time})`)
                                break
                            }
                        }
                    }
                }
            } catch (dbCheckErr: any) {
                console.error('[VOICE HELPER] DB availability check failed:', dbCheckErr.message)
            }
        }

        if (!isSlotAvailable && !bypassHoursCheck) {
            return { success: false, error: 'slot_taken' }
        }

        // 3. Create Calendar Event on Google Calendar (if integrated)
        if (profile && profile.google_refresh_token && profile.google_booking_enabled) {
            try {
                const refreshToken = profile.google_refresh_token
                const duration = profile.google_booking_duration || 30

                const accessToken = await refreshGoogleAccessToken(refreshToken)
                const calendarId = encodeURIComponent(profile.google_calendar_id || 'primary')

                const start = new Date(formattedSlot)
                const end = new Date(start.getTime() + (duration * 60000))

                let leadEmail = lead.email || ''
                if (!leadEmail && lead.custom_fields) {
                    const customKeys = Object.keys(lead.custom_fields)
                    const emailKey = customKeys.find(k => k.toLowerCase().includes('email'))
                    if (emailKey) {
                        leadEmail = lead.custom_fields[emailKey]
                    }
                }

                const eventBody: any = {
                    summary: `Meeting with ${lead.name}`,
                    description: `Google Calendar Booking via Voice Agent.\nName: ${lead.name}\nPhone: ${lead.phone || 'N/A'}\nGenerated via AdRolls CRM.`,
                    start: {
                        dateTime: start.toISOString(),
                        timeZone
                    },
                    end: {
                        dateTime: end.toISOString(),
                        timeZone
                    },
                    reminders: {
                        useDefault: true
                    },
                    conferenceData: {
                        createRequest: {
                            requestId: `booking-voice-${lead.id}-${start.getTime()}`,
                            conferenceSolutionKey: {
                                type: 'hangoutsMeet'
                            }
                        }
                    }
                }

                if (leadEmail) {
                    eventBody.attendees = [{ email: leadEmail }]
                }

                // Delete old calendar event if rescheduling
                if (lead.google_calendar_event_id) {
                    try {
                        const oldEventId = lead.google_calendar_event_id
                        const deleteUrl = `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${oldEventId}`
                        await fetch(deleteUrl, {
                            method: 'DELETE',
                            headers: { 'Authorization': `Bearer ${accessToken}` }
                        })
                        console.log(`[VOICE HELPER] Successfully deleted old Google Calendar event: ${oldEventId}`)
                    } catch (delErr: any) {
                        console.warn('[VOICE HELPER] Failed to delete old event during reschedule:', delErr.message || delErr)
                    }
                }

                const calendarEventRes = await fetch(`https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events?sendUpdates=all&conferenceDataVersion=1`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(eventBody)
                })

                const eventResult = await calendarEventRes.json()

                if (eventResult.error) {
                    console.warn('[VOICE HELPER] Google Calendar API Error:', eventResult.error)
                } else {
                    hangoutLink = eventResult.hangoutLink || ''
                    calendarEventId = eventResult.id || null
                    calendarEventCreated = true
                    console.log(`[VOICE HELPER] Google Calendar event created successfully. Link: ${hangoutLink}, Event ID: ${calendarEventId}`)
                }
            } catch (calErr: any) {
                console.warn('[VOICE HELPER] Failed to book via Google Calendar:', calErr.message || calErr)
            }
        } else {
            console.log('[VOICE HELPER] Google Calendar integration not configured for user. Falling back to basic CRM booking.')
        }

        // 4. Update Lead in Supabase
        /**
         * An appointment is an event the sequences listen for, and it carries the one piece of
         * timing that is not ours to choose: the hour the customer agreed to. Booking here, from a
         * voice call or on the public page all land on this line, so this is the choke point.
         */
        const previousBookedTime = (lead as any)?.booked_time ?? null;
        const leadUpdatePayload: Record<string, any> = {
            booked_time: formattedSlot,
            status: 'Appointment Booked',
            pipeline_stage: 'Appointment Booked',
            meet_link: hangoutLink || null,
            google_calendar_event_id: calendarEventId || null,
            reminder_24h_sent: false,
            reminder_4h_sent: false,
            reminder_1h_sent: false,
            reminder_15m_sent: false,
            // Clear any pending AI voice call — human agent handles booked meetings
            voice_call_scheduled_at: null
        }

        if (source === 'voice_ai') {
            leadUpdatePayload.voice_call_status = 'completed';
            leadUpdatePayload.voice_call_retry_count = 0;
        } else {
            // Web calendar or manual booking: do not falsely mark voice call as completed
            if (lead?.voice_call_status === 'scheduled_retry' || lead?.voice_call_status === 'scheduled_callback' || lead?.voice_call_status === 'calling' || lead?.voice_call_status === 'queued') {
                leadUpdatePayload.voice_call_status = 'not_called';
            }
        }

        const { error: updateError } = await supabaseAdmin
            .from('leads')
            .update(leadUpdatePayload)
            .eq('id', leadId)

        if (updateError) throw updateError

        /**
         * The appointment exists now — start the sequence that is timed against it.
         *
         * Never allowed to fail the booking: the meeting is real whether or not a reminder could be
         * scheduled, and a customer who agreed to a time must not be told the booking failed because
         * a follow-up could not be queued.
         */
        try {
            const { onBookingChanged } = await import('../lib/flows/booking-trigger')
            const bookingSequence = await onBookingChanged(supabaseAdmin, {
                userId: (lead as any)?.user_id,
                leadId,
                bookedTime: formattedSlot,
                previousBookedTime,
            })
            console.log('[VOICE HELPER] booking sequence:', bookingSequence.action, bookingSequence.notes.join(' | '))
        } catch (sequenceErr: any) {
            console.warn('[VOICE HELPER] booking sequence failed:', sequenceErr?.message)
        }

        // Recalculate and persist boosted Lead Score for booked appointment
        try {
            const { updateLeadScoreInDB } = await import('./lead-scoring')
            await updateLeadScoreInDB(supabaseAdmin, leadId)
        } catch (sErr) {
            console.error('[VOICE HELPER] Lead score update on booking failed:', sErr)
        }

        // Trigger multi-channel alert to admin (Push, Free-form WhatsApp, Email)
        try {
            let leadCf = lead.custom_fields || {};
            if (typeof leadCf === 'string') {
                try { leadCf = JSON.parse(leadCf); } catch (e) {}
            }
            const isDemo = 
                leadCf.is_demo_call === true ||
                leadCf.is_test_call === true ||
                leadCf.skip_credit_deduction === true ||
                !!leadCf.triggered_by_admin ||
                lead.source === 'AI Call Demo' ||
                lead.source === 'Test Call';

            if (isDemo) {
                console.log(`[VOICE HELPER] Suppressed admin booking alert for demo call lead ${leadId}`);
                return { success: true, meetLink: hangoutLink || undefined };
            }
            const { sendAdminMultiChannelNotification } = await import('./notification-helper')
            const formattedSlotDate = new Date(formattedSlot).toLocaleString('en-IN', { dateStyle: 'full', timeStyle: 'short' })
            const leadSourceStr = [
                lead.source,
                lead.ad_name ? `(${lead.ad_name})` : (lead.form_name ? `(${lead.form_name})` : (lead.campaign_name ? `(${lead.campaign_name})` : ''))
            ].filter(Boolean).join(' ') || 'Direct / Platform';

            const bookingTitle = hangoutLink 
                ? '📅 Appointment Booked!' 
                : (source === 'voice_ai' ? '🎙️ Meeting Booked by AI Call!' : '📅 Appointment Scheduled via Calendar!');
            await sendAdminMultiChannelNotification({
                ownerUserId: lead.user_id,
                title: bookingTitle,
                body: `New appointment scheduled with ${lead.name} (${lead.phone || 'No Phone'}) for ${formattedSlotDate}!\n\n📢 Lead Source: ${leadSourceStr}${hangoutLink ? `\n🔗 Google Meet: ${hangoutLink}` : ''}\n\nPlease check your CRM for complete details.`,
                url: `/dashboard/crm/${leadId}`,
                type: 'meeting_booked',
                leadPhone: lead.phone,
                leadName: lead.name,
                leadId,
                leadSource: leadSourceStr,
                skipWhatsApp: true // Suppress duplicate broken alert; step 6b below sends the accurate WhatsApp template
            })

            // Also notify assigned agent if lead is assigned to someone other than owner
            if (lead.assigned_to && lead.assigned_to !== lead.user_id) {
                try {
                    await sendAdminMultiChannelNotification({
                        ownerUserId: lead.assigned_to,
                        title: bookingTitle,
                        body: `New appointment scheduled for your assigned lead ${lead.name} (${lead.phone || 'No Phone'}) for ${formattedSlotDate}!\n\n📢 Lead Source: ${leadSourceStr}${hangoutLink ? `\n🔗 Google Meet: ${hangoutLink}` : ''}\n\nPlease check your CRM for complete details.`,
                        url: `/dashboard/crm/${leadId}`,
                        type: 'meeting_booked',
                        leadPhone: lead.phone,
                        leadName: lead.name,
                        leadId,
                        leadSource: leadSourceStr,
                        skipWhatsApp: true
                    })
                    console.log(`[VOICE HELPER] Sent appointment booking alert to assigned agent ${lead.assigned_to}`)
                } catch (agentNotifErr: any) {
                    console.warn(`[VOICE HELPER] Error notifying assigned agent ${lead.assigned_to}:`, agentNotifErr?.message)
                }
            }
        } catch (notifErr: any) {
            console.error('[VOICE HELPER] Failed to send multi-channel admin alert:', notifErr)
        }


        // 5. Send confirmation email to lead
        let leadEmail = lead.email || ''
        if (!leadEmail && lead.custom_fields) {
            const customKeys = Object.keys(lead.custom_fields)
            const emailKey = customKeys.find(k => k.toLowerCase().includes('email'))
            if (emailKey) {
                leadEmail = lead.custom_fields[emailKey]
            }
        }

        if (leadEmail) {
            try {
                await sendBookingConfirmationEmail(
                    leadEmail,
                    lead.name,
                    formattedSlot,
                    hangoutLink,
                    profile?.business_name || 'Consultation',
                    timeZone
                )
                console.log(`[VOICE HELPER] Sent confirmation email to lead: ${leadEmail}`)
                // Billed to the account at 2× our cost, like every other metered action — and only once the
                // provider accepted it.
                if (profile?.id) {
                    try {
                        const { chargeEmailSends } = await import('@/lib/automation/email-billing')
                        await chargeEmailSends(supabaseAdmin, String(profile.id), {
                            count: 1,
                            label: 'Booking confirmation',
                        })
                    } catch (billingErr: any) {
                        console.warn('[VOICE HELPER] Billing failed for confirmation email:', billingErr?.message || billingErr)
                    }
                }
            } catch (emailErr) {
                console.error('[VOICE HELPER] Failed to send confirmation email:', emailErr)
            }
        }

        // 6. Save History Log
        try {
            const localSlotDate = new Date(formattedSlot)
            const formattedDate = localSlotDate.toLocaleString('en-US', {
                timeZone: timeZone,
                weekday: 'long',
                month: 'long',
                day: 'numeric',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            })
            let historyDesc = `📆 Appointment scheduled by prospect via Calendar Booking Page for ${formattedDate}${hangoutLink ? ` (Google Meet: ${hangoutLink})` : ''}`;
            if (source === 'voice_ai') {
                historyDesc = `📆 Appointment booked automatically by Voice AI for ${formattedDate}${hangoutLink ? ` (Google Meet: ${hangoutLink})` : ''}`;
            } else if (source === 'admin') {
                historyDesc = `📆 Appointment scheduled manually by team member for ${formattedDate}${hangoutLink ? ` (Google Meet: ${hangoutLink})` : ''}`;
            }

            await supabaseAdmin.from('lead_history').insert({
                lead_id: leadId,
                user_id: profileId,
                action_type: 'STATUS_CHANGE',
                description: historyDesc
            })
        } catch (histErr) {
            console.error('[VOICE HELPER] Failed to log lead history:', histErr)
        }

        // 6b. WhatsApp Notifications (Double booking confirmation)
        try {
            // Resolve host name and avatar (assigned team member or admin owner)
            let hostName = profile?.full_name || profile?.business_name || 'Team Member'
            let hostAvatar = profile?.avatar_url || 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/library/bc63c065-9bcc-4793-bedc-f0960406425b/1785906182341-offer.jpg'
            if (hostAvatar.includes('/api/fetch-image?url=')) {
                try { hostAvatar = decodeURIComponent(hostAvatar.split('/api/fetch-image?url=')[1]); } catch (e) {}
            }
            if (!hostAvatar.startsWith('http')) {
                hostAvatar = 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/library/bc63c065-9bcc-4793-bedc-f0960406425b/1785906182341-offer.jpg'
            }

            if (lead?.assigned_to) {
                const { data: assignedProfile } = await supabaseAdmin
                    .from('profiles')
                    .select('full_name, business_name, avatar_url')
                    .eq('id', lead.assigned_to)
                    .maybeSingle()

                if (assignedProfile) {
                    hostName = assignedProfile.full_name || assignedProfile.business_name || hostName
                    hostAvatar = assignedProfile.avatar_url || hostAvatar
                }
            }

            const localSlotDate = new Date(formattedSlot)
            const formattedDate = localSlotDate.toLocaleString('en-US', {
                timeZone: timeZone,
                weekday: 'long',
                month: 'long',
                day: 'numeric',
                year: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
                hour12: true
            })

            const whatsappToken = profile?.whatsapp_access_token || profile?.facebook_token || process.env.DEV_WHATSAPP_ACCESS_TOKEN
            const phoneId = profile?.whatsapp_phone_number_id || process.env.DEV_WHATSAPP_PHONE_ID || process.env.DEV_WHATSAPP_PHONE_NUMBER_ID
            
            // Normalize prospect phone
            let cleanLeadPhone = lead?.phone ? lead.phone.replace(/\D/g, '') : ''
            if (cleanLeadPhone.length === 10) {
                cleanLeadPhone = '91' + cleanLeadPhone
            }

            // Normalize admin personal phone
            const adminPhone = profile?.whatsapp_personal_number
            let cleanAdminPhone = adminPhone ? adminPhone.replace(/\D/g, '') : ''
            if (cleanAdminPhone.length === 10) {
                cleanAdminPhone = '91' + cleanAdminPhone
            }

            if (phoneId && whatsappToken) {
                // 1. Prospect WhatsApp messaging completely disabled (Voice agent never contacts prospect on WhatsApp)

                // 2. Admin message notification
                if (cleanAdminPhone) {
                    console.log(`[VOICE HELPER] Sending WhatsApp booking notification to admin: ${cleanAdminPhone}`)
                    const adminPayload = {
                        messaging_product: 'whatsapp',
                        recipient_type: 'individual',
                        to: cleanAdminPhone,
                        type: 'template',
                        template: {
                            name: 'booking_notification_admin',
                            language: {
                                code: 'en_US'
                            },
                            components: [
                                {
                                    type: 'body',
                                    parameters: [
                                        {
                                            type: 'text',
                                            text: lead.name || 'Prospect'
                                        },
                                        {
                                            type: 'text',
                                            text: formattedDate
                                        },
                                        {
                                            type: 'text',
                                            text: hostName
                                        },
                                        {
                                            type: 'text',
                                            text: lead.phone || 'N/A'
                                        },
                                        {
                                            type: 'text',
                                            text: leadEmail || 'N/A'
                                        }
                                    ]
                                }
                            ]
                        }
                    }

                    const waAdminRes = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${whatsappToken}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(adminPayload)
                    })
                    const waAdminData = await waAdminRes.json()
                    if (waAdminData.error) {
                        console.error('[VOICE HELPER] WhatsApp Admin Notification Error:', waAdminData.error)
                    } else {
                        console.log(`[VOICE HELPER] Admin WhatsApp notification sent successfully. Message ID: ${waAdminData.messages?.[0]?.id}`)
                    }
                }
            } else {
                console.warn('[VOICE HELPER] WhatsApp credentials not configured. Skipping confirmations.')
            }
        } catch (waErr: any) {
            console.error('[VOICE HELPER] WhatsApp double-send exception:', waErr.message || waErr)
        }

        // 6c. Deliver the call recording for an AI-booked appointment.
        // The WhatsApp alert above is an approved text-only template and the
        // email goes through the shared notification helper, so neither can
        // carry the audio - this sends it as its own media message (falling
        // back to a text alert with the link) plus a recording email, deduped
        // on the call id so a retried webhook cannot send it twice.
        if (source === 'voice_ai') {
            try {
                const { deliverVoiceCallReceipt } = await import('./notification-helper')
                await deliverVoiceCallReceipt({
                    leadId,
                    ownerUserId: lead.user_id,
                    outcome: 'appointment_booked',
                    callId: lead.voice_call_id || null,
                    summary: lead.voice_call_summary || null,
                    leadName: lead.name || null,
                    leadPhone: lead.phone || null,
                    recordingUrl: lead.voice_recording_url || null,
                    occurredAt: new Date()
                })
            } catch (receiptErr: any) {
                console.error('[VOICE HELPER] Failed to deliver call recording receipt:', receiptErr?.message || receiptErr)
            }
        }

        // 7. Trigger Conversions API (CAPI) Schedule Event
        const pixelId = lead?.pixel_id || profile?.pixel_id
        const fbToken = profile?.facebook_token || profile?.selected_page_token
        if (pixelId && fbToken) {
            try {
                const nameParts = (lead.name || '').trim().split(/\s+/)
                const firstName = nameParts[0] || ''
                const lastName = nameParts.slice(1).join(' ') || ''

                console.log(`[VOICE HELPER] Dispatching Meta CAPI Schedule event for Pixel: ${pixelId}`)
                await sendCAPIEvent(
                    fbToken,
                    pixelId,
                    'Schedule',
                    {
                        email: leadEmail || undefined,
                        phone: lead.phone,
                        firstName: firstName,
                        lastName: lastName,
                        externalId: lead.id
                    },
                    0,
                    '127.0.0.1',
                    'VoiceAgent',
                    ''
                )
            } catch (capiErr) {
                console.error('[VOICE HELPER] Failed to send Meta CAPI Schedule event:', capiErr)
            }
        }

        return { success: true, meetLink: hangoutLink }
    } catch (e: any) {
        console.error('[VOICE HELPER] bookAppointment Exception:', e)
        return { success: false, error: e.message || 'Internal error' }
    }
}

/**
 * Cancels a booked appointment, deleting Google Calendar event and clearing booked_time fields.
 */
export async function cancelAppointment(
    supabaseAdmin: any,
    leadId: string
): Promise<{ success: boolean; error?: string }> {
    try {
        console.log(`[VOICE HELPER] Cancelling appointment for lead ${leadId}...`)

        // 1. Fetch Lead Details
        const { data: lead, error: leadError } = await supabaseAdmin
            .from('leads')
            .select('*')
            .eq('id', leadId)
            .maybeSingle()

        if (leadError) throw leadError
        if (!lead) {
            return { success: false, error: 'Lead not found' }
        }

        // 2. Fetch Host Settings if Google calendar integration is used
        if (lead.google_calendar_event_id) {
            const { data: profile, error: profileError } = await supabaseAdmin
                .from('profiles')
                .select('google_refresh_token, google_calendar_id')
                .eq('id', lead.user_id)
                .maybeSingle()

            if (profileError) throw profileError

            if (profile && profile.google_refresh_token) {
                try {
                    const accessToken = await refreshGoogleAccessToken(profile.google_refresh_token)
                    const calendarId = encodeURIComponent(profile.google_calendar_id || 'primary')
                    const eventId = lead.google_calendar_event_id
                    
                    const deleteUrl = `https://www.googleapis.com/calendar/v3/calendars/${calendarId}/events/${eventId}`
                    await fetch(deleteUrl, {
                        method: 'DELETE',
                        headers: { 'Authorization': `Bearer ${accessToken}` }
                    })
                    console.log(`[VOICE HELPER] Deleted Google Calendar event ${eventId} on cancellation`)
                } catch (calErr: any) {
                    console.warn('[VOICE HELPER] Failed to delete calendar event during cancellation:', calErr.message || calErr)
                }
            }
        }

        // 3. Update Lead in DB
        const { error: updateError } = await supabaseAdmin
            .from('leads')
            .update({
                booked_time: null,
                meet_link: null,
                google_calendar_event_id: null,
                pipeline_stage: 'Lead', // Reset to standard pipeline stage
                reminder_24h_sent: false,
                reminder_4h_sent: false,
                reminder_1h_sent: false,
                reminder_15m_sent: false
            })
            .eq('id', leadId)

        if (updateError) throw updateError

        /**
         * The appointment is gone, so the reminders for it must go too. "Your meeting is in an hour"
         * for a meeting the customer called off is the worst message this system could send, and
         * nothing else in the pipeline knows to stop it.
         */
        try {
            const { onBookingChanged } = await import('../lib/flows/booking-trigger')
            const cancelled = await onBookingChanged(supabaseAdmin, {
                userId: (lead as any)?.user_id,
                leadId,
                bookedTime: null,
                previousBookedTime: (lead as any)?.booked_time ?? null,
            })
            console.log('[VOICE HELPER] booking sequence:', cancelled.action, cancelled.notes.join(' | '))
        } catch (sequenceErr: any) {
            console.warn('[VOICE HELPER] booking sequence failed:', sequenceErr?.message)
        }

        // 4. Log history
        try {
            await supabaseAdmin.from('lead_history').insert({
                lead_id: leadId,
                action: 'Booking Cancelled',
                description: 'Appointment cancelled manually or by client. Booking time cleared.'
            })
        } catch (histErr) {
            console.error('[VOICE HELPER] Failed to log lead history for cancellation:', histErr)
        }

        return { success: true }
    } catch (e: any) {
        console.error('[VOICE HELPER] cancelAppointment Exception:', e)
        return { success: false, error: e.message || 'Internal error' }
    }
}

/**
 * Automatically dispatches the next call in sequence for a user's phone line.
 * Prioritizes scheduled calls over campaign calls.
 * Ensures only one call is active at any time.
 */
export async function dispatchNextCall(supabaseAdmin: any, userId: string): Promise<any> {
    console.log(`[CALL DISPATCHER] Dispatching next call for user ${userId}...`);

    // 0. Strict Calling Hours Gatekeeper: 9:00 AM - 7:00 PM IST (09:00 - 19:00)
    // Automated campaigns and scheduled dispatches MUST NOT dial outside business hours.
    const { isWithinWindow: isAllowedNow } = computeValidCallingSlot(new Date(), 'Asia/Kolkata', false)
    if (!isAllowedNow) {
        console.log(`[CALL DISPATCHER] Outside business calling window (9:00 AM - 7:00 PM IST). Call dispatch skipped for user ${userId}.`)
        return { dispatched: false, reason: 'Outside calling window (9:00 AM - 7:00 PM IST)' }
    }

    // 1. Check if there is already an active call in progress for this user. The ceiling comes from the channel
    // registry — the lines we actually pay for — instead of a bare 3 that ignored how many channels exist.
    const { data: gateProfile } = await supabaseAdmin
        .from('profiles')
        .select('business_info, voice_concurrency_limit, voice_vobiz_number')
        .eq('id', userId)
        .maybeSingle()
    const channelsForGate = loadVoiceChannels({
        profileNumber: gateProfile?.voice_vobiz_number,
        businessInfo: gateProfile?.business_info,
        concurrencyLimit: gateProfile?.voice_concurrency_limit,
    })
    const maxConcurrent = Math.max(
        1,
        Math.min(
            channelCapacity(channelsForGate.channels),
            Number(gateProfile?.voice_concurrency_limit) || Number.MAX_SAFE_INTEGER,
        ),
    )

    const { data: activeLeads } = await supabaseAdmin
        .from('leads')
        .select('id')
        .eq('user_id', userId)
        .eq('voice_call_status', 'calling');

    if (activeLeads && activeLeads.length >= maxConcurrent) {
        console.log(`[CALL DISPATCHER] Call deferred: User ${userId} has reached max concurrent channels (${activeLeads.length}/${maxConcurrent}).`);
        return { deferred: true, activeLeadId: activeLeads[0].id };
    }

    // Loop to dial the next available lead. If one fails to trigger (e.g. invalid phone/credits), 
    // it loops to the next immediately to prevent the bulk campaign from getting stuck.
    while (true) {
        // 2. Priority 1: Check for scheduled calls whose reminder time has come
        const nowUtc = new Date().toISOString();
        const { data: scheduledLeads } = await supabaseAdmin
            .from('leads')
            .select('id, name')
            .eq('user_id', userId)
            .not('voice_call_scheduled_at', 'is', null)
            .lte('voice_call_scheduled_at', nowUtc)
            .neq('voice_call_status', 'calling')
            .neq('voice_call_status', 'failed')
            .neq('calling_enabled', false)
            .not('pipeline_stage', 'in', '("Won", "won", "Closed", "closed", "Lost", "lost", "Lost/NI", "Already Purchased", "Deal/Token", "Deal / Token Paid", "Unqualified", "Dealer", "Appointment booked", "Appointment Booked", "Appointment done", "Appointment Done", "Site Visit Done", "Visit Done")')
            .order('voice_call_scheduled_at', { ascending: true })
            .limit(1);

        if (scheduledLeads && scheduledLeads.length > 0) {
            const targetLead = scheduledLeads[0];
            console.log(`[CALL DISPATCHER] Prioritizing scheduled call for lead: ${targetLead.name} (ID: ${targetLead.id})`);
            
            // Clear scheduled time first to prevent double-calls
            await supabaseAdmin
                .from('leads')
                .update({ voice_call_scheduled_at: null })
                .eq('id', targetLead.id);

            const callRes = await triggerOutboundCall(supabaseAdmin, targetLead.id, userId, true);
            if (callRes.success) {
                return { dispatched: true, type: 'scheduled', leadId: targetLead.id, success: true };
            }
            console.log(`[CALL DISPATCHER] Scheduled call failed to initiate for ${targetLead.name}. Retrying next in loop...`);
            continue;
        }

        // 3. Check for campaign calls
        // Find any voice campaigns for this user that are currently 'running'
        const { data: runningCampaigns } = await supabaseAdmin
            .from('voice_campaigns')
            .select('id, name')
            .eq('user_id', userId)
            .eq('status', 'running')
            .limit(1);

        if (runningCampaigns && runningCampaigns.length > 0) {
            const activeCampaign = runningCampaigns[0];
            console.log(`[CALL DISPATCHER] Active campaign found: ${activeCampaign.name} (ID: ${activeCampaign.id})`);

            // Find the next lead in this campaign that needs to be called (fresh or due retries)
            const nowUtc = new Date().toISOString();
            const { data: campaignLeads } = await supabaseAdmin
                .from('leads')
                .select('id, name')
                .eq('user_id', userId)
                .eq('voice_campaign_id', activeCampaign.id)
                .neq('calling_enabled', false)
                .not('pipeline_stage', 'in', '("Won", "won", "Closed", "closed", "Lost", "lost", "Lost/NI", "Already Purchased", "Deal/Token", "Deal / Token Paid", "Unqualified", "Dealer", "Appointment booked", "Appointment Booked", "Appointment done", "Appointment Done", "Site Visit Done", "Visit Done")')
                .or(`voice_call_status.is.null,voice_call_status.eq.not_called,and(voice_call_status.eq.scheduled_retry,voice_call_scheduled_at.lte.${nowUtc})`)
                .order('created_at', { ascending: false })
                .limit(1);

            if (campaignLeads && campaignLeads.length > 0) {
                const nextLead = campaignLeads[0];
                console.log(`[CALL DISPATCHER] Dialing campaign lead: ${nextLead.name} (ID: ${nextLead.id})`);
                const callRes = await triggerOutboundCall(supabaseAdmin, nextLead.id, userId, false, activeCampaign.id);
                if (callRes.success) {
                    return { dispatched: true, type: 'campaign', leadId: nextLead.id, success: true };
                }
                console.log(`[CALL DISPATCHER] Campaign call failed to initiate for ${nextLead.name}. Retrying next in loop...`);
                continue;
            } else {
                // Check if any leads in this campaign are still pending future retries, callbacks, or active calling
                const { data: pendingLeads } = await supabaseAdmin
                    .from('leads')
                    .select('id')
                    .eq('user_id', userId)
                    .eq('voice_campaign_id', activeCampaign.id)
                    .in('voice_call_status', ['scheduled_retry', 'scheduled_callback', 'calling'])
                    .limit(1);

                if (!pendingLeads || pendingLeads.length === 0) {
                    console.log(`[CALL DISPATCHER] Campaign ${activeCampaign.name} completed all calls and retries.`);
                    await supabaseAdmin
                        .from('voice_campaigns')
                        .update({ status: 'completed' })
                        .eq('id', activeCampaign.id);
                } else {
                    console.log(`[CALL DISPATCHER] Campaign ${activeCampaign.name} waiting for scheduled retries/callbacks.`);
                }
            }
        }

        break;
    }

    console.log(`[CALL DISPATCHER] No calls to dispatch at this time.`);
    return { dispatched: false };
}

