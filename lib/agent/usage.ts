/**
 * Usage metering for the agent.
 *
 * The agent previously charged the user nothing at all — not model tokens, not
 * sandbox time, not a single Grok video — while an 8s 720p clip alone costs us
 * ~₹16. This module accumulates measured usage during a turn/slice and settles
 * it once, at cost x 2, through the existing `deductCreditsByCost` ledger.
 *
 * Design notes:
 *  - Accumulation is per-turn state set by the entry point (chat route or the
 *    durable runner), the same pattern as the turn deadline. Serverless
 *    instances handle one request at a time in practice.
 *  - Settling is best-effort: a billing failure must never break the user's task,
 *    so every settle path is wrapped and only logged.
 *  - Nothing is charged when the meter is empty, so read-only turns are free.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  priceForTextModel,
  SANDBOX_INR_PER_SECOND,
  mediaPrice,
} from './pricing';

export interface UsageLine {
  label: string;
  costInr: number;
  detail: string;
}

/**
 * WHERE THE PROVIDER PUTS THE CACHE-HIT COUNT.
 *
 * This is the single most expensive detail in the whole meter. DeepSeek bills cached
 * input at ~$0.006/1M and fresh input at ~$0.30/1M — a 50x difference — and an agent
 * turn sends a stable ~10k-token prefix (system prompt, house skills, the schema map)
 * on every one of its ~20 steps. Billed as "fresh" that prefix costs 50x what it needs
 * to; billed correctly it is almost free, which is the difference between a task costing
 * ₹3 and ₹0.30.
 *
 * Every provider we use spells it differently, and the AI SDK's own normalisation has
 * moved between versions, so this reads every shape we have seen rather than trusting
 * one. Anything unrecognised falls back to "all input is fresh", which OVERCHARGES — so
 * the failure mode is loud in the ledger (a cache hit rate of 0%) rather than silently
 * under-billing us.
 */
