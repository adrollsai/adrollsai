import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActionCaller } from '@/lib/agent/engine/approval-guard';

export const maxDuration = 60;

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

/**
 * PICK UP A JOB THAT STOPPED — the agent's own work, restarted by the agent.
 *
 * WHY THIS EXISTS
 * ---------------
 * The agent could start a long job and could not restart one. A poster run, a video, an investigation:
 * if the turn ended short (its minutes ran out, a provider blinked, the worker reaped a lease) the work
 * sat there and the only way forward was the owner typing "try again", which starts a NEW job from
 * scratch because a fresh turn has no memory of the old one.
 *
 * That mattered more the moment the step cap came out: jobs are allowed to be long now, so jobs will
 * sometimes be interrupted, and "long" is only useful if "unfinished" is recoverable.
 *
 * TWO VERBS, because they fix different things
 * --------------------------------------------
 *   resume   the run stalled, errored or was cancelled. Requeue THAT run, so the work it already did is
 *            kept and it continues from its own checkpoint. Never start a second copy.
 *   restart  the run is beyond saving but the session's goal is still what the owner wants. Queues a
 *            fresh run for the same session and the same goal.
 *
 * Refusals worth naming: a run that is already `queued` or `running` is not resumed — that would be a
 * second worker on the same job, which is how one poster becomes two, or a call becomes two calls. It
 * says "already working" and stops.
 *
 * Scoping: only the caller's OWN runs. A runId belonging to another account is a 404, not a 403, so the
 * endpoint cannot be used to probe what exists.
 */
export async function GET(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const sessionId = req.nextUrl.searchParams.get('sessionId');
  if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });

  const { data, error } = await db
    .from('harness_runs')
    .select('id, status, goal, attempts, created_at, updated_at, error')
    .eq('session_id', sessionId)
    .eq('user_id', caller.userId)
    .order('created_at', { ascending: false })
    .limit(10);

  if (error) return NextResponse.json({ error: `could not read runs: ${error.message}` }, { status: 500 });
  return NextResponse.json({
    ok: true,
    runs: (data ?? []).map((r: any) => ({
      runId: r.id,
      status: r.status,
      attempts: r.attempts,
      goal: String(r.goal || '').slice(0, 200),
      updatedAt: r.updated_at,
      lastError: r.error ? String(r.error).slice(0, 200) : null,
      resumable: ['failed', 'cancelled', 'dead', 'timed_out'].includes(String(r.status)),
    })),
    hint: 'POST { sessionId, action: "resume" | "restart" }',
  });
}

export async function POST(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  let body: { sessionId?: string; action?: string; runId?: string } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  const sessionId = String(body.sessionId || '').trim();
  if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });
  const action = body.action === 'restart' ? 'restart' : 'resume';

  // The session must be the caller's. Checked once here so every branch below inherits it.
  const { data: session } = await db
    .from('harness_sessions')
    .select('id, user_id')
    .eq('id', sessionId)
    .maybeSingle();
  if (!session || (session as any).user_id !== caller.userId) {
    return NextResponse.json({ error: 'No such session.' }, { status: 404 });
  }

  const { data: runs, error: readErr } = await db
    .from('harness_runs')
    .select('id, status, goal, attempts')
    .eq('session_id', sessionId)
    .eq('user_id', caller.userId)
    .order('created_at', { ascending: false })
    .limit(5);
  if (readErr) return NextResponse.json({ error: `could not read runs: ${readErr.message}` }, { status: 500 });

  const newest = (runs ?? [])[0] as any;
  const LIVE = ['queued', 'running', 'claimed'];
  if (newest && LIVE.includes(String(newest.status))) {
    return NextResponse.json({
      ok: true,
      alreadyWorking: true,
      runId: newest.id,
      status: newest.status,
      message:
        'That job is already queued or running. It was not started again — two workers on one job is how ' +
        'a poster becomes two posters and a call becomes two calls. Watch it, or cancel it first.',
    });
  }

  const { reviveRun, enqueueRun } = await import('@/lib/agent/harness/runs');

  if (action === 'resume') {
    const targetId = String(body.runId || newest?.id || '');
    if (!targetId) {
      return NextResponse.json({ error: 'There is no run on this session to resume.' }, { status: 404 });
    }
    if (newest && targetId !== newest.id && LIVE.includes(String(newest.status))) {
      return NextResponse.json({ error: 'A newer run on this session is live; resume that one instead.' }, { status: 409 });
    }
    const revived = await reviveRun(db, targetId);
    if (!revived) {
      return NextResponse.json(
        {
          error:
            'That run could not be requeued — it may already be finished, or it was never a queued run. ' +
            'Use action "restart" to start a fresh run for this session instead.',
        },
        { status: 409 },
      );
    }
    return NextResponse.json({
      ok: true,
      action: 'resume',
      runId: (revived as any).id,
      status: (revived as any).status,
      message: 'Requeued. It continues from its own checkpoint, so the work already done is not repeated.',
    });
  }

  // restart
  const goal = String(newest?.goal || '').trim();
  if (!goal) {
    return NextResponse.json(
      { error: 'This session has no previous goal to restart. Ask the owner what to do and start fresh.' },
      { status: 409 },
    );
  }
  let queued: any = null;
  try {
    queued = await enqueueRun(db, {
      sessionId,
      userId: caller.userId,
      goal,
      idempotencyKey: `restart:${sessionId}:${Date.now()}`,
    });
  } catch (err: any) {
    return NextResponse.json({ error: `could not queue a restart: ${err?.message || err}` }, { status: 500 });
  }
  if (!queued) return NextResponse.json({ error: 'The queue refused the run.' }, { status: 500 });

  return NextResponse.json({
    ok: true,
    action: 'restart',
    runId: queued.id,
    status: queued.status,
    message: 'Queued a fresh run for this session. It starts from the beginning of that goal.',
  });
}
