/**
 * DO NOT DIAL A PHONE IF THE AI ON THE OTHER END CANNOT SPEAK.
 *
 * THE INCIDENT THIS EXISTS FOR
 * Gemini's prepaid credits ran out. Nothing checked before dialling, so outbound Vobiz calls
 * kept being placed: the phone rang, the prospect picked up, the carrier started billing minutes,
 * and then the voice bridge could not get a single word out of Gemini. Every one of those calls
 * cost real telephony money to deliver silence, and from the owner's side they looked like normal
 * calls that simply went nowhere.
 *
 * The AI is the reason the call exists. If it cannot answer, the call must not be placed — the
 * same rule already applied to the tenant's own credit balance two steps above this in
 * `triggerVobizOutboundCall`.
 *
 * HOW "HAS BALANCE" IS DECIDED
 *  1. A real failure is authoritative and free: anything that reported a credit/quota error marks
 *     the provider down for DOWN_FOR_MS. That is learned from calls the app already makes.
 *  2. Otherwise a one-token probe proves the wallet, cached for PROBE_TTL_MS so a campaign of 200
 *     dials makes one probe rather than 200.
 *
 * IT FAILS CLOSED ONLY ON EVIDENCE. A definite "no credit" (402, RESOURCE_EXHAUSTED, billing)
 * refuses the dial. A network blip or a provider timeout does NOT: refusing every call because a
 * probe timed out would turn a provider hiccup into a total outage of the customer's phone system,
 * and the dial itself is the thing that would tell us. That case is logged, not enforced.
 */

export interface AiVoiceReadiness {
  ok: boolean;
  /** One line a human can act on. Empty when ok. */
  reason: string;
  /** Where the verdict came from, so a refusal can be trusted or argued with. */
  source: 'probe' | 'recent-failure' | 'unknown';
  /** ISO timestamp of the check that produced this verdict. */
  checkedAt: string;
}

const PROBE_TTL_MS = 2 * 60 * 1000;
/** How long a real credit failure keeps the dialler shut. Short enough to self-heal after a top-up. */
const DOWN_FOR_MS = 15 * 60 * 1000;
const PROBE_TIMEOUT_MS = 8_000;

/** Same model family the voice path and the copy path use; the WALLET is account-wide, not per-model. */
const PROBE_MODEL = String(process.env.GEMINI_PROBE_MODEL || 'gemini-2.5-flash').trim();

let cached: { at: number; verdict: AiVoiceReadiness } | null = null;
let downUntil = 0;
let downReason = '';

/** Does this provider error mean "there is no money", rather than "that request was wrong"? */
export function isGeminiCreditError(message: string): boolean {
  const m = String(message || '');
  return (
    /prepayment credits (are )?depleted/i.test(m) ||
    /RESOURCE_EXHAUSTED/i.test(m) ||
    /billing/i.test(m) ||
    /insufficient (funds|credit|quota)/i.test(m) ||
    /\b402\b|payment required/i.test(m) ||
    /quota exceeded/i.test(m)
  );
}

/**
 * Record a real credit failure seen by ANY Gemini caller, so the dialler stops dialling without
 * waiting for its own probe. Cheap, synchronous and safe to call from a catch block.
 */
export function markGeminiOutOfCredit(message: string): void {
  if (!isGeminiCreditError(message)) return;
  downUntil = Date.now() + DOWN_FOR_MS;
  downReason = String(message || '').slice(0, 300);
  cached = null;
  console.warn(`[AI VOICE GATE] Gemini marked unavailable for ${DOWN_FOR_MS / 60000} min: ${downReason}`);
}

/** Test seam: forget everything learned so far. */
export function resetGeminiGate(): void {
  cached = null;
  downUntil = 0;
  downReason = '';
}

