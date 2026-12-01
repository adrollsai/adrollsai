import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * A campaign's real progress, and the four things a person must be able to do about it.
 *
 * THE FAILURE THIS FIXES
 * A Blue Square Infra broadcast created 16,317 recipients. 122 were delivered and then Meta answered
 * 131042 — "business eligibility payment issue" — for every remaining send. The worker paused the
 * campaign (correct) and then left 14,173 rows at `pending`, wrote the reason only into each failed
 * row's error text, and the screen counted a capped 1,000-row page and said "1,000 recipients, 122
 * sent". Nothing could be resumed, retried or cancelled from the product.
 *
 * So: counts come from exact head-counts (never a capped page), the reason for stopping is stored on
 * the campaign, and the four operator actions exist: resume, retry failures, cancel, and block the
 * ones that can never be sent.
 */

export const RECIPIENTS = 'whatsapp_broadcast_recipients';
export const BROADCASTS = 'whatsapp_broadcasts';

/** How many attempts a recipient gets before a recoverable failure becomes final. */
export const MAX_SEND_ATTEMPTS = 3;

/** Errors worth trying again: throttling, transient provider/BFF failures. */
const RETRYABLE_CODES = new Set([4, 2, 130429, 131056, 429, 500, 502, 503, 504]);

/**
 * Errors that mean STOP THE WHOLE CAMPAIGN: nothing else will get through either, and continuing
 * only burns through the recipient list marking rows failed for a reason the owner has to fix at
 * Meta. 131042 is the payment/eligibility refusal that started this.
 */
const FATAL_CODES = new Set([131042, 130497, 131031, 368, 190, 200, 10, 100, 102, 80007]);

export type RecipientStatus = 'pending' | 'processing' | 'sent' | 'failed' | 'blocked' | 'clicked' | 'delivered' | 'read';

export function isRetryableError(code: number | null | undefined, message: string | null | undefined): boolean {
  if (code != null && RETRYABLE_CODES.has(Number(code))) return true;
  const text = String(message ?? '');
  return /rate limit|temporarily|try again|timeout|timed out|unavailable|too many/i.test(text);
}

export function isFatalError(code: number | null | undefined, message: string | null | undefined): boolean {
  if (code != null && FATAL_CODES.has(Number(code))) return true;
  const text = String(message ?? '');
  return /131042|payment|eligibility|business account|permission|not authorized|access token|131047|re-engagement/i.test(text);
}

/**
 * A message a person can act on, from Meta's own words.
 *
 * The raw text ("Error 131042: Business eligibility payment issue") is technically correct and
 * practically useless: it does not say what to do, or that every remaining send will fail the same
 * way. These are the cases that actually happen.
 */
