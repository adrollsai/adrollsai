import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient } from '@supabase/supabase-js'
import { triggerOutboundCall } from '@/utils/voice-helper'

// Bypasses static build cache for Vercel deployment
export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'
export const revalidate = 0
export const maxDuration = 300 // Allow enough execution time for call dispatch

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: { persistSession: false }
  }
)

export async function POST(request: Request) {
  try {
    // Security check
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
    const { id: leadId } = body

    if (!leadId) {
      return NextResponse.json({ error: 'Missing parameter: id' }, { status: 400 })
    }

    console.log(`[Voice Caller Worker] Triggering call for lead ID: ${leadId}...`)

    // A. Fetch lead details
    const { data: lead, error: dbError } = await supabaseAdmin
      .from('leads')
      .select('id, user_id, name, phone, voice_call_status, pipeline_stage')
      .eq('id', leadId)
      .maybeSingle()

    if (dbError) throw dbError
    if (!lead) {
      return NextResponse.json({ error: 'Lead not found' }, { status: 404 })
    }

    // Double check constraints (so we don't call if pipeline_stage became Won/Booked in the meantime)
    if (lead.voice_call_status === 'calling' || ['Won', 'Appointment booked'].includes(lead.pipeline_stage || '')) {
      console.log(`[Voice Caller Worker] Lead ${leadId} call constraints not met. Status: ${lead.voice_call_status}, Stage: ${lead.pipeline_stage}. Skipping.`)
      return NextResponse.json({ success: true, message: 'Skipped call due to stage or status constraints.' })
    }

    // B. Initiate Call
    // Clear scheduled time first so we don't double call
    await supabaseAdmin
      .from('leads')
      .update({ voice_call_scheduled_at: null })
      .eq('id', lead.id)

    const result = await triggerOutboundCall(supabaseAdmin, lead.id, lead.user_id, true)
    
    if (result.scheduled) {
      console.log(`[Voice Caller Worker] Call for lead ${lead.id} scheduled for ${result.scheduledTime?.toISOString()} (outside business hours or queued).`)
      return NextResponse.json({ success: true, scheduled: true, scheduledTime: result.scheduledTime })
    }

    if (!result.success) {
      console.error(`[Voice Caller Worker] Call failed to initiate for lead ${lead.id}:`, result.error)
      // Mark call as failed in DB only if it wasn't intentionally skipped for international
      if (!result.error?.startsWith('NON_INDIAN_NUMBER')) {
        await supabaseAdmin
          .from('leads')
          .update({ voice_call_status: 'failed' })
          .eq('id', lead.id)
      }
      
      return NextResponse.json({ error: result.error || 'Outbound call failed to initiate' }, { status: 500 })
    }

    console.log(`[Voice Caller Worker] Call successfully initiated for lead ${lead.id}. SID: ${result.callSid}`)
    return NextResponse.json({ success: true, callSid: result.callSid })

  } catch (error: any) {
    console.error('[Voice Caller Worker] Execution failed:', error)
    return NextResponse.json({ error: error.message || 'Worker execution failed' }, { status: 500 })
  }
}
