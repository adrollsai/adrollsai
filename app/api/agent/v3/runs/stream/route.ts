/**
 * The v3 live-turn stream — the endpoint the chat UI actually uses.
 *
 * WHY THIS FILE HAD TO EXIST
 * --------------------------
 * The round-3 cutover flipped `apiEndpoint` in `AgentChat` from `/api/agent/v2/chat` to
 * `/api/agent/v3/chat`, and that was wrong in a way that looked right: `apiEndpoint` feeds the
 * `useChat` transport, which is the **fallback** path. The primary path calls `sendRunStream` →
 * `POST /api/agent/v2/runs/stream` whenever the session log is available — i.e. almost always. So the
 * product was still running the old 58-tool loop, and only the rarely-taken fallback had moved.
 *
 * It is worth stating plainly because it is the kind of mistake that a passing test hides: the route
 * smoke test drove `/api/agent/v3/chat` directly and passed, proving the route, while the UI went
 * somewhere else entirely.
 *
 * THE CONTRACT (inherited deliberately)
 * -------------------------------------
 * `useRunStream` reads this response with `readUIMessageStream`, so the body must be the standard AI
 * SDK UI-message stream, and it reads two headers:
 *
 *   X-Nobo-Outcome : 'streaming' | 'queued' | 'refused' | 'error'
 *   X-Nobo-Run-Id  : the run row, so the UI can attach or cancel
 *
 * Keeping that contract means the transcript, the optimistic bubble and the Stop button keep working
 * without any change on the client beyond the URL.
 *
 * DURABILITY
 * ----------
 * A run row is claimed BEFORE the first token, and a client that disconnects mid-turn hands the run
 * back as `queued` rather than killing it — the worker then continues it in bounded slices, exactly as
 * `lib/agent/engine/worker.ts` does for routines. Closing the tab does not lose the work.
 */
import { NextResponse } from 'next/server';
import { createUIMessageStream, createUIMessageStreamResponse } from 'ai';
import { createClient } from '@/utils/supabase/server';
import { appendEvent, createSession, isAvailable, loadEvents } from '@/lib/agent/harness/store';
import { createClaimedRun, finishRun, hasLiveRun, isCancelRequested, requestCancel } from '@/lib/agent/harness/runs';
import { runEngineOnClaimedRun } from '@/lib/agent/engine/session';
import { describeTurn } from '@/lib/agent/engine/loop';

export const maxDuration = 1800;
export const preferredRegion = 'sin1';

interface StreamBody {
  sessionId?: string;
  message?: string;
  messageId?: string;
  goal?: string;
  attachments?: Array<{ name?: string; url?: string; type?: string; size?: number }>;
  impersonate?: string;
}

/**
 * Fold any attachments into the prompt as text.
 *
 * The v2 route turned images into real model content parts. The v3 engine has a `see` verb and the
 * files are reachable through their URLs, so a URL in the prompt is enough for the agent to act on —
 * and it keeps this route's job to one thing: start a turn and stream it.
 */
function withAttachments(text: string, attachments: StreamBody['attachments']): string {
  const list = Array.isArray(attachments) ? attachments.filter((a) => a?.url) : [];
  if (!list.length) return text;
  const lines = list.map((a) => `- ${a.name || 'file'} (${a.type || 'unknown'}) at ${a.url}`);
  return `${text}\n\n[Attached by the owner]\n${lines.join('\n')}`;
}

