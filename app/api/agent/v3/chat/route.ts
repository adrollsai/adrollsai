/**
 * The v3 chat endpoint.
 *
 * It keeps the transport the chat UI already speaks (`useChat` + the AI SDK UI message stream) and
 * swaps the brain behind it. That is deliberate: rewriting the transcript renderer, the Stop button
 * and the session sidebar alongside the engine would have meant debugging two new things at once,
 * and the event log is identical between the two engines anyway.
 *
 * WHAT IS DIFFERENT FROM /api/agent/v2/chat
 * -----------------------------------------
 * v2 assembled a tool set per turn from regex-matched groups, wrapped it in a discovery proxy, and
 * sent a ~19,500-token prompt. This route does none of that: eight verbs, a ~1,200-token prompt, and
 * the repo on disk (`lib/agent/engine/`). The step budget comes from the task shape, not from a
 * prose instruction the model may ignore.
 *
 * THE TURN IS STILL DURABLE
 * -------------------------
 * `runEngineSessionTurn` takes a run lease, persists every step to the event log, renews the lease,
 * honours cancellation and finishes the run with a real status. A page refresh mid-turn replays from
 * the log; a Stop click lands at the next step boundary.
 */
import { NextResponse } from 'next/server';
import { createUIMessageStream, createUIMessageStreamResponse } from 'ai';
import { createClient } from '@/utils/supabase/server';
import { appendEvent, createSession, isAvailable } from '@/lib/agent/harness/store';
import { runEngineSessionTurn } from '@/lib/agent/engine/session';
import { describeTurn } from '@/lib/agent/engine/loop';

/** Next reads segment config by static analysis; these must stay literals. */
export const maxDuration = 1800;
export const preferredRegion = 'sin1';

interface Body {
  sessionId?: string;
  /** `useChat` sends the whole list; only the last user message is the new turn. */
  messages?: Array<{ role?: string; parts?: Array<{ type?: string; text?: string }>; content?: string }>;
  /** Simpler callers (routines, scripts, evals) may post a bare message. */
  message?: string;
  impersonateId?: string;
}

/** Pull the newest user text out of either message shape. */
function lastUserText(body: Body): string {
  if (typeof body.message === 'string' && body.message.trim()) return body.message.trim();
  const list = Array.isArray(body.messages) ? body.messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m?.role !== 'user') continue;
    if (typeof m.content === 'string' && m.content.trim()) return m.content.trim();
    const fromParts = (m.parts ?? [])
      .filter((p) => p?.type === 'text' && typeof p.text === 'string')
      .map((p) => String(p.text))
      .join('\n')
      .trim();
    if (fromParts) return fromParts;
  }
  return '';
}

