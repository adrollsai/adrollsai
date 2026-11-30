/**
 * The durable worker's view of the v3 engine.
 *
 * WHY THIS EXISTS
 * ---------------
 * `scripts/worker.ts` drains queued runs with v2's `executeRunSlice`. Every run the product
 * schedules — routines, the morning briefing, a queued continuation after a slice budget ran out —
 * lands there. So without this file, "rebuilt for all users" would be false for the half of the
 * product that works while nobody is watching, and that half is where Nobogent actually earns its
 * keep.
 *
 * The interactive route and this adapter run the SAME turn (`runEngineOnClaimedRun`), deliberately:
 * a scheduled turn and a typed one must not behave differently, or the automation quietly becomes a
 * different agent with different habits.
 *
 * THE ONE PLACE A SERVICE KEY IS USED, AND WHAT IT IS USED FOR
 * -----------------------------------------------------------
 * A scheduled run has no browser session, so there is no user access token to hand the sandbox — and
 * the sandbox is useless without one, because row-level security answers to the token. So the worker
 * mints a genuine, short-lived, session-scoped token for the run's OWNER through the admin API, and
 * hands THAT to the sandbox. The service key never enters the sandbox and is never written anywhere:
 * it is used server-side, once, to create the narrow credential the fence depends on.
 *
 * If minting fails the run FAILS LOUDLY rather than proceeding with no credential. A turn that
 * silently runs without one would look like an agent that cannot read its own database, which is the
 * most confusing failure there is.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { appendEvent, loadEvents } from '../harness/store';
import { runEngineOnClaimedRun } from './session';

/**
 * What one bounded slice of a queued run reports back.
 *
 * This type used to live in `lib/agent/harness/runner.ts` and was imported from there. That file has
 * been deleted — it was the v2 loop, and every caller of it now runs the engine — so the shape it
 * defined for the WORKER's benefit moves here, next to the code that produces it. It is unchanged on
 * purpose: the cron route's retry, backoff and dead-letter logic is good and predates this rebuild.
 */
export interface SliceResult {
  status: 'completed' | 'failed' | 'cancelled' | 'queued' | 'dead';
  steps: number;
  /** Present when status === 'queued' — the loop state for the next slice. */
  checkpoint?: { messages: unknown[]; slices: number };
  error?: string;
  /** Retry backoff gate for the worker to persist. */
  nextAttemptAt?: string | null;
  /** Count this slice as a failed attempt. */
  incrementAttempt?: boolean;
}

export interface EngineSliceOptions {
  worker: string;
  /** Wall-clock budget for this slice, from the worker's own configuration. */
  budgetMs?: number;
  maxSteps?: number;
  /** How long the minted sandbox token should be usable for. */
  tokenTtlSeconds?: number;
}

/**
 * Mint a scoped access token for a user, server-side.
 *
 * Uses the documented admin flow — generate a magic link, exchange its token hash — rather than
 * hand-signing a JWT, so the token is indistinguishable from one a real login would produce and
 * carries no invented claims.
 */
