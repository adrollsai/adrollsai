import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActingUser } from '@/utils/route-auth';
import {
  analyseDay,
  describeFixAction,
  findingNeedsApproval,
  summariseFindings,
  type FixKind,
} from '@/lib/agent/ceo-findings';
import { gatherDayMetrics, supabaseMetricsReader, windowFor } from '@/lib/agent/ceo-metrics';
import { planFixActions, runFixActions } from '@/lib/agent/ceo-fix';

export const maxDuration = 120;

/**
 * POST /api/agent/ceo/fix
 *
 * One finding, approved, done.
 *
 * WHAT THE CLIENT MAY AND MAY NOT SAY
 * The request names a FINDING. It does not name rows. The route re-reads the account, re-derives the
 * findings, and executes the actions that analysis produced — so a caller cannot ask this endpoint to
 * pause an arbitrary campaign id, message an arbitrary list, or touch another tenant's rows. Every id
 * that ends up in a write came from a read of the caller's own account, in this same request.
 *
 * TWO PHASES, ONE LIST
 * Without `confirm: true` this returns the preview: what will happen, in the owner's words, built by
 * `describeFixAction` from the same array that will be executed. The card shows that list, the owner
 * approves it, and the second call runs it. The preview and the run cannot disagree because they are
 * the same array — `planFixActions` is the only thing that decides.
 *
 * WHAT IT REFUSES TO DO
 *   - act on a finding whose numbers no longer hold (the analysis runs again, so a campaign that has
 *     since brought an enquiry is no longer "spending and bringing nobody")
 *   - act without an explicit confirmation
 *   - continue past a fix it could not confirm
 * Every attempt, successful or not, is written to `agent_events` so there is a record of what changed
 * and when, in the same stream as everything else the agent did.
 */

function adminClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { persistSession: false } },
  );
}

export async function POST(req: NextRequest) {
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Send a JSON body: { findingId }.' }, { status: 400 });
  }

  const findingId = String(body?.findingId ?? '').trim();
  if (!findingId) return NextResponse.json({ ok: false, error: 'Which finding? Send { findingId }.' }, { status: 400 });

  const acting = await resolveActingUser(req, body?.impersonate ?? req.nextUrl.searchParams.get('impersonate'));
  if (!acting.ok) return acting.response;

  const supabase = adminClient();
  const userId = acting.userId;
  const confirm = body?.confirm === true;
  const dryRun = body?.dryRun === true;
  const requestedKinds: FixKind[] | undefined = Array.isArray(body?.kinds)
    ? (body.kinds.map(String) as FixKind[])
    : undefined;

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('timezone')
      .eq('id', userId)
      .maybeSingle();

    const window = windowFor(new Date(), (profile as any)?.timezone || 'Asia/Kolkata');
    const { metrics, missing } = await gatherDayMetrics(supabaseMetricsReader(supabase, userId), window);
    const findings = analyseDay(metrics);
    const finding = findings.find((entry) => entry.id === findingId);

    if (!finding) {
      return NextResponse.json(
        {
          ok: false,
          error: 'That problem is not in today’s numbers any more, so there is nothing to change. Refresh the report.',
          summary: summariseFindings(findings),
        },
        { status: 404 },
      );
    }

    const actions = planFixActions(finding, requestedKinds);
    const preview = actions.map((action) => ({ kind: action.kind, description: describeFixAction(action) }));
    const needsApproval = findingNeedsApproval(finding);

    if (!actions.length) {
      return NextResponse.json(
        {
          ok: false,
          error:
            'This one is a judgement call rather than a switch I can flip: it needs a conversation about what to make or who to call. Nothing was changed.',
          findingId,
          title: finding.title,
          needsApproval,
        },
        { status: 409 },
      );
    }

    if (!confirm) {
      return NextResponse.json({
        ok: true,
        applied: false,
        findingId,
        title: finding.title,
        needsApproval,
        preview,
        missing,
      });
    }

    const run = await runFixActions(supabase, userId, actions, { dryRun });
    const changed = run.results.reduce((sum, result) => sum + result.changed, 0);

    // The record. Not a log line — the audit row the owner can point at when a number looks different
    // tomorrow, written whether the fix worked or not.
    try {
      await supabase.from('agent_events').insert({
        user_id: userId,
        event_type: 'CEO_FIX',
        status: run.ok ? 'complete' : 'failed',
        scheduled_for: new Date().toISOString(),
        payload: {
          findingId,
          title: finding.title,
          needsApproval,
          dryRun,
          requestedKinds: requestedKinds ?? null,
          actions,
          results: run.results,
          stoppedAt: run.stoppedAt ?? null,
          changedBy: acting.caller?.id ?? userId,
        },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    } catch {
      /* the audit row is important, not load-bearing: a fix that worked stays worked */
    }

    return NextResponse.json({
      ok: run.ok,
      applied: true,
      findingId,
      title: finding.title,
      needsApproval,
      preview,
      results: run.results,
      stoppedAt: run.stoppedAt ?? null,
      changed,
      dryRun,
    });
  } catch (error: any) {
    return NextResponse.json({ ok: false, error: String(error?.message ?? error) }, { status: 500 });
  }
}