export function explainMetaError(code: number | string | null | undefined, message: string | null | undefined): string {
  const text = String(message ?? '');
  const n = code == null ? null : Number(code);

  if (n === 131042 || /131042|eligibility|payment/i.test(text)) {
    return (
      'Meta refused this message because the WhatsApp Business account has a payment or eligibility ' +
      'problem (error 131042). Every remaining send will fail the same way until that is fixed in ' +
      'Meta Business Manager → WhatsApp Manager → Account health / Payment settings.'
    );
  }
  if (n === 131047 || /131047|re-engagement/i.test(text)) {
    return 'Meta only allows an approved template outside the 24-hour window (error 131047).';
  }
  if (n === 131026) return 'That number cannot receive WhatsApp messages (131026).';
  /**
   * The codes that come back in bulk and used to arrive as Meta's own words only, which say nothing
   * about whether the owner can do anything. Each of these is a different decision.
   */
  if (n === 130472) {
    return (
      "Meta is holding this person out of marketing messages as part of an experiment (130472). " +
      'Nothing is wrong with the campaign; they cannot be reached by a template until Meta releases them.'
    );
  }
  if (n === 131000) {
    return 'Meta had a fault of its own on this send (131000). Retrying is reasonable — it is not the campaign.';
  }
  if (n === 2 || n === 131016) {
    return 'WhatsApp was temporarily unavailable for this message (2/131016). Retrying usually clears it.';
  }
  if (n === 131053 || /media/i.test(text) && /upload/i.test(text)) {
    return 'Meta could not fetch the media attached to this message (131053). Check the header file is publicly reachable.';
  }
  if (n === 132012 || /template.*(paused|disabled)/i.test(text)) {
    return 'Meta has paused this template. Open WhatsApp Manager and check the template health.';
  }
  if (n === 131049) {
    return (
      'Meta withheld this marketing template for this person: they have received too many marketing ' +
      'messages recently (131049). It is per-recipient, not a problem with the campaign.'
    );
  }
  if (n === 132000 || n === 132001) return 'The template does not exist in that language on this WABA (132000/132001).';
  if (n === 132005) return 'The template is missing a parameter value it needs (132005).';
  if (n === 130429 || n === 131056 || n === 429) {
    return 'Meta is rate-limiting this number (130429/131056). The rest will be retried automatically with backoff.';
  }
  if (n === 190 || n === 200 || n === 10 || n === 100 || n === 102) {
    return 'The WhatsApp access token is invalid or lacks permission (190/200). Reconnect WhatsApp in settings.';
  }
  return text || 'Meta refused the message without a reason.';
}

export interface BroadcastCounts {
  total: number;
  sent: number;
  failed: number;
  pending: number;
  processing: number;
  blocked: number;
  /** Everything that will not be attempted again. */
  done: number;
  percentComplete: number;
}

async function countByStatus(supabase: SupabaseClient, broadcastId: string, status: RecipientStatus): Promise<number> {
  const { count } = await supabase
    .from(RECIPIENTS)
    .select('id', { count: 'exact', head: true })
    .eq('broadcast_id', broadcastId)
    .eq('status', status);
  return count ?? 0;
}

/**
 * Statuses that mean the message WAS delivered.
 *
 * `sent` only counted rows still reading exactly 'sent'. A recipient who taps a button is later
 * marked `clicked` — so the more the campaign worked, the lower its delivered count fell. Measured on
 * a real campaign: 3 recipients, all `clicked`, reported as "0 sent, 0 failed, 0 pending" and treated
 * as a legacy campaign with no records at all. A successful send must never disappear from the
 * delivered column because the person engaged with it.
 */
const DELIVERED_STATUSES: RecipientStatus[] = ['sent', 'delivered', 'read', 'clicked'];

/**
 * Exact counts, in parallel.
 *
 * `count: 'exact', head: true` is the whole point: selecting the rows and counting them in JS caps at
 * the database's max-rows (1,000 here), which is exactly how a 16,317-recipient campaign reported
 * itself as 1,000.
 *
 * `total` is a head-count of ALL rows, not the sum of the statuses we happen to know: a status this
 * build has never heard of (a provider webhook writing `read`, say) must still count as a recipient,
 * otherwise the percentages are computed against a shrinking denominator.
 */
export async function exactCounts(supabase: SupabaseClient, broadcastId: string): Promise<BroadcastCounts> {
  const [delivered, failed, pending, processing, blocked, total] = await Promise.all([
    (async () => {
      let sum = 0;
      for (const status of DELIVERED_STATUSES) sum += await countByStatus(supabase, broadcastId, status);
      return sum;
    })(),
    countByStatus(supabase, broadcastId, 'failed'),
    countByStatus(supabase, broadcastId, 'pending'),
    countByStatus(supabase, broadcastId, 'processing'),
    countByStatus(supabase, broadcastId, 'blocked'),
    (async () => {
      const { count } = await supabase
        .from(RECIPIENTS)
        .select('id', { count: 'exact', head: true })
        .eq('broadcast_id', broadcastId);
      return count ?? 0;
    })(),
  ]);
  const sent = delivered;
  const allRows = Math.max(total, sent + failed + pending + processing + blocked);
  const done = sent + failed + blocked;
  return {
    total: allRows,
    sent,
    failed,
    pending,
    processing,
    blocked,
    done,
    percentComplete: allRows ? Math.round((done / allRows) * 100) : 0,
  };
}