export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    if (!(await isAvailable(supabase))) {
      // Say what is wrong rather than half-running a turn with nowhere to log it.
      return NextResponse.json(
        { error: 'The session store is not available on this database, so v3 cannot run durable turns yet.' },
        { status: 503 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Body;
    const prompt = lastUserText(body);
    if (!prompt) return NextResponse.json({ error: 'No message to act on.' }, { status: 400 });

    /**
     * The UI puts impersonation in the QUERY STRING (`?impersonate=`), because that is how its
     * transport was built. v2 read it from there; this route accepts both that and the body so the
     * cutover does not silently drop impersonation — which would run the turn as the wrong account
     * and write another tenant's rows into this session.
     */
    const impersonateFromQuery = new URL(req.url).searchParams.get('impersonate') || '';
    const impersonateId = impersonateFromQuery || body.impersonateId || '';

    /**
     * The tenant the turn runs for.
     *
     * Impersonation takes the SUBJECT's profile and credentials, not a flag on the caller: every
     * query and the sandbox credential then belong to the account being operated, which is what keeps
     * one tenant's work out of another's.
     */
    const subjectId = impersonateId || user.id;

    const { data: profile } = await supabase
      .from('profiles')
      .select('business_name, timezone')
      .eq('id', subjectId)
      .maybeSingle();

    /**
     * THE SCOPED CREDENTIAL.
     *
     * The caller's own access token, which the sandbox passes to every command as an environment
     * variable. Row-level security then decides what any script can read or write, so a runaway or
     * manipulated script cannot reach another tenant — and there is no service-role key anywhere
     * near the sandbox to steal.
     */
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userJwt = session?.access_token ?? null;

    // The session the turn belongs to. Created on first use so a script or eval does not have to.
    let sessionId = body.sessionId || '';
    let createdSession = false;
    if (!sessionId) {
      const created = await createSession(supabase, subjectId, { title: prompt.slice(0, 60) });
      if (!created) return NextResponse.json({ error: 'Could not open a session.' }, { status: 500 });
      sessionId = created.id;
      createdSession = true;
    }

    // The user's message is written to the log BEFORE the model runs: a turn that dies must still
    // leave the question visible, or a refresh shows an answer with no question.
    // `appendEvent` takes (client, sessionId, type, data) — and `user.message` requires an `id`,
    // which is what the log de-duplicates on.
    await appendEvent(supabase, sessionId, 'user.message', {
      id: `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      text: prompt,
    });

    /**
   * THE FAST LANE, BEFORE THE WORKSHOP.
   *
   * A question about the account does not need a sandbox: measured 1 Dec, "what business am I looking at and
   * how many leads do I have" spent 12 tool calls and 92 seconds booting a workspace to run two table reads.
   * `answerWithoutWorkspace` recognises the handful of questions that are a query, answers them, and returns
   * null for everything else — so the engine (and the ceiling it gives us) is untouched.
   *
   * The answer is written to the log like any other, so the transcript, the sidebar and a page refresh all
   * behave exactly as they do for a full turn.
   */
  try {
    const { answerWithoutWorkspace } = await import('@/lib/agent/engine/fast-lane');
    const { createClient: createAdmin } = await import('@supabase/supabase-js');
    const adminDb = createAdmin(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { persistSession: false } },
    );
    const fast = await answerWithoutWorkspace({ supabase: adminDb as any, userId: subjectId, prompt });
    if (fast) {
      /**
       * THE LOG WRITE MUST NOT BE ABLE TO THROW AWAY AN ANSWER.
       *
       * This awaited appendEvent inside the same try as the door itself, so a failed write — a transient
       * Postgres error, a policy, anything — was caught as 'fast lane skipped' and the turn fell through to
       * the 100-second engine. Measured 1 Dec: the identical question answered from the fast lane for a probe
       * and ran six tool calls in the owner's browser minutes later. A good answer must never be discarded
       * because its receipt could not be filed, so the write is best-effort and the answer goes out anyway.
       */
      try {
        await appendEvent(supabase, sessionId, 'assistant.text', { text: fast.text });
      } catch (logErr: any) {
        console.warn('[agent-v3 route] fast lane answered but could not log it:', logErr?.message || logErr);
      }
      console.log(`[agent-v3 route] fast lane "${fast.door}" answered ${prompt.slice(0, 40)} without a sandbox`);
      const fastStream = createUIMessageStream({
        execute: async ({ writer }) => {
          if (createdSession) writer.write({ type: 'data-session', data: { sessionId } });
          const textId = `t-${Date.now().toString(36)}`;
          writer.write({ type: 'text-start', id: textId });
          writer.write({ type: 'text-delta', id: textId, delta: fast.text });
          writer.write({ type: 'text-end', id: textId });
        },
      });
      return createUIMessageStreamResponse({ stream: fastStream });
    }
  } catch (fastErr: any) {
    console.warn('[agent-v3 route] fast lane skipped:', fastErr?.message || fastErr);
  }

  const stream = createUIMessageStream({
      execute: async ({ writer }) => {
        /**
         * If this request had to open the session, tell the client which one.
         *
         * Otherwise every message from a client that does not track session ids would open a fresh
         * session, and a conversation would fragment into one-session-per-message with no way to
         * resume any of them. The UI normally creates the session itself and passes it in; this is the
         * fallback path being honest about what it did.
         */
        if (createdSession) {
          writer.write({ type: 'data-session', data: { sessionId } });
        }
        const textId = `t-${Date.now().toString(36)}`;
        writer.write({ type: 'text-start', id: textId });
        const result = await runEngineSessionTurn({
          supabase,
          userId: subjectId,
          sessionId,
          prompt,
          userJwt,
          tenant: {
            businessName: profile?.business_name ?? null,
            timezone: profile?.timezone ?? null,
            capabilities: [],
          },
          onTextDelta: (delta) => {
            writer.write({ type: 'text-delta', id: textId, delta });
          },
        });

        writer.write({ type: 'text-end', id: textId });

        if (result.stopReason === 'error' || result.error) {
          writer.write({ type: 'error', errorText: result.error || 'The turn failed.' });
        }

        // Said out loud in the server log, because "it feels slow" was the only diagnosis v2 had.
        console.log(`[agent-v3 route] ${sessionId.slice(0, 8)} ${describeTurn(result)}`);
      },
      onError: (err: any) => {
        console.error('[agent-v3 route] stream failed:', err?.message || err);
        return 'Something went wrong mid-answer. The work completed so far is in the transcript.';
      },
    });

    return createUIMessageStreamResponse({ stream });
  } catch (err: any) {
    console.error('[agent-v3 route] failed:', err?.message || err);
    return NextResponse.json({ error: err?.message || 'Agent failed' }, { status: 500 });
  }
}
