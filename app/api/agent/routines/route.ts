import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActionCaller, requireApprovalFor, consumeApproval } from '@/lib/agent/engine/approval-guard';
import { defaultRoutineIntent } from '@/lib/agent/routines';
import { nextRunAt, DEFAULT_RUN_HOUR, DEFAULT_TIMEZONE } from '@/lib/agent/routine-schedule';

export const maxDuration = 60;

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

/**
 * A business's daily routine â€” read it, or switch it on.
 *
 * WHO MAY CALL THIS
 * -----------------
 * A browser session (the owner clicking Start) or an agent Bearer token. It used to be cookie-only, which
 * meant "make me a creative every morning at 9" was impossible to carry out: the feature exists, is wired
 * to a cron, and produces a real creative daily â€” but the agent got 401 at the only door.
 *
 * Because a routine spends credits every time it fires, the Bearer path needs an approval for
 * `create_routine`: there is no human present to see the cost, and "yes" here commits money every morning.
 *
 * WHAT THE BODY MAY SET
 * ---------------------
 * `name`, `intent`, `cadence` (daily/weekly/monthly), `run_at_hour` (0â€“23, the owner's local hour),
 * `timezone`, `dailyCreditCap`. It previously hardcoded daily and ignored a requested hour entirely, so
 * "at 9" was unrepresentable even for the UI. The default stays conservative: one creative a day, ask
 * before spending, 200 credits a day.
 *
 * `?impersonate=<uuid>` is honoured only for a caller that may act for that account.
 */
export async function GET(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const requested = req.nextUrl.searchParams.get('impersonate');
  let actingUserId = caller.userId;
  if (requested && requested !== caller.userId) {
    const { canActForUser } = await import('@/utils/route-auth');
    if (!(await canActForUser(caller.userId, requested))) {
      return NextResponse.json({ error: 'Forbidden: you cannot view this account.' }, { status: 403 });
    }
    actingUserId = requested;
  }

  const { data, error } = await db
    .from('business_routines')
    .select('*')
    .eq('user_id', actingUserId)
    .order('created_at', { ascending: true });

  if (error) {
    if (/does not exist|schema cache/i.test(error.message)) {
      return NextResponse.json({ needsMigration: true, routines: [] });
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ routines: data || [] });
}

export async function POST(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const approval = await requireApprovalFor(db, caller, 'create_routine');
  if (!approval.ok) {
    return NextResponse.json(
      { error: approval.reason, approvalRequired: true, actionType: 'create_routine' },
      { status: 403 }
    );
  }

  const requested = req.nextUrl.searchParams.get('impersonate');
  let actingUserId = caller.userId;
  if (requested && requested !== caller.userId) {
    const { canActForUser } = await import('@/utils/route-auth');
    if (!(await canActForUser(caller.userId, requested))) {
      return NextResponse.json({ error: 'Forbidden: you cannot act for this account.' }, { status: 403 });
    }
    actingUserId = requested;
  }

  const body = (await req.json().catch(() => ({}))) as any;
  const { data: profile } = await db
    .from('profiles')
    .select('business_name, industry, timezone')
    .eq('id', actingUserId)
    .maybeSingle();

  const { data: existing } = await db
    .from('business_routines')
    .select('id, enabled, run_at_hour, timezone, cadence, intent, name')
    .eq('user_id', actingUserId)
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();

  /**
   * THE HOUR IS THE OWNER'S WORD.
   *
   * "every morning at 9" is the entire request, so a body that says 9 must produce a routine that runs at
   * 9. The old code read the hour off the existing row and otherwise fell back to the default, which made
   * the request unrepresentable. Anything that is not a whole 0â€“23 is a 400 rather than a silent default â€”
   * a daily job at the wrong hour is the kind of error nobody notices for a week.
   */
  const timezone = String(body.timezone || (existing as any)?.timezone || profile?.timezone || DEFAULT_TIMEZONE);
  const rawHour = body.run_at_hour ?? body.runAtHour ?? body.hour;
  let runAtHour = Number((existing as any)?.run_at_hour ?? DEFAULT_RUN_HOUR);
  if (rawHour !== undefined && rawHour !== null && String(rawHour).trim() !== '') {
    const parsed = Number(rawHour);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 23) {
      return NextResponse.json(
        { error: `run_at_hour must be a whole hour from 0 to 23 in the owner's timezone; got "${rawHour}".` },
        { status: 400 }
      );
    }
    runAtHour = parsed;
  }

  const cadenceRaw = String(body.cadence || (existing as any)?.cadence || 'daily').toLowerCase();
  const cadence = (['daily', 'weekly', 'monthly'] as const).includes(cadenceRaw as any)
    ? (cadenceRaw as 'daily' | 'weekly' | 'monthly')
    : null;
  if (!cadence) {
    return NextResponse.json({ error: `cadence must be daily, weekly or monthly; got "${body.cadence}".` }, { status: 400 });
  }

  const intent = String(body.intent || (existing as any)?.intent || '').trim()
    || defaultRoutineIntent(profile?.business_name || 'the business', profile?.industry || null);
  const name = String(body.name || (existing as any)?.name || 'Daily marketing').slice(0, 80);
  const dailyCreditCap = Number(body.dailyCreditCap ?? body.daily_credit_cap ?? 200);

  const firstRun = nextRunAt(new Date(), {
    cadence,
    run_at_hour: runAtHour,
    timezone,
  }).toISOString();

  // A disabled row IS this business's routine, switched off. Re-enable it in place rather than insert a
  // second one: the materialiser and the CEO tab both treat the routine as singular, so a new row would
  // leave the old dead one behind forever.
  if (existing?.id) {
    const { error } = await db
      .from('business_routines')
      .update({
        enabled: true,
        next_run_at: firstRun,
        run_at_hour: runAtHour,
        timezone,
        cadence,
        intent,
        name,
        daily_credit_cap: dailyCreditCap,
      })
      .eq('id', existing.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    await consumeApproval(db, caller.userId, approval.actionId);
    return NextResponse.json({
      ok: true,
      routineId: existing.id,
      reenabled: true,
      cadence,
      runAtHour,
      timezone,
      nextRunAt: firstRun,
      creditsCharged: 0,
      next: 'Read the routine row back and quote next_run_at to the owner. The creative itself appears after it fires.',
    });
  }

  const { data: created, error } = await db
    .from('business_routines')
    .insert({
      user_id: actingUserId,
      name,
      intent,
      cadence,
      run_at_hour: runAtHour,
      timezone,
      daily_credit_cap: dailyCreditCap,
      // Ask before spending by default. The pipeline treats an enabled routine as standing approval for
      // its own daily creative, so this is recorded and visible rather than a per-day veto.
      approval_policy: 'always',
      next_run_at: firstRun,
    })
    .select('id')
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  await consumeApproval(db, caller.userId, approval.actionId);
  return NextResponse.json({
    ok: true,
    routineId: created.id,
    cadence,
    runAtHour,
    timezone,
    dailyCreditCap,
    nextRunAt: firstRun,
    creditsCharged: 0,
    next: 'Read the routine row back and quote next_run_at to the owner. The creative itself appears after it fires.',
  });
}
