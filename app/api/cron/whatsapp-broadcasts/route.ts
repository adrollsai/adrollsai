import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient as createSupabaseAdmin } from '@supabase/supabase-js'
import { describeFailures, exactCounts, failureBreakdown, finalStatusFor, refreshBroadcastStats } from '@/lib/whatsapp/broadcast-progress'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'
export const revalidate = 0
export const maxDuration = 300 // Max 5 minutes

const supabaseAdmin = createSupabaseAdmin(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
)

/**
 * How long a row may sit in `processing` before it is assumed abandoned.
 *
 * The worker claims a slice by flipping rows to `processing`; if that request dies mid-flight (a
 * timeout, a deploy, a 300-second cut) those rows belong to nobody. Nothing re-queued them: the
 * worker only claims `pending`, and the reconciler below treated "no pending rows" as "finished".
 */
const STALE_PROCESSING_MINUTES = 15

export async function GET(req: Request) {
    return handleReconciliation(req)
}

export async function POST(req: Request) {
    return handleReconciliation(req)
}

async function handleReconciliation(req: Request) {
    try {
        const url = new URL(req.url)
        const authHeader = req.headers.get('authorization')
        const cronSecret = url.searchParams.get('cronSecret') || (authHeader ? authHeader.replace('Bearer ', '') : null)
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
            const denied = cronAuthGuard(req);
            if (denied) return denied as unknown as Response;
        }

        console.log('[BROADCAST RECONCILER CRON] Checking for incomplete broadcasts...')

        // Find broadcasts that need work: already-processing ones, plus
        // scheduled ones whose time has arrived.
        //
        // Scheduled broadcasts are created with status 'pending'
        // (app/api/whatsapp/broadcasts/route.ts stores
        // `scheduledAt ? 'pending' : 'processing'`). This reconciler only ever
        // looked for 'processing', so a scheduled broadcast sat in 'pending'
        // forever while the UI had already told the user "Broadcast scheduled
        // successfully" — nothing ever sent it.
        const nowIso = new Date().toISOString()
        const { data: activeBroadcasts, error: bErr } = await supabaseAdmin
            .from('whatsapp_broadcasts')
            .select('id, user_id, title, template_name, created_at')
            .or(`status.eq.processing,and(status.eq.pending,scheduled_at.lte.${nowIso})`)
            .order('created_at', { ascending: false })
            .limit(5)

        if (bErr || !activeBroadcasts || activeBroadcasts.length === 0) {
            return NextResponse.json({
                success: true,
                message: 'No pending broadcasts require reconciliation.'
            })
        }

        const results = []

        for (const broadcast of activeBroadcasts) {
            /**
             * RECLAIM WHAT A DEAD WORKER LEFT BEHIND.
             *
             * A row claimed as `processing` by a request that then died belongs to nobody: the worker
             * only claims `pending`, so it would never be retried, and this reconciler used to count
             * only `pending` and declare the campaign finished. Both are fixed here — first the stale
             * claims go back in the queue, then the campaign is judged on what actually happened.
             */
            const staleBefore = new Date(Date.now() - STALE_PROCESSING_MINUTES * 60_000).toISOString()
            const { data: reclaimed } = await supabaseAdmin
                .from('whatsapp_broadcast_recipients')
                .update({ status: 'pending', updated_at: new Date().toISOString() })
                .eq('broadcast_id', broadcast.id)
                .eq('status', 'processing')
                .lt('updated_at', staleBefore)
                .select('id')

            const { count: pendingCount } = await supabaseAdmin
                .from('whatsapp_broadcast_recipients')
                .select('id', { count: 'exact', head: true })
                .eq('broadcast_id', broadcast.id)
                .in('status', ['pending', 'processing'])

            if (!pendingCount || pendingCount === 0) {
                /**
                 * NOTHING LEFT TO SEND — but "nothing left" is not the same as "delivered".
                 *
                 * This used to mark the campaign `sent` whenever no rows were pending, so a campaign
                 * whose every message was refused (the 131042 payment case) was filed as a success.
                 * `finalStatusFor` is the rule the worker already uses: delivered / partial / failed.
                 */
                const counts = await refreshBroadcastStats(supabaseAdmin, broadcast.id)
                // Same rule as the worker: a finished campaign records WHY it lost people, in words.
                const breakdown = await failureBreakdown(supabaseAdmin, broadcast.id)
                const why = describeFailures(breakdown, counts.sent, counts.total)
                await supabaseAdmin
                    .from('whatsapp_broadcasts')
                    .update({ status: finalStatusFor(counts), sent_at: new Date().toISOString(), ...(why ? { pause_reason: why } : {}) })
                    .eq('id', broadcast.id)

                results.push({
                    broadcastId: broadcast.id,
                    title: broadcast.title,
                    action: 'settled',
                    status: finalStatusFor(counts),
                    delivered: counts.sent,
                    failed: counts.failed,
                    blocked: counts.blocked,
                    reclaimed: (reclaimed ?? []).length,
                })
                continue
            }

            if ((reclaimed ?? []).length) {
                console.log(`[BROADCAST RECONCILER CRON] ${broadcast.id}: reclaimed ${(reclaimed ?? []).length} abandoned row(s)`)
            }

            console.log(`[BROADCAST RECONCILER CRON] Found ${pendingCount} pending recipients for broadcast ${broadcast.id} (${broadcast.title}). Triggering worker...`)

            // Trigger internal worker
            const workerUrl = `${url.origin}/api/whatsapp/broadcasts/worker`
            const workerRes = await fetch(workerUrl, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${process.env.CRON_SECRET || ''}`
                },
                body: JSON.stringify({ broadcastId: broadcast.id })
            }).catch(err => {
                console.error(`[BROADCAST RECONCILER CRON] Worker call failed for ${broadcast.id}:`, err)
                return null
            })

            const workerData = workerRes ? await workerRes.json().catch(() => null) : null
            results.push({
                broadcastId: broadcast.id,
                title: broadcast.title,
                pendingCount,
                workerResponse: workerData
            })
        }

        return NextResponse.json({
            success: true,
            reconciledCount: results.length,
            results
        })

    } catch (err: any) {
        console.error('[BROADCAST RECONCILER CRON] Uncaught error:', err)
        return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
    }
}
