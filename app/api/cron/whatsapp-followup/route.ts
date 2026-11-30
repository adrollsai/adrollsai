import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient } from '@supabase/supabase-js'
import { outboundRecipient } from '@/lib/automation/test-mode';
import { calculateLeadScore, parseCustomFields } from '@/utils/lead-scoring'
import type { ProcessResult } from '@/lib/automation/journey'
import { chooseWeeklyTemplate, weeklyCheckinPreview, type WeeklyTemplateChoice } from '@/lib/automation/weekly-broadcast'

/**
 * Which check-in template this account should send.
 *
 * Memoised per account for the run: a 16,000-lead book must not make 16,000 calls to Meta to ask the
 * same question. An account whose templates cannot be listed falls back to the generic template only if
 * we cannot establish approval at all — never to a guess.
 */
const weeklyTemplateCache = new Map<string, WeeklyTemplateChoice>()

async function weeklyTemplateFor(profile: any): Promise<WeeklyTemplateChoice> {
    const accountId = String(profile?.id ?? 'unknown')
    const cached = weeklyTemplateCache.get(accountId)
    if (cached) return cached

    let approved: string[] = []
    let listed = false
    try {
        const { listWhatsAppTemplates } = await import('@/lib/whatsapp/templates')
        const templates = await listWhatsAppTemplates(supabaseAdmin, accountId)
        listed = true
        approved = (templates || [])
            .filter((template: any) => String(template?.status || '').toUpperCase() === 'APPROVED')
            .map((template: any) => String(template?.name || ''))
    } catch (error: any) {
        console.warn(`[Weekly Followup] ${accountId}: could not list templates — ${error?.message || error}`)
    }

    const choice = listed
        ? chooseWeeklyTemplate({ industry: profile?.industry ?? null, approved })
        : {
              template: null,
              source: 'none' as const,
              reason:
                  'the approved templates could not be read, so no check-in is sent — sending a template ' +
                  'we cannot confirm is approved is how a broadcast fails silently for every lead',
          }

    weeklyTemplateCache.set(accountId, choice)
    console.log(`[Weekly Followup] ${accountId}: ${choice.source} — ${choice.reason}`)
    return choice
}

// Force dynamic execution to bypass Next.js static build cache
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'
export const revalidate = 0

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: { persistSession: false },
    global: { fetch: fetch }
  }
)

/**
 * THE WEEKLY CHECK-IN IS OFF BY DEFAULT. NOT ON BY ACCIDENT.
 *
 * This drip messages real customers from each tenant's own WhatsApp number and
 * bills it to their Meta account. It went live for every account at once, which
 * meant nobody had chosen to run it — and when it misfired, the owner's own
 * number received four identical templates in one minute.
 *
 * So it is now opt-in twice over:
 *   WEEKLY_CHECKIN_ENABLED=true   — the whole platform switch, default OFF
 *   WEEKLY_CHECKIN_ACCOUNTS=id,id — optional allowlist; empty means "every account
 *                                   once the switch is on"
 *
 * Turning it on is a deliberate act with an owner's name on it, not a default
 * that arrives with a deploy.
 */