/** Store the counters on the campaign so the list can render progress without five counts per row. */
export async function refreshBroadcastStats(supabase: SupabaseClient, broadcastId: string): Promise<BroadcastCounts> {
  const counts = await exactCounts(supabase, broadcastId);
  await supabase
    .from(BROADCASTS)
    .update({
      total_recipients: counts.total,
      sent_count: counts.sent,
      failed_count: counts.failed,
      pending_count: counts.pending + counts.processing,
      blocked_count: counts.blocked,
      last_progress_at: new Date().toISOString(),
    })
    .eq('id', broadcastId);
  return counts;
}

export interface PauseInput {
  reason: string;
  /** Also stop trying the remaining rows: they cannot succeed until the reason is fixed. */
  blockRemaining?: boolean;
}

/** Stop a campaign, recording exactly why — this is what the UI shows the owner. */
export async function pauseBroadcast(
  supabase: SupabaseClient,
  broadcastId: string,
  input: PauseInput
): Promise<{ blocked: number }> {
  await supabase
    .from(BROADCASTS)
    .update({ status: 'paused', pause_reason: input.reason })
    .eq('id', broadcastId);

  let blocked = 0;
  if (input.blockRemaining !== false) {
    blocked = await blockPending(supabase, broadcastId, input.reason);
  }
  await refreshBroadcastStats(supabase, broadcastId);
  return { blocked };
}

/**
 * Mark the untouched rows `blocked` instead of leaving them `pending` for ever.
 *
 * A paused campaign with 14,000 pending rows looks like work still to do; blocked rows with the
 * reason attached are the truth: they will not be sent until the account problem is fixed.
 */
export async function blockPending(supabase: SupabaseClient, broadcastId: string, reason: string): Promise<number> {
  const { data } = await supabase
    .from(RECIPIENTS)
    .update({ status: 'blocked', error_message: reason, updated_at: new Date().toISOString() })
    .eq('broadcast_id', broadcastId)
    .in('status', ['pending', 'processing'])
    .select('id');
  return (data ?? []).length;
}

/**
 * Put a paused campaign back to work.
 *
 * Blocked rows go back to pending (the owner is asserting the problem is fixed); sent rows are left
 * alone, so a resume can never re-message somebody who already got it.
 */
export async function resumeBroadcast(
  supabase: SupabaseClient,
  broadcastId: string,
  opts: { includeBlocked?: boolean } = {}
): Promise<{ requeued: number }> {
  let requeued = 0;
  if (opts.includeBlocked !== false) {
    const { data } = await supabase
      .from(RECIPIENTS)
      .update({ status: 'pending', error_message: null, next_attempt_at: null, attempts: 0, updated_at: new Date().toISOString() })
      .eq('broadcast_id', broadcastId)
      .eq('status', 'blocked')
      .select('id');
    requeued = (data ?? []).length;
  }
  await supabase
    .from(BROADCASTS)
    .update({ status: 'processing', pause_reason: null })
    .eq('id', broadcastId);
  await refreshBroadcastStats(supabase, broadcastId);
  return { requeued };
}

/** Retry the rows that failed, giving each its attempts back. */
export async function retryFailed(supabase: SupabaseClient, broadcastId: string): Promise<{ requeued: number }> {
  const { data } = await supabase
    .from(RECIPIENTS)
    .update({ status: 'pending', error_message: null, error_code: null, next_attempt_at: null, attempts: 0, updated_at: new Date().toISOString() })
    .eq('broadcast_id', broadcastId)
    .eq('status', 'failed')
    .select('id');
  const requeued = (data ?? []).length;
  if (requeued) {
    await supabase.from(BROADCASTS).update({ status: 'processing', pause_reason: null }).eq('id', broadcastId);
  }
  await refreshBroadcastStats(supabase, broadcastId);
  return { requeued };
}