function geminiKey(): string {
  const raw = process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY || '';
  return raw.replace(/^["']|["']$/g, '').trim();
}

/**
 * Ask Google whether this key can still generate. One token, real request, no SDK.
 * Returns null when we genuinely cannot tell (no key configured, network down, timeout).
 */
async function probeGemini(): Promise<AiVoiceReadiness | null> {
  const key = geminiKey();
  if (!key) {
    return {
      ok: false,
      reason:
        'No Gemini key is configured for this deployment, so an AI voice call could connect and then ' +
        'say nothing. Set GOOGLE_GENERATIVE_AI_API_KEY before dialling.',
      source: 'probe',
      checkedAt: new Date().toISOString(),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(PROBE_MODEL)}:generateContent?key=${encodeURIComponent(key)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: 'ok' }] }],
          generationConfig: { maxOutputTokens: 1 },
        }),
        signal: controller.signal,
      },
    );

    if (res.ok) {
      return { ok: true, reason: '', source: 'probe', checkedAt: new Date().toISOString() };
    }

    const body = await res.text().catch(() => '');
    const detail = `${res.status} ${res.statusText}`.trim();
    const combined = `${detail} ${body}`;

    /**
     * A 400 IS NOT A VERDICT BY ITSELF.
     *
     * `models/…-live-preview` answers 400 "only supports real-time bidirectional streaming" to
     * generateContent — a perfectly healthy wallet and a perfectly unusable check. Treating that
     * as "AI unavailable" would refuse every dial in the product. So a 400 is only damning when it
     * is about the KEY (auth/billing); otherwise the request reached Google, authentication was
     * accepted and only our probe shape was wrong, which is not evidence about the wallet.
     */
    if (res.status === 400 && !/api[_ ]?key|credential|billing|payment|depleted|exhausted/i.test(combined)) {
      console.warn(`[AI VOICE GATE] Probe shape rejected (${detail}) — inconclusive, allowing the dial.`);
      return null;
    }

    return {
      ok: false,
      reason: isGeminiCreditError(combined)
        ? `Gemini is out of credit (${detail}), so a call placed now would connect and stay silent. Top up the Google AI Studio billing and calls resume automatically.`
        : `Gemini refused the check (${detail}). A call placed now might not be answered by the AI, so it was not placed.`,
      source: 'probe',
      checkedAt: new Date().toISOString(),
    };
  } catch (err: any) {
    // Could not tell. Do not stop the customer's phone system over a probe timeout.
    console.warn(`[AI VOICE GATE] Gemini probe inconclusive (${err?.message || err}) — allowing the dial.`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Is the AI able to hold a conversation right now?
 *
 * `force` skips the cache — for an operator-facing check or a campaign start.
 */
export async function assertAiVoiceReady(opts: { force?: boolean } = {}): Promise<AiVoiceReadiness> {
  const now = Date.now();

  // A recently seen, real credit failure wins over any cached success.
  if (downUntil > now) {
    return {
      ok: false,
      reason:
        `AI voice is paused: Gemini reported no credit ${Math.ceil((downUntil - now) / 60000)} min ago, ` +
        `and a call placed now would connect and stay silent. ${downReason ? `Provider said: ${downReason}` : ''}`.trim(),
      source: 'recent-failure',
      checkedAt: new Date().toISOString(),
    };
  }

  if (!opts.force && cached && now - cached.at < PROBE_TTL_MS) {
    return cached.verdict;
  }

  const verdict = await probeGemini();
  if (!verdict) {
    // Unknown: allow, but do not cache a guess.
    return { ok: true, reason: '', source: 'unknown', checkedAt: new Date().toISOString() };
  }

  cached = { at: now, verdict };
  if (!verdict.ok && isGeminiCreditError(verdict.reason)) {
    downUntil = now + DOWN_FOR_MS;
    downReason = verdict.reason;
  }
  if (!verdict.ok) console.warn(`[AI VOICE GATE] Refusing to dial: ${verdict.reason}`);
  return verdict;
}
