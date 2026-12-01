import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActionCaller } from '@/lib/agent/engine/approval-guard';
import {
  exactCounts,
  failureBreakdown,
  describeFailures,
  finalStatusFor,
} from '@/lib/whatsapp/broadcast-progress';

export const maxDuration = 60;

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

/**
 * WHY THIS ROUTE EXISTS — the question that produced the same support thread three days running.
 *
 * Three campaigns in four days finished with big red failure counts: 1,448 recipients with 1,004 failed,
 * 1,419 with 685, 1,336 with 587. The owner asked the agent "why did a thousand people fail?" and there
 * was no answer available in one step: the counts live in `whatsapp_broadcasts`, the reasons live per-row
 * in `whatsapp_broadcast_recipients`, and PostgREST cannot `GROUP BY`. So the honest answer took a dozen
 * queries and a memory of Meta's error table — which meant, in practice, that nobody got an answer.
 *
 * The breakdown is exact head-counts per code, so a 16,000-recipient campaign cannot report itself as the
 * 1,000 rows a plain select returns. `why` is one sentence in the owner's language, and it is the same
 * sentence the campaign now stores on itself when it finishes.
 *
 *   GET /api/agent/broadcasts                 → the last ten campaigns, with counts and the reason
 *   GET /api/agent/broadcasts?id=<uuid>       → one campaign, same shape
 */
export async function GET(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) {
    return NextResponse.json(
      { error: 'Unauthorized — send the account token as Authorization: Bearer <SUPABASE_USER_JWT>.' },
      { status: 401 },
    );
  }

  const id = new URL(req.url).searchParams.get('id');

  let query = db
    .from('whatsapp_broadcasts')
    .select('id, title, template_name, status, created_at, sent_at, pause_reason, total_recipients, sent_count, failed_count')
    .eq('user_id', caller.userId)
    .order('created_at', { ascending: false })
    .limit(id ? 1 : 10);
  if (id) query = query.eq('id', id);

  const { data: rows, error } = await query;
  if (error) {
    return NextResponse.json({ error: `Could not read campaigns: ${error.message}` }, { status: 500 });
  }
  if (!rows?.length) {
    return NextResponse.json({ ok: true, broadcasts: [], note: 'This account has no campaigns yet.' });
  }

  const broadcasts = await Promise.all(
    (rows as any[]).map(async (b) => {
      const [counts, breakdown] = await Promise.all([
        exactCounts(db, b.id),
        failureBreakdown(db, b.id),
      ]);
      return {
        id: b.id,
        title: b.title,
        template: b.template_name,
        status: counts.total === 0 ? b.status : finalStatusFor(counts),
        createdAt: b.created_at,
        sentAt: b.sent_at,
        total: counts.total || b.total_recipients || 0,
        delivered: counts.sent,
        failed: counts.failed,
        blocked: counts.blocked,
        waiting: counts.pending + counts.processing,
        percentComplete: counts.percentComplete,
        /** One sentence in the owner's language. Null when nothing failed. */
        why: b.pause_reason || describeFailures(breakdown, counts.sent, counts.total) || null,
        /** Exact counts per Meta error code, biggest first. */
        failures: [...breakdown.groups].sort((x, y) => y.count - x.count),
        unexplainedFailures: breakdown.unexplained,
      };
    }),
  );

  return NextResponse.json({
    ok: true,
    broadcasts,
    howToRead:
      'delivered counts every row that reached WhatsApp (sent, delivered, read, clicked). `failures` are ' +
      'Meta\'s own error codes with exact counts; `why` is the one sentence to give the owner. 131049 is ' +
      'the marketing frequency cap — Meta declines marketing templates to people who have had many ' +
      'recently, so those recipients are fine and can be retried in a few days. 131026 is an unreachable ' +
      'number. 131042 means the WhatsApp account itself (payment/eligibility) needs fixing at Meta, and ' +
      'every further send will be refused until it is.',
  });
}
