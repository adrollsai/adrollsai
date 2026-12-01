import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { resolveActingUser } from '@/utils/route-auth';
import { isAvailable, appendEvents } from '@/lib/agent/harness/store';
import { createEvent } from '@/lib/agent/harness/events';
import { enqueueRun, runsAvailableCheck, getRun, toSummary, hasLiveRun, runInstructionProblem } from '@/lib/agent/harness/runs';

export const maxDuration = 30;

/** Same region as the database — see ../runs/stream/route.ts for the measurement. */
export const preferredRegion = 'sin1';

/**
 * The account a harness run belongs to.
 *
 * A super admin inspecting a tenant appends ?impersonate=<uuid> (or sends
 * `impersonate` in the body); the id is only accepted from a caller that may act
 * for that account — super_admin always, agency/admin for their own sub-accounts.
 * Without this the run was queued against the signed-in super admin, so a tenant's
 * work happened in the super admin's own wallet and workspace.
 */
async function resolveActing(req: Request, bodyImpersonate?: unknown) {
  const requested =
    new URL(req.url).searchParams.get('impersonate') ||
    (typeof bodyImpersonate === 'string' ? bodyImpersonate : null);
  return resolveActingUser(req, requested);
}

/**
 * POST /api/agent/v2/runs
 *
 * Queues a durable background run for a session. Optional `message` is appended
 * to the event log first (the client is the only writer of `user.message`).
 * Returns immediately — the worker picks the run up on its next tick.
 */