function firstFiniteNumber(candidates: unknown[]): number {
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

export interface TokenSplit {
  /** Input tokens served from the provider's prompt cache. */
  cacheRead: number;
  /** Input tokens billed at the full (uncached) rate. */
  fresh: number;
  /** Output tokens. */
  output: number;
}

export function readTokenSplit(usage: any): TokenSplit {
  if (!usage) return { cacheRead: 0, fresh: 0, output: 0 };

  const cacheRead = firstFiniteNumber([
    usage?.inputTokenDetails?.cacheReadTokens,
    usage?.inputTokenDetails?.cachedTokens,
    usage?.inputTokensDetails?.cachedTokens,
    usage?.cachedInputTokens,
    usage?.promptTokensDetails?.cachedTokens,
    usage?.prompt_tokens_details?.cached_tokens,
    usage?.cache_read_input_tokens,
    usage?.prompt_cache_hit_tokens,
  ]);

  const explicitFresh = firstFiniteNumber([
    usage?.inputTokenDetails?.noCacheTokens,
    usage?.prompt_cache_miss_tokens,
  ]);

  const output = firstFiniteNumber([usage?.outputTokens, usage?.completionTokens]);
  const totalInput = firstFiniteNumber([usage?.inputTokens, usage?.promptTokens]);

  // `inputTokens` includes the cached part; when a provider reports only the fresh
  // count, derive the total from the two halves.
  const fresh = explicitFresh > 0 ? explicitFresh : Math.max(0, totalInput - cacheRead);

  return { cacheRead, fresh, output };
}

export class UsageMeter {
  readonly lines: UsageLine[] = [];

  /** Running totals, so a settle can report the turn's real cache-hit rate. */
  private tokens: TokenSplit = { cacheRead: 0, fresh: 0, output: 0 };

  add(line: UsageLine) {
    if (!Number.isFinite(line.costInr) || line.costInr <= 0) return;
    this.lines.push(line);
  }

  /**
   * Model tokens. Cache hits and misses are priced separately — DeepSeek's
   * cached input is ~50x cheaper, and nearly all of an agent turn's input is
   * cache hits, so lumping them together would overcharge by an order of
   * magnitude.
   */
  addModelUsage(modelId: string, usage: any) {
    if (!usage) return;
    const price = priceForTextModel(modelId);
    const { cacheRead, fresh, output } = readTokenSplit(usage);

    this.tokens.cacheRead += cacheRead;
    this.tokens.fresh += fresh;
    this.tokens.output += output;

    const cost =
      (cacheRead / 1000) * price.cacheHitPer1k +
      (fresh / 1000) * price.cacheMissPer1k +
      (output / 1000) * price.outputPer1k;

    this.add({
      label: 'model tokens',
      costInr: cost,
      detail: `${modelId}: in ${cacheRead} cached + ${fresh} fresh, out ${output}`,
    });
  }

  addSandboxSeconds(seconds: number, note = '') {
    this.add({
      label: 'sandbox compute',
      costInr: Math.max(0, seconds) * SANDBOX_INR_PER_SECOND,
      detail: `${seconds.toFixed(1)}s E2B${note ? ` (${note})` : ''}`,
    });
  }

  /** Media model call. `units` is seconds of video, 1k chars of speech, or 1 image. */
  addMedia(key: string, units: number, note = '') {
    const p = mediaPrice(key);
    const cost = p.per !== undefined ? p.per * units : (p.each || 0) * units;
    this.add({
      label: `media: ${key}`,
      costInr: cost,
      detail: `${units} unit(s)${p.estimated ? ' [estimated rate]' : ''}${note ? ` — ${note}` : ''}`,
    });
  }

  totalInr(): number {
    return this.lines.reduce((sum, l) => sum + l.costInr, 0);
  }

  tokenSplit(): TokenSplit {
    return { ...this.tokens };
  }

  /**
   * Share of input tokens served from cache, 0–1. A turn that reports 0% while sending
   * more than a couple of thousand input tokens is the signal that either the provider
   * stopped caching or the usage shape changed — the two ways this meter can silently
   * start overcharging by ~50x on input.
   */
  cacheHitRate(): number {
    const total = this.tokens.cacheRead + this.tokens.fresh;
    return total > 0 ? this.tokens.cacheRead / total : 0;
  }

  isEmpty(): boolean {
    return this.lines.length === 0;
  }

  summary(): string {
    if (this.isEmpty()) return 'no billable usage';
    return this.lines.map((l) => `${l.label} ₹${l.costInr.toFixed(4)}`).join('; ');
  }
}

// ── per-turn meter ────────────────────────────────────────────────────────
let activeMeter: UsageMeter | null = null;

export function startUsageMeter(): UsageMeter {
  activeMeter = new UsageMeter();
  return activeMeter;
}

export function currentUsageMeter(): UsageMeter | null {
  return activeMeter;
}

export function clearUsageMeter(): void {
  activeMeter = null;
}

/** Attribute usage from a nested tool call to the turn in progress. */
export function meterOf(): UsageMeter | null {
  return activeMeter;
}

/**
 * Charge the meter's total at 2x margin. Never throws: a billing problem must
 * not take down a task the user is watching.
 *
 * The service-role client is created HERE rather than passed in. Callers sit in
 * request-scoped code holding a cookie/session client, and a credit write is to
 * `profiles` plus the `credit_transactions` ledger for the PRIMARY (possibly
 * parent/agency) account — which the session client cannot touch. Passing it in
 * meant charges silently failed under RLS.
 */
/**
 * A service-role client for the credit deduction, or null when billing is not configured.
 *
 * WHY THIS IS NO LONGER A LAZY `require`
 * -------------------------------------
 * It used to be `require('@supabase/supabase-js')` inside a try/catch, "so this module stays usable in
 * scripts that only want the pricing maths". In an ES module `require` does not exist: it threw, the
 * catch returned null, and every settle logged `no service-role client, cannot charge` as a warning on
 * a path that is best-effort by design — so nobody noticed that NO AGENT TURN HAS EVER BEEN BILLED,
 * under either version of the agent.
 *
 * A static import costs nothing at runtime (the SDK is already in the bundle wherever this module is
 * used) and cannot fail this way.
 */
function adminClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  try {
    return createClient(url, key, { auth: { persistSession: false } });
  } catch (err: any) {
    console.warn(`[Agent usage] could not build the billing client: ${err?.message || err}`);
    return null;
  }
}

export async function settleUsage(
  userId: string,
  meter: UsageMeter | null,
  label: string
): Promise<{ charged: number; costInr: number } | null> {
  if (!meter || meter.isEmpty()) return null;
  const costInr = meter.totalInr();
  if (costInr <= 0) return null;

  const credits = Math.round(costInr * 2 * 100) / 100;
  const tokens = meter.tokenSplit();
  const hitRate = Math.round(meter.cacheHitRate() * 100);
  // Always reported: a 0% cache-hit rate on a large prompt is the one number that tells
  // you the meter is overcharging input by ~50x, and it is invisible in the total.
  console.log(
    `[Agent usage] ${label} tokens: ${tokens.cacheRead} cached / ${tokens.fresh} fresh / ` +
      `${tokens.output} out — cache hit ${hitRate}% of input`
  );

  const admin = adminClient();
  if (!admin) {
    console.warn(`[Agent usage] ${label}: no service-role client, cannot charge ₹${costInr.toFixed(4)}`);
    return { charged: 0, costInr };
  }

  try {
    const { deductCreditsByCost } = await import('@/utils/credits');
    const ok = await deductCreditsByCost(
      admin,
      userId,
      costInr,
      'ai_generation',
      `${label} — ${meter.summary()}`.slice(0, 500)
    );
    console.log(
      `[Agent usage] ${label}: cost ₹${costInr.toFixed(4)} -> ${credits} credits (${ok ? 'charged' : 'FAILED'}) | ${meter.summary()}`
    );
    return { charged: ok ? credits : 0, costInr };
  } catch (err: any) {
    console.warn(`[Agent usage] settle failed for ${label}: ${err?.message || err}`);
    return { charged: 0, costInr };
  }
}