export async function mintScopedToken(supabase: SupabaseClient, userId: string): Promise<string> {
  const { data: userRes, error: userErr } = await supabase.auth.admin.getUserById(userId);
  const email = userRes?.user?.email;
  if (userErr || !email) {
    throw new Error(`cannot mint a token: no email for ${userId} (${userErr?.message || 'not found'})`);
  }

  const { data: link, error: linkErr } = await supabase.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = (link as any)?.properties?.hashed_token;
  if (linkErr || !tokenHash) {
    throw new Error(`cannot mint a token: ${linkErr?.message || 'no hashed_token returned'}`);
  }

  const url = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url || !serviceKey) throw new Error('cannot mint a token: Supabase URL or service key is not configured');

  const res = await fetch(`${url}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: serviceKey },
    body: JSON.stringify({ type: 'magiclink', token_hash: tokenHash }),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!body?.access_token) {
    throw new Error(`cannot mint a token: verify returned HTTP ${res.status}`);
  }
  return String(body.access_token);
}

/**
 * The instruction this run should carry.
 *
 * A queued run stores its instruction in `goal`; a conversation continuation rebuilds it from the
 * log. Both are legitimate, and getting this wrong is the bug that dead-lettered 36 runs over 11
 * days in v2 — a run with a goal and no `user.message` rebuilt an empty conversation and was marked
 * dead without ever being attempted.
 */
async function instructionFor(supabase: SupabaseClient, run: any): Promise<string> {
  const goal = String(run?.goal || '').trim();
  if (goal) return goal;
  const events = await loadEvents(supabase, String(run?.session_id || ''), 0).catch(() => [] as any[]);
  for (let i = (events as any[]).length - 1; i >= 0; i--) {
    const ev: any = events[i];
    if (ev?.type === 'user.message') {
      const text = String(ev?.data?.text || '').trim();
      if (text) return text;
    }
  }
  return '';
}

/**
 * Execute one slice of a queued run on the v3 engine.
 *
 * Returns v2's `SliceResult` shape so the worker's existing persistence, retry, backoff and
 * dead-letter logic keeps working untouched. The run is NOT finished here — the worker owns
 * `finishRun`, and finishing twice would let a completed run be re-marked.
 */
/**
 * A failed slice must leave a sentence in the conversation.
 *
 * Measured on a real account: a creative task ran 90 tool calls, the workspace setup failed, the run
 * was recorded as failed — and the owner's screen stayed empty. Silence is the worst outcome there is,
 * because it is indistinguishable from "still working", "decided not to answer" and "the app is
 * broken". One honest line fixes all three.
 *
 * Best-effort by design: if this write fails there is nothing further to do, and it must not turn a
 * failed run into a crash.
 */
async function sayItFailed(supabase: SupabaseClient, sessionId: string, detail: string): Promise<void> {
  try {
    await appendEvent(supabase, sessionId, 'assistant.text', {
      text:
        'I could not finish that one. ' +
        detail +
        ' Nothing was claimed as done that I did not see for myself — say "try again" and I will pick it up from here.',
    });
  } catch {
    /* nothing more can be done for this run */
  }
}

export async function executeEngineSlice(
  supabase: SupabaseClient,
  run: any,
  opts: EngineSliceOptions
): Promise<SliceResult> {
  const sessionId = String(run?.session_id || '');
  const userId = String(run?.user_id || '');
  if (!sessionId || !userId) {
    return { status: 'dead', steps: 0, error: 'run is missing session_id or user_id', incrementAttempt: true };
  }

  const prompt = await instructionFor(supabase, run);
  if (!prompt) {
    return {
      status: 'dead',
      steps: 0,
      error: 'run has no instruction: no goal on the row and no user.message in the session log',
      incrementAttempt: true,
    };
  }

  let userJwt = '';
  try {
    userJwt = await mintScopedToken(supabase, userId);
  } catch (err: any) {
    // No credential means no turn. Failing here is honest; running anyway produces an agent that
    // "cannot see its data" and blames itself.
    const detail = String(err?.message || err).slice(0, 500);
    await sayItFailed(supabase, sessionId, 'The turn could not get a credential to read your account.');
    return { status: 'failed', steps: 0, error: detail, incrementAttempt: true };
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('business_name, timezone')
    .eq('id', userId)
    .maybeSingle();

  const result = await runEngineOnClaimedRun({
    supabase,
    userId,
    sessionId,
    prompt,
    userJwt,
    worker: opts.worker,
    tenant: { businessName: profile?.business_name ?? null, timezone: profile?.timezone ?? null },
    // A scheduled turn cannot ask a human a question mid-flight. Asking fails loudly, so a run that
    // needs a decision ends with a clear message instead of hanging until the lease expires.
    askHuman: async () => {
      throw new Error('This is a scheduled run with nobody watching, so a question cannot be answered. State what you need and finish.');
    },
    budgetMs: opts.budgetMs,
    maxSteps: opts.maxSteps,
    // The worker owns the terminal status: it carries backoff, attempt counting and `queued`
    // continuations, and a second finish here would overwrite them.
    ownsRunFinish: false,
    run: { id: String(run.id), session_id: sessionId },
  });

  const status: SliceResult['status'] =
    result.stopReason === 'cancelled'
      ? 'cancelled'
      : result.stopReason === 'error'
        ? 'failed'
        : 'completed';

  /**
   * AND THE SAME GUARANTEE AT THE OTHER EXIT.
   *
   * The loop already refuses to end a budget stop in silence, but an ERROR stop can still arrive with
   * no text — a provider failure, a sandbox that went away, a tool that threw where it could not be
   * caught. If nothing was said this turn, say it now.
   */
  if (status === 'failed' && !String(result.text ?? '').trim()) {
    await sayItFailed(supabase, sessionId, String(result.error || 'Something broke while I was working.'));
  }

  return {
    status,
    steps: result.steps,
    error: result.error,
    // A turn that ran out of steps or time has not failed — it has more to do. `queued` is what makes
    // a bounded slice into hours of work, and it is the same contract v2's runner used.
    ...(result.stopReason === 'steps' || result.stopReason === 'time' ? { status: 'queued' as const } : {}),
    incrementAttempt: status === 'failed',
  };
}
