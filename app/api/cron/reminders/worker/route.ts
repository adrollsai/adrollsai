import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient } from '@supabase/supabase-js'
import { sendPushNotification } from '@/utils/notification-helper'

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

export async function POST(request: Request) {
  try {
    // 1. Security check
    const authHeader = request.headers.get('authorization')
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

    const body = await request.json()
    const { id: leadId, type: reminderType } = body

    if (!leadId || !reminderType) {
      return NextResponse.json({ error: 'Missing parameter: id, type' }, { status: 400 })
    }

    console.log(`[Reminders Worker] Processing ${reminderType} task for lead ID: ${leadId}...`)

    // A. Handle CRM Follow-Up Push Notification
    if (reminderType === 'followup') {
      const { data: lead, error: leadErr } = await supabaseAdmin
        .from('leads')
        .select('id, user_id, assigned_to, name, phone, next_followup, custom_fields')
        .eq('id', leadId)
        .maybeSingle()

      if (leadErr) throw leadErr
      if (!lead) {
        return NextResponse.json({ error: 'Lead not found' }, { status: 404 })
      }

      if (!lead.next_followup) {
        return NextResponse.json({ message: 'Next follow-up date already cleared' })
      }

      // Send Push Notification to assigned rep AND workspace owner
      const targetUserIds = Array.from(new Set([lead.assigned_to, lead.user_id].filter(Boolean)))
      for (const targetId of targetUserIds) {
        await sendPushNotification(
          targetId,
          "Follow-Up Reminder ⏰",
          `Time to follow up with ${lead.name} ${lead.phone ? `(${lead.phone})` : ''}`,
          `/dashboard/crm/${lead.id}`, 
          "reminder"
        ).catch(err => console.error(`[Reminders Worker] Push failed for ${targetId}:`, err))
      }

      // Record that reminder was sent without erasing custom_fields or next_followup date
      let cf: any = lead.custom_fields || {}
      if (typeof cf === 'string') {
        try { cf = JSON.parse(cf) } catch (e) { cf = {} }
      }
      if (!cf || typeof cf !== 'object' || Array.isArray(cf)) cf = {}
      cf.last_followup_reminder_sent_at = new Date().toISOString()

      const { error: updateError } = await supabaseAdmin
        .from('leads')
        .update({ custom_fields: cf, updated_at: new Date().toISOString() })
        .eq('id', leadId)

      if (updateError) console.warn('[Reminders Worker] Failed to update custom_fields:', updateError)

      console.log(`[Reminders Worker] Successfully sent follow-up push alert for lead ${leadId}`)
      return NextResponse.json({ success: true })
    }

    // B. Handle 30-Minute Booking Email Reminder
    if (reminderType === 'booking_30m') {
      const { data: booking, error: bookingErr } = await supabaseAdmin
        .from('leads')
        .select('id, user_id, name, email, phone, booked_time, meet_link, booking_reminder_sent, custom_fields')
        .eq('id', leadId)
        .maybeSingle()

      if (bookingErr) throw bookingErr
      if (!booking || !booking.booked_time) {
        return NextResponse.json({ error: 'Booking details not found' }, { status: 404 })
      }

      if (booking.booking_reminder_sent) {
        console.log(`[Reminders Worker] 30m booking reminder already sent for lead ${leadId}. Skipping.`)
        return NextResponse.json({ success: true, message: 'Already sent' })
      }

      // Fetch host profile
      const { data: profile } = await supabaseAdmin
        .from('profiles')
        .select('id, email, business_name')
        .eq('id', booking.user_id)
        .maybeSingle()

      // Resolve lead email
      let leadEmail = booking.email || ""
      if (!leadEmail && booking.custom_fields) {
        try {
          const customFieldsObj = booking.custom_fields as any
          const customKeys = Object.keys(customFieldsObj)
          const emailKey = customKeys.find(k => k.toLowerCase().includes('email'))
          if (emailKey) {
            leadEmail = customFieldsObj[emailKey]
          }
        } catch (e) {
          console.warn('[Reminders Worker] Failed parsing lead email from custom_fields:', e)
        }
      }

      const { sendBookingReminderEmail } = await import('@/utils/email-helper')
      /**
       * Reminder emails are billed to the account at 2× our cost, like every other metered action — and only
       * once the provider accepted the message. Two senders here (host and lead), so the charge is a small
       * helper rather than repeated inline.
       */
      const chargeEmail = async (count: number) => {
        if (!profile?.id) return
        try {
          const { chargeEmailSends } = await import('@/lib/automation/email-billing')
          await chargeEmailSends(supabaseAdmin, String(profile.id), { count, label: 'Booking reminder' })
        } catch (billingErr: any) {
          console.warn('[Reminders Worker] Billing failed for reminder email:', billingErr?.message || billingErr)
        }
      }

      // 1. Send email to host
      if (profile?.email) {
        await sendBookingReminderEmail(
          profile.email,
          true, // isHost = true
          booking.name,
          booking.booked_time,
          booking.meet_link || '',
          profile.business_name || 'Consultation'
        )
          .then(() => chargeEmail(1))
          .catch(e => console.error('[Reminders Worker] Failed to send 30m email to host:', e))
      }

      // 2. Send email to lead
      if (leadEmail) {
        await sendBookingReminderEmail(
          leadEmail,
          false, // isHost = false
          booking.name,
          booking.booked_time,
          booking.meet_link || '',
          profile?.business_name || 'Consultation'
        )
          .then(() => chargeEmail(1))
          .catch(e => console.error('[Reminders Worker] Failed to send 30m email to lead:', e))
      }

      // Update reminder sent status on lead
      const { error: updateError } = await supabaseAdmin
        .from('leads')
        .update({ booking_reminder_sent: true })
        .eq('id', booking.id)

      if (updateError) throw updateError

      console.log(`[Reminders Worker] Successfully sent 30m booking reminders for lead ${leadId}`)
      return NextResponse.json({ success: true })
    }

    return NextResponse.json({ error: 'Invalid reminder type' }, { status: 400 })

  } catch (error: any) {
    console.error('[Reminders Worker] Execution failed:', error)
    return NextResponse.json({ error: error.message || 'Worker execution failed' }, { status: 500 })
  }
}