/** Stop a campaign for good: anything not yet sent is blocked with the reason. */
export async function cancelBroadcast(supabase: SupabaseClient, broadcastId: string, reason = 'Cancelled by the owner'): Promise<{ blocked: number }> {
  const blocked = await blockPending(supabase, broadcastId, reason);
  await supabase
    .from(BROADCASTS)
    .update({ status: 'cancelled', pause_reason: reason })
    .eq('id', broadcastId);
  await refreshBroadcastStats(supabase, broadcastId);
  return { blocked };
}

/**
 * The campaign's final status, from its counts.
 *
 * "sent" must not be written when nothing was delivered — that is how a completely refused campaign
 * came to read as a successful one.
 */
export function finalStatusFor(counts: BroadcastCounts): 'sent' | 'partial' | 'failed' | 'processing' {
  if (counts.pending > 0 || counts.processing > 0) return 'processing';
  if (counts.total === 0) return 'sent';
  if (counts.sent === 0 && counts.failed > 0) return 'failed';
  if (counts.failed > 0 || counts.blocked > 0) return 'partial';
  return 'sent';
}

/**
 * WHY A FINISHED CAMPAIGN LOST PEOPLE — grouped by Meta's own code, in words the owner can act on.
 *
 * THE MEASURED PROBLEM
 * --------------------
 * Three broadcasts in four days ended like this: 1,448 recipients, 443 delivered, 1,004 "failed". The
 * screen printed "1,004 failed" in red and stopped there. Every one of those four days produced the same
 * question — *"why did a thousand people fail?"* — and the answer was in the data the whole time:
 *
 *   30 Nov, 1,004 failed: 523 × 131049 (marketing frequency cap), 155 × 131026 (unreachable number),
 *                          8 × 130472 (Meta experiment), 1 × 131047 (outside the 24-hour window)
 *   01 Dec,   685 failed: 276 × 131049, 163 × 131026, 11 × 130472
 *   28 Nov,   587 failed: 562 × 131049, 182 × 131026, 11 × 130472
 *
 * Not one of those is a defect in the campaign, and none of them needs a human to contact anybody. The
 * dominant cause — 131049 — is Meta choosing not to send *marketing* templates to somebody who has had
 * a lot of them recently. The only honest answer is to say so, once, in the place the owner is already
 * looking, instead of leaving a red number that reads like a broken product.
 *
 * Counts are exact head-counts (`head: true`), one per code, so a campaign of 16,000 cannot report
 * itself as the 1,000 rows a plain select would return.
 */
const FAILURE_GROUPS: Array<{ code: string; label: string; advice: string }> = [
  {
    code: '131049',
    label: 'marketing frequency cap',
    advice: 'Meta withheld the template because they have had a lot of marketing from you lately',
  },
  { code: '131026', label: 'unreachable', advice: 'the number cannot receive WhatsApp messages' },
  { code: '130472', label: 'held in a Meta experiment', advice: 'Meta is holding them out of marketing messages' },
  { code: '131047', label: 'outside the 24-hour window', advice: 'an approved template was refused, so re-engage first' },
  { code: '131042', label: 'account payment/eligibility', advice: 'the WhatsApp account itself needs fixing at Meta' },
];

export interface FailureGroup {
  code: string;
  label: string;
  advice: string;
  count: number;
}

export interface FailureBreakdown {
  failed: number;
  groups: FailureGroup[];
  /** Failures with no code we recognise. */
  unexplained: number;
}

