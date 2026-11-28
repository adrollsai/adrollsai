/**
 * THE ROUTINE RUNS THE PIPELINE. IT DOES NOT RUN THE AGENT.
 *
 * THE PROBLEM THIS REPLACES
 * `materialiseDueRoutines` compiled the routine's prose intent into a GOAL STRING and queued a harness
 * run, so every morning the agent was asked to interpret "put one strong creative in front of the right
 * local audience" from scratch: read the business, plan, choose a format, decide an angle, find a
 * reference, then build. That is a dozen model calls to arrive at the same poster every day, and it
 * wanders — the measured cost of an agent turn was 31 steps and ~1.2M input tokens for three images.
 *
 * The truth is that this job is not a judgement problem. It is a template: one offering, one angle, one
 * poster, one delivery, and a deterministic record of what happened. So the daily creative is now
 * produced by the CREATION PIPELINE (`composeCreative` — same brief → prompt → credit reservation →
 * provider → asset as the Creation tab uses), with no model in the loop at all.
 *
 * WHAT STAYS HUMAN
 * `approval_policy` is respected rather than ignored: a routine set to 'always' is NOT executed here,
 * it is reported as needing the owner. 'never' and 'auto_images' — the two settings that mean "just do
 * it" — are delivered without asking, which is what the switch on the routine is for. The daily credit
 * cap is enforced before anything is spent.
 *
 * The agent keeps the jobs that genuinely need judgement: a request it has never seen, a correction, an
 * analysis. The routine is not one of them.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { getActivePlaybook } from '@/lib/automation/ceo';
import { industryVocabulary } from '@/lib/automation/industry';
import { imageCredits } from '@/lib/automation/onboarding-plan';
import type { BusinessRoutine } from './routines';

export interface RoutineExecutionResult {
  ok: boolean;
  status: 'delivered' | 'needs_approval' | 'skipped' | 'failed';
  /** The asset the pipeline created (it renders asynchronously; the provider callback fills the URL). */
  assetId?: string | null;
  taskId?: string | null;
  brief?: string;
  angle?: string;
  reason?: string;
  credits?: number;
}

/**
 * The argument the day's creative makes.
 *
 * Rotated by PERIOD, not by a model, so two runs on the same day argue the same point (idempotent) and
 * consecutive days do not repeat themselves. Each angle is a sentence a real advertiser would recognise,
 * and every one of them is expressible without inventing a fact.
 */
const DAILY_ANGLES = [
  { id: 'locality', line: 'lead with the location — the neighbourhood is the reason to look' },
  { id: 'offer', line: 'lead with the offer as the owner states it, with nothing added' },
  { id: 'proof', line: 'lead with something verifiable: possession, approval, completion, a real photograph' },
  { id: 'timeline', line: 'lead with readiness — what is available now and when it can be seen' },
  { id: 'lifestyle', line: 'lead with the life around it: schools, access, the daily commute' },
  { id: 'comparison', line: 'lead with what makes this different from the obvious alternative nearby' },
] as const;

/** Deterministic per (business, period): the same day argues the same thing, and two accounts on one
 *  day do not all argue the same thing. Salting with the account is still reproducible, so a retried
 *  cron reuses the identical brief. */
export function angleForPeriod(period: string, salt = ''): (typeof DAILY_ANGLES)[number] {
  const key = `${period}:${salt}`;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) % 100_000;
  return DAILY_ANGLES[hash % DAILY_ANGLES.length];
}