export async function POST(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  if (!(await isAvailable(supabase)) || !(await runsAvailableCheck(supabase))) {
    return NextResponse.json(
      { error: 'Durable runs are not initialized. Apply the harness migrations.' },
      { status: 503 }
    );
  }

  const body = await req.json().catch(() => ({}));
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
  if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });

  const acting = await resolveActing(req, body.impersonate);
  if (!acting.ok) return acting.response;
  const actingUserId = acting.userId;

  // Confirm the session belongs to the account being run before queueing work against it.
  const { data: session } = await supabase
    .from('harness_sessions')
    .select('id')
    .eq('id', sessionId)
    .eq('user_id', actingUserId)
    .maybeSingle();
  if (!session) return NextResponse.json({ error: 'Session not found' }, { status: 404 });

  // An empty wallet must not start work we then fail to bill. Media tools were already
  // gated; text turns were not, which is an open tap rather than a wrong number.
  // The wallet checked is the one that pays: the account being run.
  {
    const { canStartTurn } = await import('@/lib/agent/usage');
    const affordable = await canStartTurn(actingUserId);
    if (!affordable.ok) {
      return NextResponse.json(
        { error: 'insufficient_credits', message: affordable.reason },
        { status: 402 }
      );
    }
  }

  // ONE run per session at a time. The client queues while a turn is running, but a
  // reload, a second tab, another device or a direct call reaches this route with a
  // run already live, and two runs appending to the same event log interleave their
  // events. The client treats this 409 as "queue it", so a message is never lost.
  const message = typeof body.message === 'string' ? body.message.trim() : '';

  const live = await hasLiveRun(supabase, sessionId);
  if (live) {
    // The task is still working. A message sent now is STEERING: it is written to the
    // event log and the running worker folds it into its next step, so the agent
    // answers it without the turn being restarted or a second run being started.
    if (!message) {
      return NextResponse.json(
        { error: 'run_in_progress', message: 'A run is already working on this chat.' },
        { status: 409 }
      );
    }
    await appendEvents(supabase, sessionId, [
      createEvent('user.message', {
        id: typeof body.messageId === 'string' ? body.messageId : `u_${Date.now()}`,
        text: message,
        ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
      }),
    ]);
    return NextResponse.json({
      steered: true,
      sessionId,
      message: 'Delivered to the running task — it will pick this up on its next step.',
    });
  }

  if (message) {
    await appendEvents(supabase, sessionId, [
      createEvent('user.message', {
        id: typeof body.messageId === 'string' ? body.messageId : `u_${Date.now()}`,
        text: message,
        ...(Array.isArray(body.attachments) ? { attachments: body.attachments } : {}),
      }),
    ]);
  }

  // Name the chat on the durable path too. This is the DEFAULT path now, so
  // without this every conversation stayed "New session" forever - the title
  // logic only ever ran in the legacy streaming route.
  if (message) {
    void (async () => {
      try {
        const { maybeAutoTitle } = await import('@/lib/agent/harness/persist');
        await maybeAutoTitle(supabase, actingUserId, sessionId, message);
      } catch {
        /* naming never blocks a run */
      }
    })();
  }

  /**
   * THE FAST LANE, ON THE PATH THE BROWSER ACTUALLY USES.
   *
   * This route is what a normal message in the web app posts to, and a worker advances the run. The shortcut
   * was first put in /api/agent/v3/chat — the streaming fallback — so the owner's tab never reached it while a
   * direct probe did. Then it was put in the worker, which answered into the log that the browser only reads
   * through a stream that had already closed: a blank screen.
   *
   * Here it answers BEFORE a run is queued: the question and the answer are both written to the log, and the
   * response says `answeredByFastLane` so the client reloads the projection instead of waiting for a run that
   * will never exist. Three tables reads instead of three minutes.
   */
  if (message) {
    try {
      const { answerWithoutWorkspace } = await import('@/lib/agent/engine/fast-lane');
      const { createClient: createAdminForLane } = await import('@supabase/supabase-js');
      const laneDb = createAdminForLane(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { persistSession: false } },
      );
      const fast = await answerWithoutWorkspace({ supabase: laneDb as any, userId: actingUserId, prompt: message });
      if (fast) {
        await appendEvents(supabase, sessionId, [
          createEvent('assistant.text', { id: 'a_' + Date.now().toString(36), text: fast.text }),
        ]);
        console.log(`[runs] fast lane "${fast.door}" answered ${message.slice(0, 40)} without a workspace`);
        return NextResponse.json({
          ok: true,
          answeredByFastLane: true,
          door: fast.door,
          sessionId,
          text: fast.text,
        });
      }
    } catch (laneErr: any) {
      console.warn('[runs] fast lane skipped:', laneErr?.message || laneErr);
    }
  }

  const goal = typeof body.goal === 'string' && body.goal.trim() ? body.goal.trim() : message;

  // A run with no instruction is unrunnable: the worker rebuilds the conversation from the
  // session log, and with no user turn there and no goal here it would dead-letter the run
  // silently. Reject it at the boundary instead, where the caller can see the error.
  if (runInstructionProblem(goal)) {
    return NextResponse.json(
      { error: 'A run needs an instruction: send a message, or a non-empty goal.' },
      { status: 400 },
    );
  }

  // A client-supplied key makes enqueue idempotent: an impatient double-click
  // or a retried request resolves to the same run instead of paying twice.
  const idempotencyKey =
    typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim().slice(0, 120)
      : undefined;

  const run = await enqueueRun(supabase, {
    sessionId,
    userId: actingUserId,
    goal,
    idempotencyKey,
    priority: typeof body.priority === 'number' ? body.priority : 0,
  });
  if (!run) return NextResponse.json({ error: 'Could not queue the run' }, { status: 500 });

  await appendEvents(supabase, sessionId, [
    createEvent('run.status', { status: 'queued', detail: 'Queued for background execution.' }),
  ]);

  // Kick the worker now instead of waiting for the next cron tick.
  //
  // Cron only fires once a minute, so a freshly queued run could sit idle for up
  // to 60s and feel broken. Fire-and-forget on purpose: the run is already
  // durable, so if this call is rejected the cron still picks it up.
  try {
    const base =
      (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '') ||
      (process.env.VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
        : '');
    const secret = process.env.CRON_SECRET || '';
    if (base && secret) {
      void fetch(`${base}/api/cron/harness-runner?maxSteps=200`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {});
    }
  } catch {
    /* non-fatal: the cron sweeps the queue every minute */
  }

  return NextResponse.json({ run: toSummary(run) }, { status: 202 });
}

/** GET /api/agent/v2/runs?sessionId=… — recent runs for a session. */
export async function GET(req: Request) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const sessionId = new URL(req.url).searchParams.get('sessionId');
  if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });

  const acting = await resolveActing(req);
  if (!acting.ok) return acting.response;

  const { data, error } = await (supabase as any)
    .from('harness_runs')
    .select('*')
    .eq('session_id', sessionId)
    .eq('user_id', acting.userId)
    .order('created_at', { ascending: false })
    .limit(20);

  if (error) return NextResponse.json({ runs: [] });
  return NextResponse.json({ runs: (data || []).map(toSummary) });
}
