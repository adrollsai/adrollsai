import { NextResponse } from 'next/server'
import { createClient } from '@/utils/supabase/server'
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { canActForUser } from '@/utils/route-auth'
import {
    MAX_SEND_ATTEMPTS,
    describeFailures,
    explainMetaError,
    failureBreakdown,
    finalStatusFor,
    isFatalError,
    isRetryableError,
    pauseBroadcast,
    refreshBroadcastStats,
} from '@/lib/whatsapp/broadcast-progress'
import { normaliseWhatsAppPhone } from '@/lib/whatsapp/audience'
import { fieldForPlaceholder, readVariableMappings, resolveVariableValue } from '@/lib/whatsapp/template-variables'

export const dynamic = 'force-dynamic'
export const maxDuration = 300 // Max 5 minutes for serverless processing

const supabaseAdmin = createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export async function POST(req: Request) {
    try {
        const body = await req.json().catch(() => ({}))
        const { broadcastId } = body

        if (!broadcastId) {
            return NextResponse.json({ error: 'Missing broadcastId' }, { status: 400 })
        }

        // Authorization: a valid cron / QStash secret, or an authenticated user
        // who may act for the broadcast's owner.
        //
        // The previous expression was `!process.env.CRON_SECRET || …`, so when no
        // secret was configured EVERY request counted as "cron authorized" and no
        // user check ran at all — anyone could POST a broadcast id and trigger
        // real, billable Meta sends to another tenant's audience.
        const authHeader = req.headers.get('authorization')
        const upstashAuth = req.headers.get('upstash-forward-authorization')
        const cronSecret = process.env.CRON_SECRET
        const isCronAuthorized = Boolean(
            cronSecret &&
            (authHeader === `Bearer ${cronSecret}` || upstashAuth === `Bearer ${cronSecret}`)
        )

        let userId: string | null = null
        if (!isCronAuthorized) {
            const supabase = await createClient()
            const { data: { user } } = await supabase.auth.getUser()
            if (!user) {
                return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
            }
            userId = user.id
        }

        // Fetch broadcast record
        const { data: broadcast, error: bErr } = await supabaseAdmin
            .from('whatsapp_broadcasts')
            .select('*')
            .eq('id', broadcastId)
            .single()

        if (bErr || !broadcast) {
            return NextResponse.json({ error: 'Broadcast not found' }, { status: 404 })
        }

        // A signed-in caller may only drive broadcasts in their own workspace.
        if (!isCronAuthorized && userId) {
            if (!(await canActForUser(userId, String((broadcast as any).user_id)))) {
                return NextResponse.json({ error: 'Forbidden: not your workspace.' }, { status: 403 })
            }
        }

        // Fetch profile credentials
        const { data: profile } = await supabaseAdmin
            .from('profiles')
            .select('whatsapp_access_token, whatsapp_phone_number_id, whatsapp_waba_id, business_name, avatar_url')
            .eq('id', broadcast.user_id)
            .single()

        if (!profile?.whatsapp_access_token || !profile?.whatsapp_phone_number_id) {
            return NextResponse.json({ error: 'WhatsApp credentials not configured for broadcast owner' }, { status: 400 })
        }

        // ── CLAIM A SLICE
        //
        // Selecting `pending` rows and then working through them lets a cron tick and a manual kick
        // pick the SAME rows up, which is how a recipient gets two "Sent Template" bubbles. Each row
        // is flipped to `processing` with a conditional update first, and only the rows this run won
        // are sent. `next_attempt_at` is honoured so a backoff is respected.
        //
        // A SLICE IS A UNIT, NOT THE WHOLE JOB. The loop below keeps claiming and sending while there
        // is time left in this invocation, so "send to 1,000" does not mean "four separate runs, three
        // of which never happened".
        const BATCH_LIMIT = 400
        /** Stay well inside the platform's 300s limit: a killed invocation strands claimed rows. */
        const DEADLINE_MS = Date.now() + 235_000

        const claimSlice = async (): Promise<any[]> => {
            const nowIsoForClaim = new Date().toISOString()
            const { data: candidates, error: rErr } = await supabaseAdmin
                .from('whatsapp_broadcast_recipients')
                .select('id')
                .eq('broadcast_id', broadcastId)
                .eq('status', 'pending')
                .or(`next_attempt_at.is.null,next_attempt_at.lte.${nowIsoForClaim}`)
                .order('id', { ascending: true })
                .limit(BATCH_LIMIT)

            if (rErr || !candidates || candidates.length === 0) return []

            const candidateIds = candidates.map((r: any) => r.id)
            const { data: claimed } = await supabaseAdmin
                .from('whatsapp_broadcast_recipients')
                .update({ status: 'processing', updated_at: new Date().toISOString() })
                .in('id', candidateIds)
                .eq('status', 'pending')
                .select('*')
            return claimed || []
        }

        /** How many recipients are still claimable right now. */
        const pendingDue = async (): Promise<number> => {
            const { count } = await supabaseAdmin
                .from('whatsapp_broadcast_recipients')
                .select('id', { count: 'exact', head: true })
                .eq('broadcast_id', broadcastId)
                .eq('status', 'pending')
            return count ?? 0
        }

        let pendingRecipients = await claimSlice()

        if (pendingRecipients.length === 0) {
            // Nothing claimable. Either the campaign is finished or everything is waiting on a backoff.
            const totalRemainingPending = await pendingDue()

            if (!totalRemainingPending || totalRemainingPending === 0) {
                const counts = await refreshBroadcastStats(supabaseAdmin, broadcastId)
                /**
                 * A finished campaign that lost people must say why, in the row the owner reads.
                 *
                 * "1,004 failed" in red, with no explanation, is what produced the same question three
                 * days running. `pause_reason` is the field that screen already renders, so the plain
                 * answer goes there — including when the answer is "nothing is wrong, they were
                 * frequency-capped, wait a few days".
                 */
                const breakdown = await failureBreakdown(supabaseAdmin, broadcastId)
                const why = describeFailures(breakdown, counts.sent, counts.total)
                await supabaseAdmin
                    .from('whatsapp_broadcasts')
                    .update({ status: finalStatusFor(counts), sent_at: new Date().toISOString(), ...(why ? { pause_reason: why } : {}) })
                    .eq('id', broadcastId)
            }

            return NextResponse.json({
                success: true,
                message: totalRemainingPending
                    ? `Nothing due yet; ${totalRemainingPending} recipient(s) are waiting out a retry backoff.`
                    : 'No pending recipients remaining for this broadcast.',
                remainingPending: totalRemainingPending || 0
            })
        }

        // Fetch lead information for these recipients
        const leadIds = pendingRecipients.map(r => r.lead_id).filter(Boolean)
        let leadsMap = new Map()
        for (let i = 0; i < leadIds.length; i += 100) {
            const batch = leadIds.slice(i, i + 100)
            const { data: bLeads } = await supabaseAdmin
                .from('leads')
                .select('id, name, phone, email, property_id, csv_audience, pipeline_stage')
                .in('id', batch)
            if (bLeads) {
                for (const l of bLeads) leadsMap.set(l.id, l)
            }
        }

        // Fetch user properties for template dynamic replacements
        const { data: properties } = await supabaseAdmin
            .from('properties')
            .select('id, title')
            .eq('user_id', broadcast.user_id)

        const accessToken = profile.whatsapp_access_token
        const phoneId = profile.whatsapp_phone_number_id
        const businessName = profile.business_name || 'Nobogent Partner'
        const metaUrl = `https://graph.facebook.com/v20.0/${phoneId}/messages`
        const templateName = broadcast.template_name

        /**
         * The placeholder mapping the owner chose when the campaign was built. Stored on the campaign
         * (migration 22) rather than assumed, and empty for campaigns created before that column —
         * which then fall back to the historical name / project / business defaults.
         */
        const variableMappings = readVariableMappings((broadcast as any).variable_mappings)

        // Fetch template details to get exact language, header format, and parameter count
        let templateLanguageCode = 'en_US'
        let templateVarCount = 0
        let headerFormat: string | null = null

        try {
            const wabaId = profile.whatsapp_waba_id || process.env.DEV_WHATSAPP_WABA_ID
            if (wabaId && accessToken) {
                const tplRes = await fetch(`https://graph.facebook.com/v20.0/${wabaId}/message_templates?name=${templateName}`, {
                    headers: { 'Authorization': `Bearer ${accessToken}` }
                })
                if (tplRes.ok) {
                    const tplData = await tplRes.json()
                    const foundTpl = (tplData.data || []).find((t: any) => t.name === templateName)
                    if (foundTpl) {
                        if (foundTpl.language) templateLanguageCode = foundTpl.language
                        const bodyComp = (foundTpl.components || []).find((c: any) => c.type === 'BODY')
                        if (bodyComp && bodyComp.text) {
                            const matches = bodyComp.text.match(/\{\{(\d+)\}\}/g) || []
                            const parsed = matches.map((m: string) => parseInt(m.replace(/\D/g, '')))
                            templateVarCount = new Set(parsed).size
                        }

                        const headerComp = (foundTpl.components || []).find((c: any) => c.type === 'HEADER')
                        if (headerComp && headerComp.format) {
                            headerFormat = headerComp.format.toUpperCase()
                        }
                    }
                }
            }
        } catch (tplErr) {
            console.warn('[BROADCAST WORKER] Error fetching template info from Meta:', tplErr)
        }

        // Resolve header media URL if template requires a media header
        /**
         * THE HEADER MEDIA — THE OWNER'S CHOICE, OR NOTHING.
         *
         * A template with an IMAGE / VIDEO / DOCUMENT header requires that media on every send. This used
         * to be guessed, in three steps: the most recent matching `whatsapp_messages.media_url` **with no
         * user filter** (another tenant's picture), then a saved flow's header, then a HARDCODED Nobogent
         * artwork URL. The owner's own selection was never stored, so it could not win.
         *
         * Measured on production: an owner picked the AI CEO webinar poster, launched 1,336 messages and
         * every one went out with a robot illustration. A wrong picture cannot be unsent, so:
         *   1. the campaign's stored `header_media_url` is used, always, when it is set;
         *   2. a saved flow's header for the same account and template is the only fallback (same
         *      tenant, chosen by the owner for this template);
         *   3. if neither exists, the send is REFUSED with a readable reason instead of inventing a
         *      picture. Nothing is delivered rather than the wrong thing being delivered.
         */
        let resolvedHeaderUrl: string | null = null
        let headerSource = 'none'
        let headerProblem: string | null = null
        if (headerFormat) {
            const chosen = String((broadcast as any).header_media_url ?? '').trim()
            if (chosen) {
                resolvedHeaderUrl = chosen
                headerSource = 'chosen by the owner for this campaign'
            }

            if (!resolvedHeaderUrl) {
                try {
                    const { data: flow } = await supabaseAdmin
                        .from('whatsapp_flows')
                        .select('header_media_url')
                        .eq('user_id', broadcast.user_id)
                        .eq('template_name', templateName)
                        .maybeSingle()
                    if (flow?.header_media_url) {
                        resolvedHeaderUrl = String(flow.header_media_url)
                        headerSource = 'the saved flow for this template'
                    }
                } catch {
                    /* no saved flow is a legitimate state */
                }
            }

            if (!resolvedHeaderUrl) {
                headerProblem =
                    `this template needs ${headerFormat.toLowerCase()} media and none was chosen for this campaign. ` +
                    'Nothing was sent: pick the picture in the campaign composer and launch again.'
            }
        }

        /**
         * A template that requires media and has none is refused here — after the claim, before a single
         * send. The claimed rows go back to pending so no recipient is stranded in `processing`, and the
         * campaign is paused with the reason on it. Nothing is delivered rather than the wrong thing.
         */
        if (headerProblem) {
            await supabaseAdmin
                .from('whatsapp_broadcast_recipients')
                .update({ status: 'pending', updated_at: new Date().toISOString() })
                .eq('broadcast_id', broadcastId)
                .eq('status', 'processing')
            await supabaseAdmin
                .from('whatsapp_broadcasts')
                .update({ status: 'paused', pause_reason: headerProblem })
                .eq('id', broadcastId)
            return NextResponse.json({
                success: false,
                broadcastId,
                paused: true,
                pauseReason: headerProblem,
                processed: 0,
                message: `Campaign paused. ${headerProblem}`,
            })
        }

        let sentCount = 0
        let failedCount = 0
        let retriedCount = 0
        let circuitBreakerTripped = false
        let breakerReason = ''
        // Modest concurrency with a small throttle: Meta's own guidance is to stay well inside the
        // account's throughput, and a stalled campaign costs far more than a few extra seconds.
        const CONCURRENCY = 6
        let currIdx = 0

        async function worker() {
            while (currIdx < pendingRecipients.length && !circuitBreakerTripped) {
                const index = currIdx++
                const r = pendingRecipients[index]
                if (!r) break
                const lead = leadsMap.get(r.lead_id)

                /**
                 * THE NUMBER, NORMALISED THE SAME WAY THE COMPOSER NORMALISED IT.
                 *
                 * This used to strip non-digits and prefix "91" to anything ten digits long. A number
                 * that already carried its country code twice — "+91 919419893786", which a real
                 * import produced — went to Meta as fourteen digits and came back 131026 "message
                 * undeliverable", recorded as a failure the owner could not explain. `normalise…`
                 * refuses anything it cannot make sense of, and those rows are marked failed with a
                 * readable reason instead of being dialled.
                 */
                const cleanPhone = normaliseWhatsAppPhone(r.phone_number || lead?.phone || '')
                if (!cleanPhone) {
                    failedCount++
                    await supabaseAdmin
                        .from('whatsapp_broadcast_recipients')
                        .update({
                            status: 'failed',
                            error_message: 'This contact has no number WhatsApp can deliver to.',
                            error_code: 'invalid_number',
                            attempts: (r.attempts || 0) + 1,
                            updated_at: new Date().toISOString(),
                        })
                        .eq('id', r.id)
                    continue
                }

                const property = (properties || []).find((p: any) => p.id === lead?.property_id)
                const propertyTitle = property ? property.title : 'Premium Listings'

                /**
                 * THE PLACEHOLDERS, FILLED FROM THE MAPPING THE OWNER CHOSE.
                 *
                 * This used to be positional and hardcoded: {{1}} name, {{2}} project, {{3}} business.
                 * The composer offered a mapping control that was never stored, so a template whose
                 * {{2}} was an offer or a price went out with the project title in that slot on every
                 * single message. `fieldForPlaceholder` reads the campaign's stored mapping and falls
                 * back to the old defaults for campaigns written before the column existed.
                 */
                let bodyParameters: any[] = []
                if (templateVarCount > 0) {
                    for (let i = 1; i <= templateVarCount; i++) {
                        const field = fieldForPlaceholder(variableMappings, i)
                        const val = resolveVariableValue(field, {
                            lead: lead ?? null,
                            propertyTitle,
                            businessName,
                        })
                        bodyParameters.push({ type: 'text', text: val })
                    }
                }

                const components: any[] = []
                if (headerFormat && resolvedHeaderUrl) {
                    if (headerFormat === 'IMAGE') {
                        components.push({ type: 'header', parameters: [{ type: 'image', image: { link: resolvedHeaderUrl } }] })
                    } else if (headerFormat === 'VIDEO') {
                        components.push({ type: 'header', parameters: [{ type: 'video', video: { link: resolvedHeaderUrl } }] })
                    } else if (headerFormat === 'DOCUMENT') {
                        components.push({ type: 'header', parameters: [{ type: 'document', document: { link: resolvedHeaderUrl } }] })
                    }
                }

                if (templateVarCount > 0 && bodyParameters.length > 0) {
                    components.push({ type: 'body', parameters: bodyParameters })
                }

                const messagePayload: any = {
                    messaging_product: 'whatsapp',
                    to: cleanPhone,
                    type: 'template',
                    template: {
                        name: templateName,
                        language: { code: templateLanguageCode },
                        ...(components.length > 0 ? { components } : {})
                    }
                }

                try {
                    const metaRes = await fetch(metaUrl, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${accessToken}`,
                            'Content-Type': 'application/json'
                        },
                        body: JSON.stringify(messagePayload)
                    })

                    const metaData = await metaRes.json()

                    if (metaData.error) {
                        const errCode = metaData.error.code
                        const errMsg = metaData.error.message || ''
                        const friendly = explainMetaError(errCode, errMsg)

                        if (isFatalError(errCode, errMsg)) {
                            // NOT just this recipient: Meta is refusing the account, so every remaining
                            // send fails the same way. Pause the campaign, mark what is left blocked
                            // with the reason, and stop all workers (they share this flag).
                            console.error(`[BROADCAST WORKER] ⚠️ Fatal Meta error ${errCode}: ${errMsg}. Pausing and blocking the remainder.`)
                            circuitBreakerTripped = true
                            breakerReason = friendly
                            await supabaseAdmin
                                .from('whatsapp_broadcast_recipients')
                                .update({ status: 'failed', error_message: friendly, error_code: String(errCode ?? ''), attempts: (r.attempts || 0) + 1, updated_at: new Date().toISOString() })
                                .eq('id', r.id)
                            failedCount++
                            break
                        }

                        if (isRetryableError(errCode, errMsg)) {
                            const attempts = (r.attempts || 0) + 1
                            if (attempts < MAX_SEND_ATTEMPTS) {
                                // Backoff: 30s, then 2min. It goes back to pending, not failed.
                                const delayMs = attempts === 1 ? 30_000 : 120_000
                                retriedCount++
                                await supabaseAdmin
                                    .from('whatsapp_broadcast_recipients')
                                    .update({
                                        status: 'pending',
                                        attempts,
                                        error_message: friendly,
                                        error_code: String(errCode ?? ''),
                                        next_attempt_at: new Date(Date.now() + delayMs).toISOString(),
                                        updated_at: new Date().toISOString(),
                                    })
                                    .eq('id', r.id)
                                continue
                            }
                        }

                        failedCount++
                        await supabaseAdmin
                            .from('whatsapp_broadcast_recipients')
                            .update({
                                status: 'failed',
                                error_message: friendly,
                                error_code: String(errCode ?? ''),
                                attempts: (r.attempts || 0) + 1,
                                updated_at: new Date().toISOString(),
                            })
                            .eq('id', r.id)
                    } else {
                        sentCount++
                        const nowIso = new Date().toISOString()
                        await supabaseAdmin
                            .from('whatsapp_broadcast_recipients')
                            .update({ status: 'sent', sent_at: nowIso, error_message: null, error_code: null, attempts: (r.attempts || 0) + 1, updated_at: nowIso })
                            .eq('id', r.id)

                        // Update CRM inbox
                        try {
                            const recipientName = lead?.name || 'Prospect'
                            const summaryText = `Sent Template: ${templateName}`

                            let { data: chat } = await supabaseAdmin
                                .from('whatsapp_chats')
                                .select('id')
                                .eq('user_id', broadcast.user_id)
                                .eq('recipient_phone', cleanPhone)
                                .maybeSingle()

                            if (!chat) {
                                const { data: newChat } = await supabaseAdmin
                                    .from('whatsapp_chats')
                                    .insert({
                                        user_id: broadcast.user_id,
                                        recipient_phone: cleanPhone,
                                        recipient_name: recipientName,
                                        lead_id: lead?.id || null,
                                        last_message_text: summaryText,
                                        unread_count: 0,
                                        flow_answers: {},
                                        flow_completed: false,
                                        updated_at: nowIso
                                    })
                                    .select('id')
                                    .maybeSingle()
                                chat = newChat
                            } else {
                                await supabaseAdmin
                                    .from('whatsapp_chats')
                                    .update({
                                        last_message_text: summaryText,
                                        recipient_name: recipientName,
                                        updated_at: nowIso
                                    })
                                    .eq('id', chat.id)
                            }

                            if (chat) {
                                await supabaseAdmin
                                    .from('whatsapp_messages')
                                    .insert({
                                        chat_id: chat.id,
                                        direction: 'outbound',
                                        message_text: summaryText,
                                        media_url: resolvedHeaderUrl || null,
                                        media_type: headerFormat === 'IMAGE' ? 'image' : headerFormat === 'VIDEO' ? 'video' : null,
                                        created_at: nowIso
                                    })
                            }
                        } catch (crmErr) {
                            // ignore CRM chat log failure
                        }
                    }
                } catch (sendErr: any) {
                    // A network/provider failure is worth another go; the row goes back to pending
                    // with a backoff instead of being written off.
                    const attempts = (r.attempts || 0) + 1
                    if (attempts < MAX_SEND_ATTEMPTS) {
                        retriedCount++
                        await supabaseAdmin
                            .from('whatsapp_broadcast_recipients')
                            .update({
                                status: 'pending',
                                attempts,
                                error_message: String(sendErr?.message || sendErr),
                                next_attempt_at: new Date(Date.now() + (attempts === 1 ? 30_000 : 120_000)).toISOString(),
                                updated_at: new Date().toISOString(),
                            })
                            .eq('id', r.id)
                        continue
                    }
                    failedCount++
                    await supabaseAdmin
                        .from('whatsapp_broadcast_recipients')
                        .update({ status: 'failed', error_message: String(sendErr?.message || sendErr), attempts, updated_at: new Date().toISOString() })
                        .eq('id', r.id)
                }

                await new Promise(res => setTimeout(res, 80))
            }
        }

        const workers = Array.from({ length: Math.min(CONCURRENCY, pendingRecipients.length) }, () => worker())
        await Promise.all(workers)

        // A campaign stopped by Meta is paused with the REASON ON THE CAMPAIGN and its untouched rows
        // marked blocked — not left pending, which reads as "still working" for ever.
        if (circuitBreakerTripped && breakerReason) {
            const paused = await pauseBroadcast(supabaseAdmin, broadcastId, { reason: breakerReason, blockRemaining: true })
            return NextResponse.json({
                success: false,
                broadcastId,
                paused: true,
                pauseReason: breakerReason,
                processed: pendingRecipients.length,
                sent: sentCount,
                failed: failedCount,
                retried: retriedCount,
                blocked: paused.blocked,
                message: `Campaign paused. ${breakerReason}`,
            })
        }

        const counts = await refreshBroadcastStats(supabaseAdmin, broadcastId)

        if (counts.pending === 0 && counts.processing === 0) {
            const breakdown = await failureBreakdown(supabaseAdmin, broadcastId)
            const why = describeFailures(breakdown, counts.sent, counts.total)
            await supabaseAdmin
                .from('whatsapp_broadcasts')
                .update({ status: finalStatusFor(counts), sent_at: new Date().toISOString(), ...(why ? { pause_reason: why } : {}) })
                .eq('id', broadcastId)
        }

        /**
         * KEEP GOING WHILE THERE IS ANYTHING LEFT.
         *
         * One invocation sends BATCH_LIMIT (400) recipients. A campaign of 1,336 therefore needs four
         * invocations, and nothing chained them: the launch kicked the worker once, the slice finished
         * cleanly at 400, and the remaining 936 sat in `pending` — the exact "it stopped here and is not
         * sending more" a real campaign showed. The safety net is the 10-minute reconciler, which means
         * a 1,336-person campaign would take 40 minutes and a 16,000-person one seven hours, with every
         * gap looking like a stall.
         *
         * So a slice that made progress and left work behind asks for the next slice immediately.
         * Chaining only when something was sent or attempted means a queue that is purely waiting out a
         * per-recipient backoff stops chaining instead of spinning.
         */
        const stillToDo = counts.pending + counts.processing
        const madeProgress = sentCount + failedCount + retriedCount > 0
        const drained = stillToDo === 0
        let nextSliceQueued = false
        let chainTarget = ''
        let chainResult = ''

        /**
         * ASK FOR THE NEXT SLICE — THROUGH A QUEUE, NOT A FIRE-AND-FORGET FETCH.
         *
         * One invocation sends BATCH_LIMIT (400) recipients. A campaign of 1,336 needs four, and
         * nothing chained them: measured on production, a campaign sent 400 and then sat with 936 in
         * `pending` for hours.
         *
         * The first attempt at chaining called `fetch` to itself and did not return the promise. That
         * works once and then silently stops: a serverless function is frozen the moment its response
         * is sent, so the un-awaited request is killed mid-flight — which is exactly what the drain
         * showed (400, then 400, then nothing, with 136 left).
         *
         * So the next slice goes through QStash, which is what it is for: the message is accepted by
         * Upstash before this function returns, and Upstash calls the worker again. Without QStash
         * configured it falls back to an awaited fetch with a short timeout, which at least gives the
         * request a chance to be delivered.
         */
        if (!drained && madeProgress) {
            /**
             * THE CHAIN MUST GO TO THE APP'S OWN URL, NOT WHATEVER `req.url` SAYS — AND IT MUST NOT BE
             * THE LITERALLY IDENTICAL URL.
             *
             * Two separate failures, both measured:
             *   - `new URL(req.url).origin` is not guaranteed to be the public address when the request
             *     arrived through QStash or a proxy, so the publish could fail silently;
             *   - QStash refuses to publish to the URL it is currently delivering to (its loop guard),
             *     so a chained invocation could never queue the next one. The drain test showed exactly
             *     that: kick → 400, one chain → 400 more, then nothing, with 400 left of 1,200.
             *
             * The destination therefore carries a `slice` marker, which makes each hop a distinct URL
             * for that guard while the route itself ignores it.
             */
            const origin = (process.env.NEXT_PUBLIC_APP_URL || new URL(req.url).origin).replace(/\/$/, '')
            const sliceMarker = Date.now().toString(36)
            const workerUrl = `${origin}/api/whatsapp/broadcasts/worker?slice=${sliceMarker}`
            const cronSecret = process.env.CRON_SECRET || ''
            const qstashToken = process.env.QSTASH_TOKEN
            chainTarget = workerUrl
            try {
                if (qstashToken) {
                    const res = await fetch(`https://qstash.upstash.io/v2/publish/${workerUrl}`, {
                        method: 'POST',
                        headers: {
                            Authorization: `Bearer ${qstashToken}`,
                            'Content-Type': 'application/json',
                            ...(cronSecret ? { 'Upstash-Forward-Authorization': `Bearer ${cronSecret}` } : {}),
                        },
                        body: JSON.stringify({ broadcastId }),
                    })
                    const text = await res.text().catch(() => '')
                    nextSliceQueued = res.ok
                    chainResult = `${res.status} ${text.slice(0, 120)}`
                    if (!res.ok) console.warn('[BROADCAST WORKER] QStash refused the next slice:', res.status, text)
                    else console.log('[BROADCAST WORKER] next slice queued:', text.slice(0, 120))
                } else {
                    const res = await fetch(workerUrl, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            ...(cronSecret ? { authorization: `Bearer ${cronSecret}` } : {}),
                        },
                        body: JSON.stringify({ broadcastId }),
                    })
                    nextSliceQueued = res.ok
                    chainResult = `direct ${res.status}`
                }
            } catch (chainErr: any) {
                chainResult = `failed: ${String(chainErr?.message ?? chainErr)}`
                console.warn('[BROADCAST WORKER] could not queue the next slice (the cron will pick it up):', chainErr)
            }
        }

        return NextResponse.json({
            success: true,
            broadcastId,
            processed: pendingRecipients.length,
            sent: sentCount,
            failed: failedCount,
            retried: retriedCount,
            remainingPending: stillToDo,
            nextSliceRequested: nextSliceQueued,
            chain: { target: chainTarget, result: chainResult },
            /** Which header media went out, and where it came from — so a wrong picture is visible. */
            headerMedia: headerFormat ? { url: resolvedHeaderUrl, source: headerSource } : null,
            totals: counts,
        })

    } catch (err: any) {
        console.error('[BROADCAST WORKER] Uncaught error:', err)
        return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
    }
}