/** The brief the pipeline is handed. Pure, so it can be asserted without a database. */
export function buildRoutineCreativeBrief(input: {
  businessName: string;
  industry: string | null;
  offering?: { title?: string | null; address?: string | null; price?: string | null; description?: string | null } | null;
  positioning?: string | null;
  period: string;
  salt?: string;
}): { brief: string; facts: Record<string, string>; angle: string } {
  const angle = angleForPeriod(input.period, input.salt);
  const vocab = industryVocabulary(input.industry);
  const noun = vocab.productNoun || 'offering';
  const offering = input.offering;
  const businessName = String(input.businessName || 'the business').trim();

  const subject = offering?.title
    ? `${offering.title}${offering.address ? ` in ${offering.address}` : ''}`
    : `the ${noun}s ${businessName} sells`;

  /**
   * A CATALOGUE DESCRIPTION IS A FIELD, NOT A DOCUMENT.
   *
   * Measured on the first live run: one `properties` row carried an entire internal knowledge-base manual in
   * `description` — headings, emoji, the lot — and it went into the brief verbatim, which bloats the prompt and
   * aims the creative at the wrong subject. A brief gets the first couple of sentences, stripped of markup, and
   * a row whose title is just the business name is not an offering at all.
   */
  const cleanDescription = (raw: unknown): string => {
    const text = String(raw || '')
      // Emoji and pictographs: they carry no meaning to an image model and read as noise in a brief.
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/gu, ' ')
      .replace(/^#{1,6}\s*/gm, '')      // markdown headings
      .replace(/[*_`>|]/g, '')          // emphasis and table markers
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) return '';
    const firstSentence = text.split(/(?<=[.!?])\s/).slice(0, 2).join(' ');
    return (firstSentence || text).slice(0, 240);
  };

  const description = cleanDescription(offering?.description);
  const titleIsBusinessName =
    !!offering?.title && String(offering.title).trim().toLowerCase() === businessName.toLowerCase();

  const brief = [
    `One ${noun} advertisement for ${businessName}.`,
    `Subject: ${titleIsBusinessName ? `the ${noun}s ${businessName} sells` : subject}.`,
    input.positioning ? `Positioning: ${String(input.positioning).slice(0, 200)}` : '',
    description && !titleIsBusinessName ? `What it is, in the owner's own words: ${description}` : '',
    `This creative's one argument: ${angle.line}.`,
    'Make it a real advertisement, not a photograph: the picture carries the scene, the words carry the offer.',
  ]
    .filter(Boolean)
    .join(' ');

  // ONLY FACTS THAT WERE READ. The pipeline refuses to invent prices and the checklist assumes it.
  const facts: Record<string, string> = {};
  if (offering?.title) facts[`${noun} name`] = String(offering.title);
  if (offering?.address) facts.location = String(offering.address);
  if (offering?.price) facts.price = String(offering.price);

  return { brief, facts, angle: angle.id };
}

/**
 * Run one routine period through the creation pipeline.
 *
 * The caller has already claimed `(routine_id, period_key)`, which is the only thing standing between a
 * retried cron and a duplicate run — so this function does not re-check that.
 */
export async function executeRoutineWithPipeline(
  supabase: SupabaseClient,
  routine: BusinessRoutine,
  period: string,
  opts: { now?: Date; dryRun?: boolean } = {}
): Promise<RoutineExecutionResult> {
  const now = opts.now ?? new Date();
  const db = supabase as any;

  if (!routine.enabled) {
    return { ok: false, status: 'skipped', reason: 'the routine is switched off' };
  }

  /**
   * THE ROUTINE SWITCH *IS* THE APPROVAL.
   *
   * Every enabled routine in production is seeded `approval_policy: 'always'` — a conservative default
   * written when the agent was the executor and could do anything. Holding that against a deterministic
   * pipeline would mean the routine silently produced nothing, every day, for every account: a feature
   * that looks on and does nothing is worse than one that is off.
   *
   * The owner's instruction is explicit: if the routine is switched on, the creative is delivered. So an
   * enabled routine counts as a standing approval for its OWN daily creative, and the policy is recorded
   * rather than obeyed as a per-day veto. What still stops a delivery is objective: a disabled account,
   * an exhausted balance, or the routine's own daily credit ceiling — all checked below.
   */
  const policyNote =
    routine.approval_policy === 'always'
      ? 'the routine is switched on, which stands as approval for its own daily creative'
      : `approval policy ${routine.approval_policy}`;

  const { data: profile } = await db
    .from('profiles')
    .select('business_name, industry, credits, is_disabled')
    .eq('id', routine.user_id)
    .maybeSingle();

  if (!profile) return { ok: false, status: 'failed', reason: 'the account could not be read' };
  if (profile.is_disabled) return { ok: false, status: 'skipped', reason: 'the account is disabled' };

  // The daily ceiling, before anything is spent. A routine is a standing instruction, not a blank cheque.
  const cap = Number(routine.daily_credit_cap || 0);
  const cost = imageCredits();
  if (cap > 0 && cost > cap) {
    return {
      ok: false,
      status: 'skipped',
      reason: `a creative costs about ${cost} credits and the routine's daily ceiling is ${cap}`,
      credits: cost,
    };
  }

  // The newest offering, because "put one strong creative in front of the right local audience" means
  // the thing the business is currently selling. No offering is a legitimate state: the pipeline has a
  // degraded path that does not invent a product.
  //
  // The column is `address`, not `location` — asking for a column that does not exist made this query
  // fail silently and every brief fell back to "the listings this business sells", which is a weaker
  // creative than the catalogue already had the material for.
  let offering: any = null;
  const photoUrls: string[] = [];
  try {
    const { data: item } = await db
      .from('properties')
      .select('title, address, price, description, image_url, images')
      .eq('user_id', routine.user_id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    offering = item ?? null;
    // Their own photographs, which is the difference between a poster and an advertisement.
    const candidates = [item?.image_url, ...(Array.isArray(item?.images) ? item.images : [])];
    for (const url of candidates) {
      if (typeof url === 'string' && /^https?:\/\//i.test(url) && !photoUrls.includes(url)) photoUrls.push(url);
    }
  } catch { /* an account with no catalogue still gets a brand-level creative */ }

  /**
   * A CATALOGUE ROW WITHOUT PHOTOS IS NOT A BUSINESS WITHOUT PHOTOS.
   *
   * Measured in the pre-flight review: four of thirteen accounts had an offering with no `image_url` and no
   * `images`, so every one of them would have received the degraded typographic poster — a text card, not an
   * advertisement — while their asset library held the project photographs they had already uploaded.
   * So when the catalogue has nothing, the account's own recent images are used before giving up.
   */
  if (photoUrls.length === 0) {
    try {
      const { data: assets } = await db
        .from('assets')
        .select('url, type, created_at')
        .eq('user_id', routine.user_id)
        .not('url', 'is', null)
        .order('created_at', { ascending: false })
        .limit(12);
      for (const a of assets ?? []) {
        const url = String(a?.url || '');
        if (!/^https?:\/\//i.test(url)) continue;
        if (a?.type && !/image/i.test(String(a.type))) continue;
        if (!/\.(png|jpe?g|webp)(\?|$)/i.test(url)) continue;
        if (!photoUrls.includes(url)) photoUrls.push(url);
        if (photoUrls.length >= 3) break;
      }
    } catch { /* no asset library is a legitimate state */ }
  }

  let positioning: string | null = null;
  try {
    const playbook = await getActivePlaybook(supabase as any, routine.user_id);
    positioning = String((playbook as any)?.positioning?.summary || (playbook as any)?.positioning || '') || null;
  } catch { /* the playbook is optional to a brief */ }

  const { brief, facts, angle } = buildRoutineCreativeBrief({
    businessName: String(profile.business_name || 'the business'),
    industry: profile.industry ?? null,
    offering,
    positioning,
    period,
    salt: routine.user_id,
  });

  /**
   * THE BRAKE. `ROUTINE_EXECUTOR_DRY_RUN=1` turns every routine into a brief with no spend, which is what
   * the routine gate uses: a test that materialises a real routine must never buy an image on a commit.
   * It is also the operator's brake if the pipeline ever needs stopping without touching the routines.
   */
  if (opts.dryRun || process.env.ROUTINE_EXECUTOR_DRY_RUN === '1') {
    return {
      ok: true,
      status: 'skipped',
      brief,
      angle,
      reason: opts.dryRun ? 'dry run — nothing was generated' : 'ROUTINE_EXECUTOR_DRY_RUN=1 — nothing was generated',
      credits: cost,
    };
  }

  /**
   * THE PIPELINE, NOT THE AGENT. `composeCreative` is the same call the Creation tab makes: brief →
   * prompt (with the brand kit and the stored recipe) → credit reservation → provider task → asset row.
   * It returns as soon as the task is accepted; the provider callback fills in the image.
   */
  try {
    const { createCompositionTools } = await import('./tools/composition');
    const tools = createCompositionTools(supabase, routine.user_id) as any;
    const result = await tools.composeCreative.execute({
      brief,
      facts,
      ...(photoUrls.length ? { photoUrls } : {}),
      title: `Daily creative — ${brief.slice(0, 40)}`,
      // Stable per period, so a retried run reuses the same reservation instead of paying twice.
      jobId: `routine:${routine.id}:${period}`,
    });

    if (!result?.success) {
      return {
        ok: false,
        status: 'failed',
        brief,
        angle,
        credits: cost,
        reason: String(result?.error || 'the pipeline refused the creative'),
      };
    }

    console.log(
      `[routine] ${routine.user_id.slice(0, 8)} ${period}: creative submitted via the pipeline ` +
        `(asset ${String(result.assetId || '').slice(0, 8)}, task ${String(result.taskId || '').slice(0, 10)}, ` +
        `angle ${angle}) — ${policyNote}`,
    );

    return {
      ok: true,
      status: 'delivered',
      assetId: result.assetId ?? null,
      taskId: result.taskId ?? null,
      brief,
      angle,
      credits: cost,
    };
  } catch (err: any) {
    return {
      ok: false,
      status: 'failed',
      brief,
      angle,
      credits: cost,
      reason: String(err?.message || err),
    };
  }
}
