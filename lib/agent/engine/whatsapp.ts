/**
 * The owner's WhatsApp bot, on the v3 engine.
 *
 * WHY THIS PATH MATTERS MOST
 * --------------------------
 * It was the last entry point still running the old agent, and the only one still holding a
 * **service-role** client. `processOwnerMessage` builds its own 100-line prompt, its own tool set and
 * its own `generateText` loop — a second agent, with god-mode database access, reached by any
 * message the owner sends from their phone.
 *
 * Two things follow from that. First, "rebuilt for all users" was false while it existed. Second,
 * and worse: the fence built for v3 (read-only repo, tenant-scoped token, RLS as the boundary) meant
 * nothing on this path, because this path did not use it. Porting it is what makes the fence true for
 * everyone rather than for people who happen to use the web app.
 *
 * WHAT IS KEPT, AND WHY
 * ---------------------
 * The WhatsApp-specific I/O stays where it was: transcription of voice notes, the media attachment
 * handling, and the webhook's own sending. This module only replaces the *thinking* — it hands the
 * message to the same engine the web app uses, and returns the reply text.
 *
 * THE ASYNC PROBLEM, SOLVED HONESTLY
 * ----------------------------------
 * A chat turn can block on a human answer; a WhatsApp turn cannot, because the owner is not sitting
 * there waiting on a socket. So `ask` is wired to return "your question will be in this reply; the
 * owner answers in their next message" rather than hanging or failing. Approvals work exactly as they
 * do everywhere else: a real pending row lands in the inbox and the grant arrives on a later turn.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createSession, listSessions } from '../harness/store';
import { runEngineSessionTurn } from './session';
import { mintScopedToken } from './worker';

export interface WhatsAppTurnInput {
  userId: string;
  /** The message, already transcribed if it arrived as a voice note. */
  messageText: string;
  fromPhone: string;
  /** Optional note about an attachment the webhook received, so the agent knows it exists. */
  attachmentNote?: string;
}

export interface WhatsAppTurnResult {
  text: string;
  sessionId?: string;
  steps?: number;
  stopReason?: string;
  error?: string;
}

/** The session title doubles as the conversation key for one phone number. */
const titleFor = (phone: string) => `WhatsApp · ${phone.replace(/\D/g, '').slice(-10)}`.slice(0, 120);

/**
 * One conversation per phone number, resumed rather than restarted.
 *
 * An owner who asks "how many leads?" and then "and this week?" is having ONE conversation, and the
 * second question only makes sense with the first in context. Creating a session per message would
 * make every reply a cold start — the v2 failure where "the second turn was not a first turn".
 */
async function conversationFor(supabase: SupabaseClient, userId: string, phone: string): Promise<string | null> {
  const title = titleFor(phone);
  try {
    const sessions = await listSessions(supabase, userId);
    const existing = (sessions ?? []).find((s: any) => String(s?.title || '') === title);
    if (existing?.id) return String(existing.id);
  } catch {
    /* fall through to creating one */
  }
  const created = await createSession(supabase, userId, { title });
  return created?.id ? String(created.id) : null;
}

/**
 * Run one inbound WhatsApp message through the v3 engine.
 *
 * Deliberately does NOT send anything. The webhook decides how to deliver the reply, exactly as
 * before, so this function is safe to call from a test.
 */
export async function processOwnerMessageV3(
  supabase: SupabaseClient,
  input: WhatsAppTurnInput
): Promise<WhatsAppTurnResult> {
  const { userId, messageText, fromPhone } = input;
  const prompt = `${messageText.trim()}${input.attachmentNote ? `\n\n[attachment: ${input.attachmentNote}]` : ''}`;
  if (!prompt.trim()) return { text: '', error: 'empty message' };

  const sessionId = await conversationFor(supabase, userId, fromPhone);
  if (!sessionId) return { text: '', error: 'could not open a conversation' };

  /**
   * A scoped token, minted exactly as the durable worker mints one. The service key is used here,
   * server-side, only to produce that narrow credential — it never reaches the sandbox, and the
   * queries the agent runs are answered by RLS for this owner alone.
   */
  let userJwt = '';
  try {
    userJwt = await mintScopedToken(supabase, userId);
  } catch (err: any) {
    return { text: '', sessionId, error: `could not mint a scoped credential: ${err?.message || err}` };
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('business_name, timezone')
    .eq('id', userId)
    .maybeSingle();

  const result = await runEngineSessionTurn({
    supabase,
    userId,
    sessionId,
    prompt,
    userJwt,
    worker: 'engine-v3-whatsapp',
    leaseSeconds: 600,
    tenant: {
      businessName: profile?.business_name ?? null,
      timezone: profile?.timezone ?? null,
      // Said explicitly, because this surface has different physics from the web chat and a model
      // that does not know that will write a wall of markdown into a text message.
      disclaimer:
        'You are replying on WhatsApp: keep it short, plain sentences, no markdown tables or headings, ' +
        'no emoji unless the person used one first. The owner reads this on a phone.',
    },
    /**
     * A question cannot block a WhatsApp turn. Returning an instruction instead of hanging means the
     * agent ends its reply with the question, and the owner answers in their next message — which is
     * how a conversation on this channel actually works.
     */
    askHuman: async ({ question }) =>
      `You cannot wait for an answer on this channel. End your reply by asking exactly this, in one short sentence: "${question}"`,
  });

  return {
    text: result.text || '',
    sessionId,
    steps: result.steps,
    stopReason: result.stopReason,
    error: result.error,
  };
}
