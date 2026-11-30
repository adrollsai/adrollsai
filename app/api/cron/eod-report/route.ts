import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient } from '@supabase/supabase-js'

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
  return handleEodReportDispatcher(request)
}

export async function POST(request: Request) {
  return handleEodReportDispatcher(request)
}

async function handleEodReportDispatcher(request: Request) {
  try {
    const url = new URL(request.url)
    const authHeader = request.headers.get('Authorization')
    const cronSecret = url.searchParams.get('cronSecret') || (authHeader ? authHeader.replace('Bearer ', '') : null)

    console.log('[EOD Report Dispatcher] Triggered...')

    // Verify CRON_SECRET if passed in query param or Authorization header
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

    // Fetch all main profiles with active email or phone numbers (ignore agent roles)
    const { data: profiles, error: profileError } = await supabaseAdmin
      .from('profiles')
      .select('id, email, whatsapp_personal_number, contact_number, enable_eod_report, role')
      .neq('role', 'agent')

    if (profileError) throw profileError

    // Filter profiles that haven't explicitly disabled the EOD report
    const activeProfiles = profiles?.filter(p => (p.email || p.whatsapp_personal_number || p.contact_number) && p.enable_eod_report !== false) || []

    if (activeProfiles.length === 0) {
      return NextResponse.json({ success: true, processedCount: 0, message: 'No profiles scheduled for EOD report.' })
    }

    console.log(`[EOD Report Dispatcher] Queueing reports for ${activeProfiles.length} profiles...`)

    const workerUrl = `${url.origin}/api/cron/eod-report/worker`
    const qstashToken = process.env.QSTASH_TOKEN

    if (!qstashToken) {
      console.warn('[EOD Report Dispatcher] QSTASH_TOKEN not configured. Processing profiles inline/locally...')
      const inlineResults = []
      for (const prof of activeProfiles) {
        try {
          const res = await fetch(workerUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${process.env.CRON_SECRET || ''}`
            },
            body: JSON.stringify({ id: prof.id })
          })
          inlineResults.push({ id: prof.id, status: res.status })
        } catch (err: any) {
          console.error(`[EOD Report Dispatcher] Inline dispatch error for ${prof.id}:`, err.message)
        }
      }
      return NextResponse.json({ success: true, processedCount: inlineResults.length, inline: true })
    }
    const publishPromises = activeProfiles.map(async (prof) => {
      const qstashPublishUrl = `https://qstash.upstash.io/v2/publish/${workerUrl}`;
      
      const res = await fetch(qstashPublishUrl, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${qstashToken}`,
          'Content-Type': 'application/json',
          'Upstash-Forward-Authorization': `Bearer ${process.env.CRON_SECRET || ''}`
        },
        body: JSON.stringify({ id: prof.id })
      });

      if (!res.ok) {
        const errText = await res.text();
        console.error(`[EOD Report Dispatcher] Failed to queue profile ${prof.id}:`, errText);
      }
    });

    await Promise.all(publishPromises);
    console.log(`[EOD Report Dispatcher] Successfully queued ${activeProfiles.length} tasks in QStash.`);

    return NextResponse.json({ success: true, queuedCount: activeProfiles.length })
  } catch (error: any) {
    console.error('[EOD Report Dispatcher] Fatal Error:', error)
    return NextResponse.json({ error: error.message || 'Internal server error' }, { status: 500 })
  }
}