function weeklyCheckinEnabled(): boolean {
    const raw = String(process.env.WEEKLY_CHECKIN_ENABLED ?? '').replace(/^["']|["']$/g, '').trim()
    if (!raw) return false
    return /^(1|true|yes|on)$/i.test(raw)
}

function weeklyCheckinAccounts(): Set<string> {
    return new Set(
        String(process.env.WEEKLY_CHECKIN_ACCOUNTS ?? '')
            .split(',')
            .map((s) => s.replace(/^["']|["']$/g, '').trim())
            .filter(Boolean)
    )
}

export async function GET(request: Request) {
    return handleWhatsappWeeklyFollowups(request)
}

export async function POST(request: Request) {
    return handleWhatsappWeeklyFollowups(request)
}

async function handleWhatsappWeeklyFollowups(request: Request) {
    const diagnostics: any[] = []
    try {
        const url = new URL(request.url)
        const authHeader = request.headers.get('Authorization')
        const cronSecret = url.searchParams.get('cronSecret') || (authHeader ? authHeader.replace('Bearer ', '') : null)

        console.log('[WhatsApp Weekly Followup Cron] Running weekly followups scanner for qualified leads...')

// FAIL-CLOSED CRON AUTH.
        //
        // This used to be `if (process.env.CRON_SECRET && cronSecret && cronSecret !== process.env.CRON_SECRET)`,
        // which skipped the check entirely when the secret was unset AND when the caller simply carried
        // no Authorization header — so an unauthenticated GET passed even with the secret configured. On a
        // route that debits a card or messages every customer, "skipped" is the whole vulnerability.
        //
        // `cronAuthGuard` answers 503 when nothing is configured, 401 when the secret is missing or wrong,
        // and accepts both CRON_SECRET and CRON_SECRET_NEXT so a rotation does not 401 every cron job.
        {
            const denied = cronAuthGuard(request);
            if (denied) return denied as unknown as Response;
        }

        // ------------------------------------------------------------------
        // P7 LEAD JOURNEY PASS — every day, before the weekly drip below.
        //
        // The journey's own steps (first reply / T+1h / T+1d) are due once each
        // and are claimed inside the engine, so this cron firing twice in a
        // minute still sends once. Opt-out and handoff are re-read before every
        // send, so a lead who said "stop" is never messaged again — and a step
        // that policy refuses is recorded as blocked with its reason rather than
        // disappearing.
        //
        // Deliberately the SAME cron and the same table as nothing else: there is
        // no second queue to keep in sync.
        // ------------------------------------------------------------------
        let journeyResult: ProcessResult | null = null
        try {
            const { sendDueJourneySteps } = await import('@/lib/automation/journey-store')
            journeyResult = await sendDueJourneySteps(supabaseAdmin, { limit: 50 })
            if (journeyResult.checked > 0) {
                console.log(
                    `[Lead Journey] due=${journeyResult.checked} sent=${journeyResult.sent} ` +
                    `blocked=${journeyResult.blocked} cancelled=${journeyResult.cancelled}`
                )
                for (const action of journeyResult.actions || []) {
                    if (action.action !== 'sent') {
                        console.log(`[Lead Journey] ${action.action} lead=${action.leadId} step=${action.stepId} — ${action.reason || ''}`)
                    }
                }
            }
        } catch (journeyErr) {
            const message = journeyErr instanceof Error ? journeyErr.message : String(journeyErr)
            console.warn('[Lead Journey] due-step pass failed:', message)
        }

        const isForce = url.searchParams.get('force') === 'true'
        const istNow = new Date()
        const istDay = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short' }).format(istNow)
        const isSaturday = istDay === 'Sat'
        /**
         * NINE IN THE MORNING, IN THE BUSINESS'S OWN DAY.
         *
         * The check-in is a Saturday message to real prospects, so it has a time of day, not just a day.
         * This cron fires every fifteen minutes; without an hour gate the first tick after midnight IST
         * sent it — which is how an owner received one at 00:04. A message that lands at 9am reads like
         * a business starting its weekend; one at midnight reads like a system malfunction.
         */
        const istHour = Number(
            new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', hour12: false }).format(istNow),
        )
        const WEEKLY_SEND_HOUR_IST = Number(process.env.WEEKLY_CHECKIN_HOUR_IST || 9)

        if (!isSaturday && !isForce) {
            console.log(`[WhatsApp Weekly Followup Cron] Today is ${istDay} (Not Saturday). Weekly followups run strictly on Saturdays. Skipping.`)
            return NextResponse.json({
                success: true,
                message: `Today is ${istDay}. Weekly followups are scheduled strictly for Saturdays.`,
                isSaturday: false,
                journey: journeyResult
            })
        }

        if (!isForce && istHour !== WEEKLY_SEND_HOUR_IST) {
            console.log(
                `[WhatsApp Weekly Followup Cron] It is ${String(istHour).padStart(2, '0')}:xx IST — the check-in goes out at ` +
                    `${String(WEEKLY_SEND_HOUR_IST).padStart(2, '0')}:00 IST. Skipping this tick.`,
            )
            return NextResponse.json({
                success: true,
                message: `Waiting for ${WEEKLY_SEND_HOUR_IST}:00 IST (now ${istHour}:xx IST).`,
                skipped: 'wrong_hour',
                journey: journeyResult,
            })
        }

        /**
         * STOP BEFORE SCANNING. Checked here, before a single lead is read, so a
         * switched-off drip costs one branch and cannot touch the database at all.
         */
        const weeklyOn = weeklyCheckinEnabled()
        const allowlist = weeklyCheckinAccounts()
        if (!weeklyOn) {
            console.log('[WhatsApp Weekly Followup Cron] WEEKLY_CHECKIN_ENABLED is not true — the weekly check-in drip is switched off. Nothing sent.')
            return NextResponse.json({
                success: true,
                message: 'Weekly check-in drip is switched off (WEEKLY_CHECKIN_ENABLED is not true). Nothing was sent.',
                weeklyCheckinEnabled: false,
                journey: journeyResult
            })
        }

        const now = Date.now()
        const SIX_DAYS_MS = 6 * 24 * 60 * 60 * 1000 // Minimum 6 days spacing to prevent duplicate Saturday dispatches

        /**
         * ONGOING LEADS ONLY — NOT FRESH, NOT LOST.
         *
         * The check-in is a re-engagement message: "here is what we have been working on". It only makes
         * sense to somebody already in the pipeline. A lead that arrived three hours ago has not been
         * touched yet, and messaging them a week-one check-in before anyone has spoken to them is the
         * fastest way to look automated. A closed/lost lead has said no, twice.
         *
         * So the audience is the middle: anything with a stage that is neither a FRESH stage (nobody has
         * worked it yet) nor a CLOSED/LOST stage. Both lists are checked here AND on each row below,
         * because `pipeline_stage` can be null while `status` carries the same information.
         */
        const FRESH_STAGES = ['New', 'New Lead', 'Fresh', 'Unassigned', 'Enquiry'];
        const CLOSED_STAGES = [
            'Won', 'Deal/Token', 'Deal / Token Paid', 'Lost', 'Lost/NI', 'Not Interested',
            'Dealer', 'Already Purchased', 'Unqualified',
        ];

        // 1. Fetch leads across all accounts, excluding the fresh and the closed
        const { data: leads, error: leadsErr } = await supabaseAdmin
            .from('leads')
            .select('id, user_id, name, phone, email, booked_time, pipeline_stage, status, custom_fields, created_at')
            .not('phone', 'is', null)
            .is('booked_time', null)
            .not('pipeline_stage', 'in', `("${CLOSED_STAGES.join('", "')}")`)
            .not('pipeline_stage', 'in', `("${FRESH_STAGES.join('", "')}")`)
            .not('status', 'in', `("${FRESH_STAGES.join('", "')}")`)
            .order('created_at', { ascending: false })
            .limit(500)

        if (leadsErr) throw leadsErr

        if (!leads || leads.length === 0) {
            return NextResponse.json({ success: true, message: 'No leads found to scan.', journey: journeyResult })
        }

        let sentCount = 0
        let skippedCount = 0

        // One check-in per HUMAN per run, keyed on account + phone rather than lead id.
        const sentPhonesThisRun = new Set<string>()

        const profileCache = new Map<string, any>()

        for (const lead of leads) {
            try {
                const cf = parseCustomFields(lead.custom_fields)

                // Check opt-out or explicit non-interest
                const isLostOrNotInterested = 
                    cf.opt_out || 
                    cf.unsubscribed_at || 
                    lead.status === 'not_interested' || 
                    lead.status === 'lost' ||
                    lead.pipeline_stage === 'Lost' ||
                    lead.pipeline_stage === 'Lost/NI' ||
                    lead.pipeline_stage === 'Not Interested'

                if (isLostOrNotInterested) {
                    skippedCount++
                    continue
                }

                /**
                 * THE ROW-LEVEL HALF OF "ONGOING ONLY".
                 *
                 * The query already excludes the fresh and closed stages, but `pipeline_stage` is null on
                 * plenty of rows while `status` carries the stage, and a stage can be spelled differently
                 * per tenant ("new lead" / "New Lead"). Deciding it again here costs nothing and is the
                 * difference between a re-engagement message and messaging a stranger who filled a form
                 * an hour ago.
                 */
                const stageOf = String(lead.pipeline_stage || lead.status || '').trim().toLowerCase()
                if (!stageOf) {
                    skippedCount++
                    continue
                }
                if (FRESH_STAGES.some((s) => s.toLowerCase() === stageOf)) {
                    skippedCount++
                    continue
                }
                if (CLOSED_STAGES.some((s) => s.toLowerCase() === stageOf)) {
                    skippedCount++
                    continue
                }

                // P7: a lead that is on its own journey is messaged by the journey
                // (first reply / T+1h / T+1d), not by this weekly drip. Without
                // this guard one lead would have two automated schedules.
                if (cf.journey_started_at) {
                    skippedCount++
                    continue
                }

                // Check weekly interval (Must be at least 6 days since last weekly followup)
                const lastWeeklyFollowup = cf.last_weekly_followup_at ? new Date(cf.last_weekly_followup_at).getTime() : 0
                const createdTime = new Date(lead.created_at).getTime()
                
                // If never followed up, wait at least 24h after lead creation before starting the weekly drip
                if (!lastWeeklyFollowup) {
                    if (now - createdTime < 24 * 60 * 60 * 1000) {
                        skippedCount++
                        continue
                    }
                } else if (now - lastWeeklyFollowup < SIX_DAYS_MS) {
                    skippedCount++
                    continue
                }

                // Fetch owner profile
                let profile = profileCache.get(lead.user_id)
                if (!profile) {
                    const { data: fetchedProfile } = await supabaseAdmin
                        .from('profiles')
                        .select('id, business_name, email, industry, custom_domain, whatsapp_access_token, whatsapp_phone_number_id, facebook_token')
                        .eq('id', lead.user_id)
                        .maybeSingle()
                    if (fetchedProfile) {
                        profile = fetchedProfile
                        profileCache.set(lead.user_id, fetchedProfile)
                    }
                }

                if (!profile) {
                    skippedCount++
                    continue
                }

                // Strictly ensure Nobogent SaaS internal test accounts do not blast automated prospect messages
                const isNobogentSaaS = 
                    lead.user_id === 'bc63c065-9bcc-4793-bedc-f0960406425b' ||
                    lead.user_id === '91553adf-20b5-4c4c-9614-6b6f89fd0bfd' ||
                    lead.user_id === 'b1645a6d-4b73-41ef-a197-8247d0168905' ||
                    (profile.email || '').toLowerCase().includes('nobogent') || 
                    (profile.email || '').toLowerCase() === 'rchopra489@gmail.com' ||
                    (profile.business_name || '').toLowerCase().includes('nobogent') ||
                    (profile.business_name || '').toLowerCase().includes('adrolls')
                if (isNobogentSaaS) {
                    skippedCount++
                    continue
                }

                // MUST be the tenant's own WhatsApp Business credentials.
                // This used to fall back to `facebook_token` and then to
                // DEV_WHATSAPP_ACCESS_TOKEN / DEV_WHATSAPP_PHONE_ID, both of
                // which are configured — so a tenant who had never connected
                // WhatsApp still had their leads messaged, from Nobogent's own
                // number, on Nobogent's Meta bill.
                const waToken = profile.whatsapp_access_token
                const waPhoneId = profile.whatsapp_phone_number_id

                if (!waToken || !waPhoneId) {
                    skippedCount++
                    continue
                }

                const cleanPhone = (outboundRecipient(lead.phone) || '').replace(/\D/g, '')
                if (cleanPhone.length < 10) {
                    skippedCount++
                    continue
                }

                const businessName = profile.business_name || 'our team'
                const leadName = (lead.name && !lead.name.startsWith('+') && lead.name !== 'Customer') ? lead.name : 'there'
                
                // Business-initiated weekly re-engagement MUST be a template.
                // The previous interactive message is rejected by Meta outside
                // the 24h service window (131047), so it could only ever reach
                // a lead who had already replied within the last day — i.e.
                // essentially nobody.
                //
                /**
                 * WHICH TEMPLATE, FOR WHICH INDUSTRY.
                 *
                 * Buttons live inside an approved template — Meta approves the words — so tailoring the
                 * check-in per industry means choosing a different APPROVED template, not rewording one.
                 * A real-estate account with a property check-in approved gets "View Properties";
                 * everyone else gets the variable-free generic one; and if neither is approved we do not
                 * send at all, because Meta rejects an unknown name and the owner would be left thinking
                 * the broadcast ran.
                 */
                const weekly = await weeklyTemplateFor(profile)
                if (!weekly.template) {
                    console.warn(`[Weekly Followup] ${lead.user_id}: ${weekly.reason}`)
                    skippedCount++
                    continue
                }

                // Per-account allowlist, when one is configured.
                if (allowlist.size > 0 && !allowlist.has(String(lead.user_id))) {
                    skippedCount++
                    continue
                }

                // ── SPEND GATES RUN BEFORE THE MONEY LEAVES ───────────────────────────
                //
                // The Meta POST used to happen ABOVE this check. The message was therefore
                // already delivered and already billed before the daily cap got an opinion —
                // the cap only decided whether we *recorded* it. A cap that runs after the
                // send is a receipt, not a brake.
                try {
                  const { canSpend } = await import('@/lib/automation/ceo')
                  const cap = await canSpend(supabaseAdmin, lead.user_id, 'message', 0, 1)
                  if (!cap.allowed) {
                    console.log(
                      '[Weekly Followup] daily message cap reached for ' + lead.user_id +
                      ' (' + (cap.reason || 'cap') + ' ' + cap.used + '/' + cap.cap + ')'
                    )
                    skippedCount++
                    continue
                  }
                } catch {}

                /**
                 * ONE CHECK-IN PER PERSON, NOT PER LEAD ROW.
                 *
                 * Found on a live account: the owner's own number existed as FORTY separate
                 * lead rows — the same human arriving through several Meta forms over a year —
                 * and four of them fell due in the same run. Four identical WhatsApp templates
                 * to one phone, inside one minute, on one bill.
                 *
                 * The six-day timer lives on the LEAD, so per-lead deduplication could never
                 * have caught this: every row was individually correct.
                 */
                const phoneKey = `${lead.user_id}:${cleanPhone}`
                if (sentPhonesThisRun.has(phoneKey)) {
                    console.log(`[Weekly Followup] …${cleanPhone} already messaged in this run — not sending a duplicate.`)
                    skippedCount++
                    continue
                }

                /**
                 * CLAIM FIRST, THEN SEND.
                 *
                 * The stamp is the only thing stopping the next run from repeating this
                 * message, and this cron fires every fifteen minutes. Written after the send,
                 * a slow request, a retry or two overlapping invocations all stamp late and all
                 * send. So the claim is written BEFORE the fetch and rolled back if it fails.
                 */
                const previousStamp = cf.last_weekly_followup_at || null
                const previousCount = Number(cf.weekly_followup_count || 0)
                const updatedCount = previousCount + 1
                cf.last_weekly_followup_at = new Date().toISOString()
                cf.weekly_followup_count = updatedCount

                const claim = await supabaseAdmin
                    .from('leads')
                    .update({ custom_fields: cf })
                    .eq('id', lead.id)

                if (claim.error) {
                    console.warn(`[Weekly Followup] could not claim lead ${lead.id} — not sending: ${claim.error.message}`)
                    skippedCount++
                    continue
                }
                sentPhonesThisRun.add(phoneKey)

                const metaUrl = `https://graph.facebook.com/v20.0/${waPhoneId}/messages`
                const payload = {
                    messaging_product: 'whatsapp',
                    recipient_type: 'individual',
                    to: cleanPhone,
                    type: 'template',
                    template: {
                        name: weekly.template,
                        language: { code: 'en_US' }
                    }
                }

                // Rendered copy for our own chat/inbox log — what the customer actually receives.
                const promptText = weeklyCheckinPreview(weekly.template)

                const sendRes = await fetch(metaUrl, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${waToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(payload)
                })

                if (sendRes.ok) {
                    sentCount++

                    // Ledger for the message cap.
                    try {
                      const { recordSpend } = await import('@/lib/automation/ceo')
                      await recordSpend(supabaseAdmin, lead.user_id, 'message', 0, 1)
                    } catch {}

                    // Find or create chat
                    let { data: chat } = await supabaseAdmin
                        .from('whatsapp_chats')
                        .select('id')
                        .eq('user_id', lead.user_id)
                        .eq('recipient_phone', cleanPhone)
                        .maybeSingle()

                    if (!chat) {
                        const { data: newChat } = await supabaseAdmin
                            .from('whatsapp_chats')
                            .insert({
                                user_id: lead.user_id,
                                recipient_phone: cleanPhone,
                                recipient_name: lead.name || null,
                                lead_id: lead.id,
                                last_message_text: promptText,
                                unread_count: 0
                            })
                            .select('id')
                            .single()
                        chat = newChat
                    }

                    if (chat) {
                        await supabaseAdmin.from('whatsapp_messages').insert({
                            chat_id: chat.id,
                            direction: 'outbound',
                            message_text: `${promptText} [Buttons: View properties | Talk to an expert | Book an appointment]`
                        })

                        await supabaseAdmin.from('whatsapp_chats').update({
                            last_message_text: promptText,
                            updated_at: new Date().toISOString()
                        }).eq('id', chat.id)
                    }

                    // Log in lead_history
                    await supabaseAdmin.from('lead_history').insert({
                        lead_id: lead.id,
                        action_type: 'FOLLOW_UP',
                        description: `📨 Sent Weekly Real Estate Follow-up #${updatedCount} via WhatsApp.`,
                        created_at: new Date().toISOString()
                    })

                    diagnostics.push({ leadId: lead.id, phone: cleanPhone, status: 'sent', weeklyFollowupCount: updatedCount })
                } else {
                    // RELEASE THE CLAIM. A transient Meta failure must not freeze this lead
                    // out of the drip for six days, so the stamp goes back to what it was.
                    cf.last_weekly_followup_at = previousStamp
                    cf.weekly_followup_count = previousCount
                    sentPhonesThisRun.delete(phoneKey)
                    try {
                        await supabaseAdmin
                            .from('leads')
                            .update({ custom_fields: cf })
                            .eq('id', lead.id)
                    } catch {}

                    const errJson = await sendRes.json().catch(() => ({}))
                    console.error(`[WhatsApp Weekly Followup] Send failed for lead ${lead.id}:`, errJson)
                    diagnostics.push({ leadId: lead.id, phone: cleanPhone, status: 'failed', error: errJson })
                }
            } catch (leadErr: any) {
                console.error(`[WhatsApp Weekly Followup] Error processing lead ${lead.id}:`, leadErr.message)
            }
        }

        return NextResponse.json({
            success: true,
            scannedCount: leads.length,
            sentCount,
            skippedCount,
            journey: journeyResult,
            diagnostics
        })
    } catch (err: any) {
        console.error('[WhatsApp Weekly Followup Cron Fatal Error]:', err)
        return NextResponse.json({ error: err.message }, { status: 500 })
    }
}