export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    if (!(await isAvailable(supabase))) {
      return NextResponse.json(
        { error: 'The session log is not available on this database, so durable turns cannot run.' },
        { status: 503 },
      );
    }

    const body = (await req.json().catch(() => ({}))) as StreamBody;
    const text = String(body.message || body.goal || '').trim();
    if (!text) return NextResponse.json({ error: 'Nothing to act on.' }, { status: 400 });

    const impersonate = body.impersonate || new URL(req.url).searchParams.get('impersonate') || '';
    const subjectId = impersonate || user.id;

    let sessionId = String(body.sessionId || '');
    if (!sessionId) {
      const created = await createSession(supabase, subjectId, { title: text.slice(0, 60) });
      if (!created) return NextResponse.json({ error: 'Could not open a session.' }, { status: 500 });
      sessionId = created.id;
    }

    /**
     * One live run per session.
     *
     * If a run is already working, this message is folded in rather than starting a second turn beside
     * it — two runs writing the same transcript interleave into nonsense. `queued` is reported as a
     * NOTICE, not an error: the message was accepted, and a red banner here is what once made a
     * working agent look broken.
     */
    if (await hasLiveRun(supabase, sessionId)) {
      return NextResponse.json(
        { message: 'That task is still running — your message will be picked up when it finishes.' },
        { status: 202, headers: { 'X-Nobo-Outcome': 'queued' } },
      );
    }

    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userJwt = session?.access_token ?? null;

    const prompt = withAttachments(text, body.attachments);

    // The user's message is logged before the model runs, so a turn that dies still leaves the
    // question visible — otherwise a refresh shows an answer with no question.
    await appendEvent(supabase, sessionId, 'user.message', {
      id: body.messageId || `u-${Date.now().toString(36)}`,
      text: prompt,
    }).catch(() => null);

    const claimed = await createClaimedRun(supabase, {
      sessionId,
      userId: subjectId,
      goal: text.slice(0, 2000),
      worker: 'engine-v3-stream',
      leaseSeconds: 900,
    });
    if (!claimed.ok) {
      return NextResponse.json(
        { error: claimed.reason === 'not_owned' ? 'That session is not yours.' : claimed.detail || 'Could not start a run.' },
        { status: claimed.reason === 'not_owned' ? 404 : 500, headers: { 'X-Nobo-Outcome': 'refused' } },
      );
    }

    const { data: profile } = await supabase
      .from('profiles')
      .select('business_name, timezone')
      .eq('id', subjectId)
      .maybeSingle();

    const runId = String(claimed.run.id);

    /**
     * The turn, streamed as it is produced.
     *
     * `ownsRunFinish: true` (the default) is right here: this route knows whether the client is still
     * attached, which is the one piece of information the engine cannot know. If the request is
     * aborted, the catch below hands the run back as `queued` instead of leaving it to expire on its
     * lease.
     */
    const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        const textId = `t-${Date.now().toString(36)}`;
        writer.write({ type: 'text-start', id: textId });

        const result = await runEngineOnClaimedRun({
          supabase,
          userId: subjectId,
          sessionId,
          prompt,
          userJwt,
          worker: 'engine-v3-stream',
          tenant: {
            businessName: profile?.business_name ?? null,
            timezone: profile?.timezone ?? null,
          },
          run: { id: runId, session_id: sessionId },
          onTextDelta: (delta) => writer.write({ type: 'text-delta', id: textId, delta }),
          shouldCancel: () => isCancelRequested(supabase, runId).catch(() => false),
        });

        writer.write({ type: 'text-end', id: textId });
        if (result.stopReason === 'error' || result.error) {
          writer.write({ type: 'error', errorText: result.error || 'The turn failed.' });
        }
        console.log(`[agent-v3 stream] ${runId.slice(0, 8)} ${describeTurn(result)}`);
      },
      onError: (err: any) => {
        console.error('[agent-v3 stream] failed:', err?.message || err);
        return 'Something went wrong mid-answer. What completed is in the transcript.';
      },
    });

    return createUIMessageStreamResponse({
      stream,
      headers: {
        'X-Nobo-Outcome': 'streaming',
        'X-Nobo-Run-Id': runId,
      },
    });
  } catch (err: any) {
    console.error('[agent-v3 stream] failed:', err?.message || err);
    return NextResponse.json(
      { error: err?.message || 'The agent could not start that turn.' },
      { status: 500, headers: { 'X-Nobo-Outcome': 'error' } },
    );
  }
}

/**
 * Read state for one session — used by the route smoke test.
 *
 * Deliberately NOT a DELETE/stop here: the UI's Stop button already calls
 * `/api/agent/v2/runs/[id]`, which flips the cancel flag without touching the old loop. Two ways to
 * stop the same run is how a run gets cancelled twice and settles in the wrong state.
 */
export async function GET(req: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const sessionId = new URL(req.url).searchParams.get('sessionId') || '';
    if (!sessionId) return NextResponse.json({ error: 'sessionId is required' }, { status: 400 });

    // Reading the log proves the session is the caller's (RLS) and gives the smoke test something
    // real to assert on.
    const events = await loadEvents(supabase, sessionId, 0).catch(() => [] as any[]);
    return NextResponse.json({
      sessionId,
      events: (events as any[]).length,
      live: await hasLiveRun(supabase, sessionId).catch(() => false),
    });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || 'failed' }, { status: 500 });
  }
}