export async function failureBreakdown(supabase: SupabaseClient, broadcastId: string): Promise<FailureBreakdown> {
  /**
   * Count by `error_code`, and by the code inside `error_message` as well.
   *
   * Measured 1 Dec on this database: 20 campaigns carry failures, and every one of their recipient rows
   * has `error_code` NULL while the code sits plainly in the text ("Error 131049: Meta Marketing Frequency
   * Cap Reached"). A breakdown that trusted the column alone answered "1,044 × no reason given" for a
   * campaign whose reasons were in the rows the whole time — which is the same silence in a new shape.
   *
   * One request per code, `or`-ing the column and the text, so a campaign of 16,000 recipients still costs
   * six head-counts rather than a scan.
   */
  const countCode = async (code: string) => {
    const { count } = await supabase
      .from(RECIPIENTS)
      .select('id', { count: 'exact', head: true })
      .eq('broadcast_id', broadcastId)
      .eq('status', 'failed')
      .or(`error_code.eq.${code},error_message.ilike.*${code}*`);
    return count ?? 0;
  };

  const [failed, ...counts] = await Promise.all([
    countByStatus(supabase, broadcastId, 'failed'),
    ...FAILURE_GROUPS.map((g) => countCode(g.code)),
  ]);

  const groups = FAILURE_GROUPS.map((g, i) => ({ ...g, count: counts[i] })).filter((g) => g.count > 0);
  const explained = groups.reduce((sum, g) => sum + g.count, 0);
  return { failed, groups, unexplained: Math.max(0, failed - explained) };
}

/**
 * One sentence, from the breakdown. This is what a person should read instead of "1,004 failed".
 *
 * It names the denominator, the biggest cause first, and it says whether anything is left to do — the
 * difference between "wait a few days" and "your account is blocked" is the difference between no
 * support ticket and one.
 */
export function describeFailures(breakdown: FailureBreakdown, delivered: number, total: number): string | null {
  if (!breakdown.failed) return null;
  const ranked = [...breakdown.groups].sort((a, b) => b.count - a.count);
  const parts = ranked.map((g) => `${g.count.toLocaleString('en-IN')} × ${g.label}`);
  if (breakdown.unexplained > 0) parts.push(`${breakdown.unexplained.toLocaleString('en-IN')} × no reason given`);

  const head = `${delivered.toLocaleString('en-IN')} of ${total.toLocaleString('en-IN')} delivered; ` +
    `${breakdown.failed.toLocaleString('en-IN')} were refused by Meta`;

  const dominant = ranked[0];
  let tail = '';
  if (dominant?.code === '131049') {
    tail =
      ' The biggest cause is the marketing frequency cap: Meta declines marketing templates to people ' +
      'who have had a lot of them recently. Nothing is wrong with these numbers and nobody needs ' +
      'contacting — send to them again in a few days, or send something they reply to instead.';
  } else if (dominant?.code === '131042') {
    tail =
      ' The biggest cause is the WhatsApp account itself (payment or eligibility), so every further ' +
      'send will be refused too — fix it in Meta Business Manager → WhatsApp Manager → Account health.';
  } else if (dominant?.code === '131026') {
    tail = ' The biggest cause is unreachable numbers — those leads most likely are not on WhatsApp.';
  } else if (dominant?.code === '130472') {
    tail = ' The biggest cause is a Meta experiment holding those people out of marketing messages; nothing on our side can change it.';
  }

  /**
   * The third number nobody was told: how many were never even attempted.
   *
   * A 16,317-recipient campaign that stopped at 2,025 refusals left 14,173 rows untouched — they were
   * neither delivered nor refused, and a sentence that only says "2,025 were refused" quietly implies the
   * rest arrived. Say it out loud, so "we reached 119 people" is not misread as "we messaged 16,317".
   */
  const unattempted = Math.max(0, total - delivered - breakdown.failed);
  const stopped =
    unattempted > 0
      ? ` ${unattempted.toLocaleString('en-IN')} more ${unattempted === 1 ? 'was' : 'were'} never attempted, because the campaign stopped.`
      : '';

  return `${head} — ${parts.join(', ')}.${tail}${stopped}`;
}
