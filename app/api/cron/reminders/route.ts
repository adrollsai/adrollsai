import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient } from '@supabase/supabase-js'
import { sendPushNotification } from '@/utils/notification-helper'
import { parseCustomFields } from '@/utils/lead-scoring'

// Force dynamic execution to bypass Vercel static build cache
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

export async function GET(request: Request) {
  try {
    const url = new URL(request.url)
    const authHeader = request.headers.get('Authorization')
    const cronSecret = url.searchParams.get('cronSecret') || (authHeader ? authHeader.replace('Bearer ', '') : null)

    console.log('[Reminders Dispatcher] Running reminders check...')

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

    const nowUtcString = new Date().toISOString()
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    const now = new Date()
    const targetTime = new Date(now.getTime() + 35 * 60 * 1000) // 35 minutes from now

    // 1. Fetch leads due for CRM follow-up alert (within recent 2-hour window)
    const { data: leadsToRemind, error: followupErr } = await supabaseAdmin
      .from('leads')
      .select('id, user_id, assigned_to, name, phone, next_followup')
      .not('next_followup', 'is', null)
      .gte('next_followup', twoHoursAgo)
      .lte('next_followup', nowUtcString)

    if (followupErr) throw followupErr

    // 2. Fetch leads due for 30-minute booking email
    const { data: bookingsToRemind, error: bookingErr } = await supabaseAdmin
      .from('leads')
      .select('id')
      .not('booked_time', 'is', null)
      .eq('booking_reminder_sent', false)
      .gte('booked_time', now.toISOString())
      .lte('booked_time', targetTime.toISOString())

    if (bookingErr) throw bookingErr

    // 3. Fetch leads due for Automated Voice Calling (WhatsApp Qualification Drop-Offs & Retries)
    const { data: voiceLeadsToCall, error: voiceErr } = await supabaseAdmin
      .from('leads')
      .select('id, user_id, name, phone, campaign_id, custom_fields, voice_call_status, voice_call_scheduled_at, calling_enabled')
      .not('voice_call_scheduled_at', 'is', null)
      .lte('voice_call_scheduled_at', nowUtcString)
      .neq('voice_call_status', 'calling')
      .neq('voice_call_status', 'failed')
      .neq('voice_call_status', 'completed')
      .neq('voice_call_status', 'qualified_via_whatsapp')
      .neq('calling_enabled', false)
      .limit(10)

    if (voiceErr) console.warn('[Reminders Dispatcher] Error querying voiceLeadsToCall:', voiceErr)

    if ((!leadsToRemind || leadsToRemind.length === 0) && (!bookingsToRemind || bookingsToRemind.length === 0) && (!voiceLeadsToCall || voiceLeadsToCall.length === 0)) {
      return NextResponse.json({ success: true, message: 'No reminders or calls due at this time.' })
    }

    // Process due followup push notifications directly
    const processedIds: string[] = []
    if (leadsToRemind && leadsToRemind.length > 0) {
      // Track leads due for notification (DO NOT clear next_followup as that erases CRM follow-up dates & breaks overdue filters!)

      // Gather all user IDs to resolve profiles (agent names and parent/agency admin IDs)
      const userIdsToFetch = new Set<string>()
      leadsToRemind.forEach(l => {
        if (l.assigned_to) userIdsToFetch.add(l.assigned_to)
        if (l.user_id) userIdsToFetch.add(l.user_id)
      })

      const profileMap = new Map<string, any>()
      if (userIdsToFetch.size > 0) {
        const { data: profs } = await supabaseAdmin
          .from('profiles')
          .select('id, full_name, business_name, email, parent_id, agency_id')
          .in('id', Array.from(userIdsToFetch))
        
        profs?.forEach(p => profileMap.set(p.id, p))
      }

      // Check recent notifications sent in the last 12 hours to prevent duplicate alerts
      const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString()
      const { data: recentNotifs } = await supabaseAdmin
        .from('notifications')
        .select('user_id, action_link')
        .gte('created_at', twelveHoursAgo)

      const recentNotifSet = new Set<string>()
      recentNotifs?.forEach(n => {
        if (n.user_id && n.action_link) {
          recentNotifSet.add(`${n.user_id}:${n.action_link}`)
        }
      })

      for (const lead of leadsToRemind) {
        const leadLink = `/dashboard/crm/${lead.id}`
        const directTargetId = lead.assigned_to || lead.user_id
        const directProfile = directTargetId ? profileMap.get(directTargetId) : null
        const agentName = directProfile?.full_name || directProfile?.business_name || (directProfile?.email ? directProfile.email.split('@')[0] : 'Agent')
        
        // 1. Notify direct assignee/owner (if not already alerted recently)
        if (directTargetId && !recentNotifSet.has(`${directTargetId}:${leadLink}`)) {
          await sendPushNotification(
            directTargetId,
            "Follow-Up Reminder ⏰",
            `Time to follow up with ${lead.name || 'Lead'} ${lead.phone ? `(${lead.phone})` : ''}`,
            leadLink,
            "reminder"
          ).catch((err: any) => console.error('[Reminders Dispatcher Push Error (Agent)]:', err))
          recentNotifSet.add(`${directTargetId}:${leadLink}`)
        }

        // 2. Notify workspace admin / parent if direct assignee is an agent (if not already alerted recently)
        const adminId = directProfile?.parent_id || directProfile?.agency_id || (lead.user_id !== directTargetId ? lead.user_id : null)
        if (adminId && adminId !== directTargetId && !recentNotifSet.has(`${adminId}:${leadLink}`)) {
          await sendPushNotification(
            adminId,
            `Agent Follow-Up Reminder ⏰ (${agentName})`,
            `Follow-up scheduled for ${agentName} with ${lead.name || 'Lead'} ${lead.phone ? `(${lead.phone})` : ''}`,
            leadLink,
            "reminder"
          ).catch((err: any) => console.error('[Reminders Dispatcher Push Error (Admin)]:', err))
          recentNotifSet.add(`${adminId}:${leadLink}`)
        }

        processedIds.push(lead.id)
      }
    }

    // 2. Dispatch Automated Outbound Calls for WhatsApp qualification drop-offs & scheduled retries
    let voiceDispatchedCount = 0
    if (voiceLeadsToCall && voiceLeadsToCall.length > 0) {
      const { isWithinCallingWindow } = await import('@/utils/calling-window')
      if (!isWithinCallingWindow('Asia/Kolkata')) {
        console.log('[Reminders Cron] Outside calling window (9 AM - 7 PM IST). Skipping voice call reminders.')
      } else {
        const { triggerOutboundCall } = await import('@/utils/voice-helper')

        // Atomically claim BEFORE dialling.
        // This cron runs every 10 minutes and /api/cron/voice-caller runs every
        // 5, so both used to see the same due lead and dial it twice. The
        // previous "clear scheduled_at first" was a non-atomic read-then-write.
        // claim_calls() takes a 10-minute lease and is the single point of
        // serialisation for every dialer in the system.
        const candidateIds = voiceLeadsToCall.map((l) => l.id)
        const { data: claimed, error: claimErr } = await supabaseAdmin
          .rpc('claim_calls', { p_ids: candidateIds })

        if (claimErr) {
          console.warn('[Reminders Cron] claim_calls failed:', claimErr.message)
        }

        const claimedIds = new Set<string>((claimed || []).map((c: any) => c.id))
        const leadById = new Map<string, any>(voiceLeadsToCall.map((l) => [l.id, l]))

        for (const leadId of candidateIds) {
          if (!claimedIds.has(leadId)) continue // another dialer owns this lead
          const vLead: any = leadById.get(leadId)
          try {
            const cf = parseCustomFields(vLead.custom_fields)
            // If already qualified on WhatsApp in the meantime, cancel call and skip
            // Note: Meta Instant Forms (is_instant_form: true) have qualification_completed: true from form submission, but MUST still receive their scheduled AI voice call.
            if (cf?.qualification_completed && !cf?.is_instant_form) {
              await supabaseAdmin.from('leads').update({
                voice_call_scheduled_at: null,
                voice_call_status: 'qualified_via_whatsapp'
              }).eq('id', vLead.id)
              continue
            }

            // Clear scheduled_at first to prevent race condition re-dials
            await supabaseAdmin.from('leads').update({
              voice_call_scheduled_at: null
            }).eq('id', vLead.id)

            console.log(`[Reminders Cron] Triggering outbound AI call for lead ${vLead.id} (${vLead.name || vLead.phone})...`)
            const callRes = await triggerOutboundCall(supabaseAdmin, vLead.id, vLead.user_id, true, vLead.campaign_id)
            if (callRes?.success || callRes?.scheduled) {
              voiceDispatchedCount++
            }
          } catch (vErr) {
            console.error(`[Reminders Cron] Failed to trigger voice call for lead ${vLead.id}:`, vErr)
          }
        }
      }
    }

    return NextResponse.json({ success: true, processedCount: processedIds.length, voiceDispatchedCount })
  } catch (error: any) {
    console.error('[Reminders Dispatcher] Error:', error)
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 })
  }
}