/**
 * A CEILING FOR ONE TURN, in credits. 0 (the default) means no ceiling.
 *
 * Read tasks — "how many leads came in yesterday", "what did I spend this week" — are the
 * bulk of what an owner asks, they touch no media and no sandbox, and a well-behaved turn
 * settles around 1–6 credits. A turn that reaches a ceiling is usually looping or
 * re-reading the same thing, and letting it run to its step budget is how a single
 * question turned into 31 credits. Set AGENT_TURN_CREDIT_CAP to switch it on; the meter
 * is checked between steps, so the work already done is still billed.
 */
export const TURN_CREDIT_CAP = Math.max(
  0,
  Number((process.env.AGENT_TURN_CREDIT_CAP || '').replace(/^["']|["']$/g, '').trim() || 0)
);

/** Has this turn spent more than its ceiling? */
export function overTurnCeiling(meter: UsageMeter | null): boolean {
  if (!meter || TURN_CREDIT_CAP <= 0) return false;
  // cost is in rupees; credits carry the 2x margin
  return meter.totalInr() * 2 >= TURN_CREDIT_CAP;
}

/**
 * What a media generation will cost in CREDITS (already at the 2x margin), so
 * expensive tools can refuse to start when the balance cannot cover them.
 */
export function estimateMediaCredits(key: string, units: number): number {
  const p = mediaPrice(key);
  const costInr = p.per !== undefined ? p.per * units : (p.each || 0) * units;
  return Math.round(costInr * 2 * 100) / 100;
}

/**
 * Pre-flight check for starting a TURN, not just a media tool.
 *
 * Media generation was already gated, so a zero-balance account could not buy a video —
 * but it could still send messages, and a real background run proved it: the model turn
 * executed, we paid for it, and the charge was refused afterwards with "Overdraft
 * prevented". An open tap is worse than a wrong number, so a turn refuses to start on an
 * empty wallet.
 *
 * Deliberately generous: any positive balance runs, and the check fails OPEN on a
 * database error so a billing hiccup cannot lock a paying customer out of the app.
 */
export async function canStartTurn(
  userId: string,
  minCredits = 0.5
): Promise<{ ok: boolean; reason?: string }> {
  const admin = adminClient();
  if (!admin) return { ok: true };
  try {
    const { hasEnoughCredits } = await import('@/utils/credits');
    const enough = await hasEnoughCredits(admin, userId, minCredits);
    if (enough) return { ok: true };
    return {
      ok: false,
      reason:
        'This account has run out of credits, so the agent cannot start a new task. ' +
        'Top up in dashboard usage and send the message again — nothing was lost.',
    };
  } catch (err: any) {
    console.warn(`[Agent usage] turn affordability check failed, allowing: ${err?.message || err}`);
    return { ok: true };
  }
}

/**
 * Pre-flight balance check for an expensive tool.
 *
 * Without this a user with an empty wallet could still trigger a ₹16 Grok video
 * and we would eat the cost, because settlement happens after the fact.
 */
export async function canAfford(
  userId: string,
  creditsNeeded: number
): Promise<{ ok: boolean; reason?: string }> {
  if (!Number.isFinite(creditsNeeded) || creditsNeeded <= 0) return { ok: true };
  const admin = adminClient();
  if (!admin) return { ok: true }; // fail open rather than block a working user
  try {
    const { hasEnoughCredits } = await import('@/utils/credits');
    const enough = await hasEnoughCredits(admin, userId, creditsNeeded);
    if (enough) return { ok: true };
    return {
      ok: false,
      reason: `This needs about ${creditsNeeded.toFixed(2)} credits and the account balance cannot cover it. Top up in dashboard usage, or ask for a cheaper option (e.g. an image instead of a video).`,
    };
  } catch (err: any) {
    console.warn(`[Agent usage] affordability check failed, allowing: ${err?.message || err}`);
    return { ok: true };
  }
}
