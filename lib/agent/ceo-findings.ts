/**
 * The CEO's daily findings: what the numbers say, what it means, and what we would do about
 * it — reported, never done.
 *
 * WHAT THIS IS NOT
 * Not an agent that acts. The owner was explicit: the CEO should "only give findings and
 * reports". So every entry here ends in a *recommendation*, and anything that would spend
 * money or message a customer is marked `needsReview`, which puts it behind the review gate
 * rather than in a queue that runs itself. A daily report that quietly launches things is
 * not a report.
 *
 * WHY EVIDENCE IS A FIELD AND NOT DECORATION
 * "Your cost per lead is high" is an opinion. "₹4,820 over the last 7 days bought 6 enquiries —
 * ₹803 each, against ₹310 the week before" is a finding. Every entry carries the numbers it was
 * derived from, so the owner can disagree with the conclusion and still trust the arithmetic.
 * That is also what makes the output testable.
 *
 * WRITTEN FOR THE OWNER, NOT FOR A MARKETER
 * This text lands in the CEO tab, the email and the push notification. The person reading it runs
 * a business: they know what an enquiry is and what it costs them, and they have never had a
 * reason to learn what CPL, CTR, impressions or "attribution" mean. So there is a hard rule in
 * this file, enforced by `verify:ceo-plain-language`:
 *
 *   NO ACRONYMS, NO TERMS OF ART, AND NO NUMBER WITHOUT SOMETHING TO COMPARE IT TO.
 *
 * A rate is written "4 in 10 calls were answered", not "40% connect rate". A price is written
 * "₹803 each, against ₹310 the week before", not "CPL ₹803 (+159%)". If a sentence needs a
 * glossary to land, the sentence is the bug.
 *
 * WHY THE RULES ARE ORDERED THE WAY THEY ARE
 * The list is sorted by what would cost the owner most if ignored: money going out with
 * nothing coming back, then enquiries nobody called, then drift, then wins. A report whose first
 * line is a compliment gets skimmed.
 */

import { routineLedgerVerdict, type RoutineLedgerDay } from './digest-ledger';

export interface DayMetrics {
  /** Yesterday, or the window being reported. */
  window: { from: string; to: string };
  leads: {
    created: number;
    contacted: number;
    replied: number;
    booked: number;
    lost: number;
    /** Leads created in the same window a week ago, for comparison. */
    previousCreated?: number;
    /**
     * Enquiries that arrived in the LAST 7 DAYS — the window the ad figures cover.
     *
     * Ad spend and ad results are always a 7-day figure (`campaigns.spendPaise` says so), so any
     * comparison against them must use seven days of leads too. The first version compared the 7-day
     * ad result against this report's one-day lead count and announced "ads say 74 enquiries while only
     * 2 reached your list" — a 98% catastrophe invented by subtracting two different units. When this is
     * absent the ad-versus-list check stays silent rather than comparing unlike things.
     */
    last7Days?: number;
  };
  calls: { placed: number; connected: number; averageSeconds?: number };
  whatsapp: { sent: number; replied: number };
  campaigns: {
    active: number;
    /**
     * Money spent on ads, in paise. Read from Meta over the last 7 days — one day of ad delivery is
     * noise, and a week is the unit the judgement thresholds assume. Null is impossible here (it
     * becomes 0), which is why `gatherDayMetrics` names 'ads' in `missing` when the source could
     * not be read: zero spend and unknown spend must not look the same.
     */
    spendPaise: number;
    /** Enquiries the ads brought in, over the same 7 days. */
    leads: number;
    /** What one enquiry cost the week before, in paise, when known. */
    previousCplPaise?: number | null;
  };
  content: { published: number; created: number };
  credits: { balance: number; spentLast7Days: number };
  /** How many days of the daily marketing work actually ran in the window. */
  routines: { ran: number; failed: number };
  /**
   * The rows behind the counts, when the reader could produce them.
   *
   * Optional, and absent means "counts only" — which is what every existing caller and every gate
   * fixture passes. A finding may only offer to act when the same read that counted the problem also
   * returned the ids it would act on, so a thin read produces the same advice as before and no
   * button.
   */
  sources?: DaySources;
}

export type Severity = 'blocked' | 'risk' | 'win' | 'note';

/**
 * WORK THE REPORT CAN DO ITSELF, ALREADY RESOLVED.
 *
 * WHY THIS IS A VALUE AND NOT A SENTENCE
 * The first version of this tab answered "what would you do about it" with prose and then handed
 * the owner a button that opened a brand-new agent conversation with that prose pasted into it. The
 * agent then re-read the whole account from scratch — measured at fifteen to thirty-one steps,
 * hundreds of thousands of tokens and two to six minutes — to arrive back at the conclusion the
 * report had already reached, and sometimes at a different one.
 *
 * So a finding now carries the resolved work instead: this campaign id, these enquiry ids. The owner
 * approves a list of concrete things rather than a paragraph, and `lib/agent/ceo-fix.ts` does exactly
 * those things. No model is asked what it meant, which is also what stops an approval from turning
 * into something else between the tap and the change.
 */
export type FixAction =
  | { kind: 'pause_advert'; campaignId: string; campaignName: string }
  | { kind: 'switch_on_daily_job'; routineId: string; jobName: string }
  | { kind: 'run_daily_job_now'; routineId: string; jobName: string }
  | { kind: 'hand_enquiries_to_team'; enquiryIds: string[] }
  | { kind: 'stop_broadcast'; broadcastId: string; broadcastName: string }
  /**
   * MOVE THE MONEY.
   *
   * Every other action changes something that is already decided — pause an advert, switch a job on,
   * share out enquiries. None of them could change how much a working campaign spends, so the engine
   * could only ever RECOMMEND "put another ₹400 a day behind this one". A growth loop you cannot
   * reallocate is advice, not operation.
   *
   * Capped by the caller: this sets a daily budget, it does not multiply one. A shift is expressed as
   * the new daily figure the campaign should have, in paise, so the receipt can state exactly what the
   * owner is approving.
   */
  | {
      kind: 'shift_budget';
      campaignId: string;
      campaignName: string;
      /** The new daily budget in paise. Meta's minimum is 10000 (₹100). */
      dailyBudgetPaise: number;
      /** What it was, so the receipt can say "₹500 → ₹900" and the change can be undone. */
      previousDailyBudgetPaise?: number | null;
    };

export type FixKind = FixAction['kind'];

/**
 * The candidate rows the analysis is allowed to act on.
 *
 * A finding must never invent work: "stop that advert" needs a campaign id that the same read
 * produced, and "share these out" needs the ids of enquiries that were untouched in the same window.
 * These live beside the counts they were derived from so the two can never drift apart.
 */
export interface DaySources {
  /** Adverts Meta is charging for that produced no enquiry in the last 7 days. */
  deadCampaigns?: { id: string; name: string; spendPaise: number }[];
  /** The daily jobs, and whether each one is switched on. */
  dailyJobs?: { id: string; name: string; enabled: boolean }[];
  /** Runs that ended in failure, so the day can be tried again. */
  failedRuns?: { routineId: string; jobName: string }[];
  /** Enquiries from this window that nobody has touched yet. */
  waitingEnquiries?: { id: string }[];
  /** Broadcasts that stopped part-way, with the reason they stopped. */
  stoppedBroadcasts?: { id: string; name: string; reason: string; failed: number; pending: number }[];
  /** One row per person on the team: how much of the waiting work each is holding. */
  teamLoad?: { id: string; name: string; assigned: number; untouched: number }[];
  /**
   * The pages this business posts to.
   *
   * `publishedLast30Days` is what makes the quiet-page finding honest. Nearly every account on the
   * platform has Facebook credentials — they were connected for lead ads, not for posting — so a rule
   * that fired on "connected but nothing this week" would put "your pages have gone quiet" in front
   * of twenty businesses that never posted in the first place. The finding is about a CHANGE: you
   * were posting, and you stopped.
   */
  socials?: { connected: number; publishedLast7Days: number; publishedLast30Days?: number; lastPublishedAt?: string | null };
  /**
   * A connected ad account that Meta will not let us use.
   *
   * Present only when something is actually broken — the reader probes Meta and stays silent when
   * the answer is healthy, so an account that is simply not connected does not read as a fault.
   */
  connection?: {
    verdict: 'token_invalid' | 'token_expired' | 'missing_permission' | 'account_ineligible' | 'account_unsettled' | 'unreachable';
    /** What Meta said, in words, plus the next step. */
    sentence: string;
  };
}

export interface Finding {
  id: string;
  severity: Severity;
  /** The headline, in the owner's language. */
  title: string;
  /** The numbers it came from, with the comparison that gives them meaning. Never empty. */
  evidence: string;
  /** What we would do — as a suggestion. */
  recommendation: string;
  /** True when acting on this would spend money or reach a customer. */
  needsReview: boolean;
  /**
   * The resolved work this finding can carry out, when there is any. Absent means the finding is a
   * judgement call — a fresh creative, a better hour to call — and the owner needs a conversation,
   * not a button that pretends to know.
   */
  actions?: FixAction[];
}

const rupees = (paise: number): string => `₹${Math.round((Number(paise) || 0) / 100).toLocaleString('en-IN')}`;

/** "4 in 10" — a rate a person can picture, instead of "40%". */
function inTen(part: number, whole: number): string {
  if (whole <= 0) return '0 in 10';
  const ofTen = Math.round((part / whole) * 10);
  return `${ofTen} in 10`;
}

/** "3 more than the week before" / "the same as the week before" / nothing when unknown. */
function comparedToLastWeek(now: number, before: number | null | undefined, noun: string): string {
  if (before === null || before === undefined) return `${now} ${noun}`;
  if (now === before) return `${now} ${noun}, the same as the week before`;
  const diff = Math.abs(now - before);
  return now > before
    ? `${now} ${noun}, ${diff} more than the week before`
    : `${now} ${noun}, ${diff} fewer than the week before`;
}

/** Days of runway at last week's burn. null when nothing was spent. */
export function creditRunwayDays(metrics: DayMetrics): number | null {
  const daily = metrics.credits.spentLast7Days / 7;
  if (!Number.isFinite(daily) || daily <= 0) return null;
  return Math.floor(metrics.credits.balance / daily);
}

/** What one paid enquiry cost, in paise, or null when no enquiries were attributed. */
export function costPerLeadPaise(metrics: DayMetrics): number | null {
  if (metrics.campaigns.leads <= 0) return null;
  return Math.round(metrics.campaigns.spendPaise / metrics.campaigns.leads);
}

/**
 * A fix, in the words the owner will read before approving it.
 *
 * Deliberately here rather than in the card: the same sentence has to appear in the approval list,
 * in the "what I did" receipt and in the audit row, and three copies of it would eventually disagree.
 * Plain language rules apply exactly as they do to the findings — see `verify:ceo-plain-language`.
 */
export function describeFixAction(action: FixAction): string {
  switch (action.kind) {
    case 'pause_advert':
      return `Stop "${action.campaignName}" so it cannot spend again. It can be switched back on at any time.`;
    case 'switch_on_daily_job':
      return `Switch "${action.jobName}" back on, so your daily marketing runs again from tomorrow morning.`;
    case 'run_daily_job_now':
      return `Run "${action.jobName}" now instead of waiting for tomorrow, which uses about 10 credits.`;
    case 'hand_enquiries_to_team': {
      const count = action.enquiryIds.length;
      return `Share out the ${count} ${count === 1 ? 'enquiry' : 'enquiries'} nobody has opened across your team, evenly.`;
    }
    case 'shift_budget': {
      const rupees = (paise: number) => `\u20b9${Math.round(paise / 100).toLocaleString('en-IN')}`;
      const was = Number(action.previousDailyBudgetPaise ?? 0);
      return (
        `Change "${action.campaignName}" from ${was > 0 ? rupees(was) : 'its current budget'} a day to ` +
        `${rupees(action.dailyBudgetPaise)} a day. It can be set back at any time.`
      );
    }
    case 'stop_broadcast':
      return `Stop "${action.broadcastName}" and mark everyone still waiting as not sent, so nobody else is messaged.`;
  }
}

/**
 * Whether doing this needs an explicit yes first.
 *
 * Two things qualify: money moving, and a customer being messaged. Being told that the daily
 * marketing is switched off and offers to switch it back on is neither — asking for permission to
 * turn something back on is the kind of yes that teaches people to tap without reading.
 */
export function fixNeedsApproval(action: FixAction): boolean {
  return (
    action.kind === 'pause_advert' ||
    action.kind === 'run_daily_job_now' ||
    action.kind === 'stop_broadcast' ||
    // Changing a budget is money moving: never without a person saying yes to the number.
    action.kind === 'shift_budget'
  );
}

/** True when the owner must approve before any of this finding's fixes run. */
export function findingNeedsApproval(finding: Finding): boolean {
  if (finding.needsReview) return true;
  return (finding.actions ?? []).some(fixNeedsApproval);
}

/**
 * How many of one kind of change a single approval may make.
 *
 * A report is a morning read, not a bulk tool. Three adverts paused is a decision; thirty is a
 * tantrum, and a list of thirty is one nobody reads before tapping. The cap is applied where the
 * actions are BUILT, so the preview the owner approves is the same list that runs.
 */
export const MAX_FIXES_PER_KIND = 3;
/** How many enquiries one "share these out" may touch. */
export const MAX_FIX_ENQUIRIES = 200;

export interface AnalyseOptions {
  /** Suppresses the "nothing happened" notes: a daily digest wants them, a chat reply does not. */
  quiet?: boolean;
  /**
   * What the routine ledger can support about the day being reported.
   *
   * Optional, and absent means "assume the ledger is settled" — which is what every existing caller
   * does and is true of a day that is already over. The digest passes it because it mails the owner
   * about a day that may still be unreadable, and there the difference between "nothing was queued",
   * "it ran" and "nothing has settled my record yet" is the whole question. See
   * `lib/agent/digest-ledger.ts` for why an unsettled ledger must never be reported as a stopped job.
   */
  routineLedger?: {
    ledger: RoutineLedgerDay;
    rollupRoutineRuns?: number | null;
    dayLabel?: string;
  };
}

/**
 * Turn one day of numbers into ranked findings.
 *
 * Pure. `options.quiet` suppresses the "nothing happened" notes, which a daily digest wants
 * but a chat reply to "how did today go?" does not.
 */
export function analyseDay(metrics: DayMetrics, options: AnalyseOptions = {}): Finding[] {
  const findings: Finding[] = [];
  const { leads, calls, whatsapp, campaigns, content, credits, routines } = metrics;
  const sources = metrics.sources ?? {};

  /**
   * THE APPROVABLE WORK, BUILT ONCE.
   *
   * Every list below is the exact list that will be shown for approval and then executed — capped
   * here rather than at execution time, because a preview that says "3 adverts" and an executor that
   * stops 3 adverts is the only version of this where the owner's yes means what they read.
   */
  const deadCampaigns = (sources.deadCampaigns ?? []).slice(0, MAX_FIXES_PER_KIND);
  const pauseActions: FixAction[] = deadCampaigns.map((campaign) => ({
    kind: 'pause_advert',
    campaignId: campaign.id,
    campaignName: campaign.name,
  }));

  const waitingIds = (sources.waitingEnquiries ?? []).slice(0, MAX_FIX_ENQUIRIES).map((row) => row.id);
  const shareActions: FixAction[] = waitingIds.length
    ? [{ kind: 'hand_enquiries_to_team', enquiryIds: waitingIds }]
    : [];

  const switchedOff = (sources.dailyJobs ?? []).filter((job) => !job.enabled).slice(0, MAX_FIXES_PER_KIND);
  const switchOnActions: FixAction[] = switchedOff.map((job) => ({
    kind: 'switch_on_daily_job',
    routineId: job.id,
    jobName: job.name,
  }));

  const retryable = (() => {
    const seen = new Set<string>();
    const out: FixAction[] = [];
    for (const run of sources.failedRuns ?? []) {
      if (seen.has(run.routineId) || out.length >= MAX_FIXES_PER_KIND) continue;
      seen.add(run.routineId);
      out.push({ kind: 'run_daily_job_now', routineId: run.routineId, jobName: run.jobName });
    }
    return out;
  })();

  const stopActions: FixAction[] = (sources.stoppedBroadcasts ?? [])
    // A campaign that stopped and has nobody left waiting needs no action: it is already stopped.
    .filter((broadcast) => broadcast.pending > 0)
    .slice(0, MAX_FIXES_PER_KIND)
    .map((broadcast) => ({
      kind: 'stop_broadcast',
      broadcastId: broadcast.id,
      broadcastName: broadcast.name,
    }));

  /** The person holding the most untouched work, so the advice can name one rather than say "someone". */
  const busiestHolder = (sources.teamLoad ?? [])
    .slice()
    .sort((a, b) => b.untouched - a.untouched || b.assigned - a.assigned)[0];

  /**
   * The ledger verdict, resolved once and used twice: it decides whether "did not run" may be said
   * at all, and what is said instead when it may not.
   */
  const ledgerDecision = options.routineLedger
    ? routineLedgerVerdict({
        ledger: options.routineLedger.ledger,
        rollupRoutineRuns: options.routineLedger.rollupRoutineRuns ?? null,
        dayLabel: options.routineLedger.dayLabel,
      })
    : null;

  // ── an account Meta will not let us use
  //
  // This is the bottleneck that hides every other one: if the ad account cannot be read, the report
  // has no money figures, and an owner reads "nothing was spent" while the real story is "we cannot
  // see". It is stated first among the blocked findings because nothing else can be trusted until
  // it is fixed — and because it is the one problem a tap cannot solve: it needs the owner to
  // reconnect, so the recommendation is the exact step rather than a promise.
  if (sources.connection) {
    const what = {
      token_invalid: 'Meta has stopped accepting the login we hold for your ad account',
      token_expired: 'The login we hold for your ad account has expired',
      missing_permission: 'The login we hold can no longer manage your adverts',
      account_ineligible: 'Meta has put your ad account on hold',
      account_unsettled: 'Meta says your ad account has an unpaid balance',
      unreachable: 'Meta did not answer when we asked about your ad account',
    }[sources.connection.verdict];
    findings.push({
      id: 'connection-broken',
      severity: 'blocked',
      title: `${what} — your adverts cannot be managed`,
      evidence: `${sources.connection.sentence} Until this is cleared, nothing can be paused, started or ` +
        'reported on from here, and every ad figure in this report is unknown rather than zero.',
      recommendation:
        'Open Settings → Facebook and reconnect. It takes one tap in Meta and it fixes the reporting, ' +
        'the launches and the daily work at the same time. Nothing has been changed; this one needs you.',
      needsReview: false,
    });
  }

  // ── money going out with nothing coming back
  const cpl = costPerLeadPaise(metrics);
  if (campaigns.spendPaise > 0 && campaigns.leads === 0) {
    findings.push({
      id: 'spend-no-leads',
      severity: 'blocked',
      title: 'You are paying for ads that brought nobody',
      evidence:
        `You spent ${rupees(campaigns.spendPaise)} on ads over the last 7 days and not one enquiry came ` +
        'from them. The money went out; nothing came back.' +
        (deadCampaigns.length
          ? ` The ${deadCampaigns.length === 1 ? 'advert' : 'adverts'} still running: ${deadCampaigns
              .map((campaign) => `"${campaign.name}" (${rupees(campaign.spendPaise)})`)
              .join(', ')}.`
          : ''),
      recommendation:
        'Stop that ad before it spends again. It is one of three things — the wrong people saw it, the ' +
        'offer was unclear, or the page it sends them to is broken — and we can find out which in a day. ' +
        'Nothing has been changed yet; this is your call.',
      needsReview: true,
      ...(pauseActions.length ? { actions: pauseActions } : {}),
    });
  } else if (cpl !== null && campaigns.previousCplPaise && cpl > campaigns.previousCplPaise * 1.4) {
    findings.push({
      id: 'cpl-rising',
      severity: 'risk',
      title: `Each enquiry now costs you ${rupees(cpl)}`,
      evidence:
        `${rupees(campaigns.spendPaise)} over the last 7 days bought ${campaigns.leads} ` +
        `enquir${campaigns.leads === 1 ? 'y' : 'ies'} — ${rupees(cpl)} each, against ` +
        `${rupees(campaigns.previousCplPaise)} each the week before.`,
      recommendation:
        'A fresh creative is usually cheaper than a bigger budget. Say the word and I will make one that ' +
        'argues the offer instead of the product — that is the change that most often brings this number ' +
        'back down.',
      needsReview: true,
    });
  }

  // ── one advert failing inside a set that otherwise works
  //
  // The total hides this: three adverts, two of them bringing enquiries and one burning a quarter of
  // the week's money for nothing, adds up to a number that looks acceptable. The owner is paying for
  // that one every day it stays on.
  const worstDead = deadCampaigns.slice().sort((a, b) => b.spendPaise - a.spendPaise)[0];
  if (
    campaigns.leads > 0 &&
    campaigns.spendPaise > 0 &&
    worstDead &&
    worstDead.spendPaise >= campaigns.spendPaise * 0.25
  ) {
    findings.push({
      id: 'advert-dead',
      severity: 'risk',
      title: `One advert spent ${rupees(worstDead.spendPaise)} and brought nobody`,
      evidence:
        `"${worstDead.name}" took ${rupees(worstDead.spendPaise)} of the ` +
        `${rupees(campaigns.spendPaise)} you spent over the last 7 days and produced not one enquiry, ` +
        `while the rest of your adverts produced ${campaigns.leads}.`,
      recommendation:
        'Switch that one off and leave the ones that are working alone. It is safe to undo, and the same ' +
        'money goes further the same day.',
      needsReview: true,
      actions: [
        { kind: 'pause_advert', campaignId: worstDead.id, campaignName: worstDead.name },
      ],
    });
  }

  // ── enquiries the ads claim, that never arrived
  //
  // Both halves must cover the SAME seven days: the ad figures always do, and `leads.last7Days` carries
  // the matching lead count. Comparing the 7-day ad result against a single day's leads is how this once
  // reported "74 enquiries, only 2 reached your list" on an account where 37 leads had arrived and the
  // other 36 were the same 37 leads counted twice by Meta.
  //
  // Both numbers being true is also possible — a person who enquires may already be on the list — so the
  // gap is stated as a question, not an accusation, and only when it is large enough to be worth asking.
  const adsEnquiries = campaigns.leads;
  const leadsSameWeek = leads.last7Days;
  if (
    campaigns.spendPaise > 0 &&
    adsEnquiries > 0 &&
    typeof leadsSameWeek === 'number' &&
    leadsSameWeek < adsEnquiries * 0.6
  ) {
    findings.push({
      id: 'ads-vs-list-gap',
      severity: 'risk',
      title: `Ads say ${adsEnquiries} enquiries; ${leadsSameWeek} reached your list`,
      evidence:
        `Over the same 7 days your ads reported ${adsEnquiries} enquir${adsEnquiries === 1 ? 'y' : 'ies'} ` +
        `for ${rupees(campaigns.spendPaise)}, and ${leadsSameWeek} new enquir${leadsSameWeek === 1 ? 'y' : 'ies'} ` +
        'arrived in your list.',
      recommendation:
        'Some of those are probably people already on the list, or the same person counted twice. If they are not, the ' +
        'enquiry is being paid for and then lost before it reaches you — let me trace one enquiry from the ad to your ' +
        'list and find where it stops.',
      needsReview: false,
    });
  }

  // ── enquiries nobody touched
  const untouched = Math.max(0, leads.created - leads.contacted);
  if (leads.created > 0 && untouched === leads.created) {
    findings.push({
      id: 'leads-untouched',
      severity: 'blocked',
      title: `${leads.created} ${leads.created === 1 ? 'person asked' : 'people asked'} and nobody replied`,
      evidence:
        `${leads.created} enquir${leads.created === 1 ? 'y' : 'ies'} came in and none of them has been ` +
        'contacted yet.' +
        (busiestHolder && busiestHolder.untouched > 0
          ? ` ${busiestHolder.name} is holding ${busiestHolder.untouched} of them.`
          : ''),
      recommendation:
        'These are the cheapest sales you will ever get — they already came to you. Let me share them out across ' +
        'your team so each person has a name to call today, and you will see who got what before it happens.',
      needsReview: true,
      ...(shareActions.length ? { actions: shareActions } : {}),
    });
  } else if (untouched > 0) {
    findings.push({
      id: 'leads-partly-untouched',
      severity: 'risk',
      title: `${untouched} ${untouched === 1 ? 'person is' : 'people are'} still waiting for a reply`,
      evidence:
        `${leads.created} enquir${leads.created === 1 ? 'y' : 'ies'} came in, ${leads.contacted} have been contacted.` +
        (busiestHolder && busiestHolder.untouched > 0
          ? ` ${busiestHolder.name} is holding ${busiestHolder.untouched} of the ones still open.`
          : ''),
      recommendation:
        'Reply to the rest today. After a day, the chance of an answer roughly halves. I can share the open ones ' +
        'out across the team right now, or leave them where they are.',
      needsReview: false,
      ...(shareActions.length ? { actions: shareActions } : {}),
    });
  }

  // ── the phone
  //
  // Nobody dialling is a different problem from nobody answering, and the report used to have no
  // words for it: an account with nine enquiries and not one call placed scored a clean sheet,
  // because every rule looked at calls that were made. Not one call in a day when people are asking
  // is the single cheapest bottleneck there is, so it is named.
  if (leads.created >= 3 && calls.placed === 0) {
    findings.push({
      id: 'calls-none-made',
      severity: 'risk',
      title: `${leads.created} people asked and nobody called them`,
      evidence:
        `${leads.created} enquir${leads.created === 1 ? 'y' : 'ies'} came in and no call was placed all day. ` +
        'The people who answer the phone are the ones who turn an enquiry into a visit.',
      recommendation:
        'Turn calling on for this list and let the assistant make the first call, or hand the list to whoever ' +
        'is free. I will not dial anybody until you say the wording is right.',
      needsReview: true,
    });
  }

  if (calls.placed > 0 && calls.connected === 0) {
    findings.push({
      id: 'calls-not-connecting',
      severity: 'risk',
      title: 'None of the calls were answered',
      evidence: `${calls.placed} calls were made and none was picked up.`,
      recommendation:
        'This is almost always the hour, not the script. Try a different time of day before we rewrite ' +
        'anything.',
      needsReview: false,
    });
  } else if (calls.placed > 0) {
    const answered = inTen(calls.connected, calls.placed);
    const good = calls.connected / calls.placed >= 0.4;
    findings.push({
      id: 'call-connect-rate',
      severity: good ? 'win' : 'note',
      title: `${answered} calls were answered`,
      evidence:
        `${calls.connected} of ${calls.placed} calls were picked up` +
        (calls.averageSeconds ? `, and the average conversation lasted ${Math.round(calls.averageSeconds)} seconds` : '') +
        '.',
      recommendation: good
        ? 'This is working. Call the rest of the list the same way, at the same hour.'
        : 'Try a different hour before changing what is said on the call.',
      needsReview: false,
    });
  }

  // ── money running out
  const runway = creditRunwayDays(metrics);
  if (runway !== null && runway <= 3) {
    findings.push({
      id: 'credits-low',
      severity: runway <= 1 ? 'blocked' : 'risk',
      title: runway <= 1 ? 'Your credits run out today' : `About ${runway} days of credits left`,
      evidence:
        `${credits.balance} credits left, and last week you used about ` +
        `${Math.round(credits.spentLast7Days / 7)} a day making things.`,
      recommendation:
        'Top up before the daily work stops halfway through. Nothing is charged automatically — this is ' +
        'only a warning.',
      needsReview: true,
    });
  }

  // ── broken machinery
  if (routines.failed > 0) {
    const failedJob = (sources.failedRuns ?? [])[0];
    findings.push({
      id: 'routines-failing',
      severity: 'blocked',
      title: `${routines.failed} of your daily ${routines.failed === 1 ? 'jobs failed' : 'jobs failed'}`,
      evidence:
        `${routines.ran} daily job(s) ran and ${routines.failed} failed.` +
        (failedJob ? ` The one that failed is "${failedJob.jobName}".` : ''),
      recommendation:
        'I will read the error before the next attempt. Nothing is lost — the work is retried, and I can run ' +
        'the one that failed again now rather than waiting for tomorrow.',
      needsReview: false,
      ...(retryable.length ? { actions: retryable } : {}),
    });
  }

  // ── the daily work never ran at all
  //
  // Without this, a business whose daily marketing is switched off scored a perfect "A quiet day —
  // nothing needed your attention", because every metric it measures is zero and zero reads as
  // calm. The owner reads reassurance while nothing is running and nothing is being produced, which
  // is the most expensive kind of quiet. Zero output is not a quiet day; it is a stopped job.
  //
  // BUT ONLY WHEN ZERO MEANS ZERO. `routines.ran` is a count of rows, and a row that still says
  // `queued` is not evidence of anything: on 2026-11-26, 79 of 80 rows on production were `queued`
  // while every run behind them had already ended, and this finding told the owner their daily
  // marketing "did not run" when the truth was that nothing had written the outcome back. So when
  // the caller supplies a ledger verdict that says the day cannot be read, that verdict speaks
  // instead of the inference — a report may be empty, but it may not be wrong.
  const ledgerSaysUnreadable = Boolean(ledgerDecision && !ledgerDecision.canClaimNothingRan);

  if (routines.ran === 0 && !ledgerSaysUnreadable) {
    findings.push({
      id: 'engine-not-run',
      severity: 'risk',
      title: 'Your daily marketing did not run',
      evidence:
        'It has not run in this period, so nothing was planned, made or reported for you. Every other ' +
        `figure here (${leads.created} enquir${leads.created === 1 ? 'y' : 'ies'}, ${campaigns.active} ` +
        'running ad(s)) follows from that — it is not a quiet day, it is a job that is switched off.' +
        (switchedOff.length
          ? ` Switched off right now: ${switchedOff.map((job) => `"${job.name}"`).join(', ')}.`
          : ''),
      recommendation:
        'Switch it on in this tab with "Start it". From the next morning it plans the day, asks you once ' +
        'before spending anything, and reports back.',
      needsReview: false,
      ...(switchOnActions.length ? { actions: switchOnActions } : {}),
    });
  } else if (ledgerDecision && ledgerDecision.verdict !== 'nothing-queued' && ledgerDecision.verdict !== 'settled') {
    /**
     * The honest version of the finding above: the day's own record is not readable yet, or the
     * stored summary of it disagrees with the ledger. Both are reported as what they are, in plain
     * words, and neither is blamed on the owner's settings.
     */
    findings.push({
      id: ledgerDecision.verdict === 'unreconciled' ? 'engine-ledger-unsettled' : 'engine-rollup-stale',
      severity: ledgerDecision.verdict === 'unreconciled' ? 'risk' : 'note',
      title:
        ledgerDecision.verdict === 'unreconciled'
          ? 'My record of this day has not been settled yet'
          : 'The stored summary of this day disagrees with the job ledger',
      evidence: ledgerDecision.sentence,
      recommendation:
        ledgerDecision.verdict === 'unreconciled'
          ? 'Nothing for you to do: I settle these myself, and the report follows once the day can be read. ' +
            'I am not calling it a day that did not run, because I cannot see that yet.'
          : 'Nothing for you to do. I have recorded the disagreement and will write it again from the ledger ' +
            'when the day is summarised.',
      needsReview: false,
    });
  }

  // ── output
  if (content.published === 0 && content.created > 0) {
    findings.push({
      id: 'content-unpublished',
      severity: 'risk',
      title: `${content.created} ${content.created === 1 ? 'piece' : 'pieces'} of content were made but never went out`,
      evidence: `${content.created} ${content.created === 1 ? 'piece was' : 'pieces were'} made and none of them went out.`,
      recommendation: 'Publish them, or tell me which days you want things to go out and I will keep to that.',
      needsReview: true,
    });
  }

  // ── the broadcast that stopped halfway
  //
  // A WhatsApp campaign that dies mid-send is the most expensive kind of quiet: the owner believes
  // the list was messaged, the money for those messages is gone, and the remainder sits at `pending`
  // for ever looking like work still to do. Production had 14,173 such rows on one campaign.
  const stoppedBroadcast = (sources.stoppedBroadcasts ?? []).find((broadcast) => broadcast.pending > 0);
  if (stoppedBroadcast) {
    findings.push({
      id: 'broadcast-stopped',
      severity: 'blocked',
      title: `${stoppedBroadcast.pending} people never got "${stoppedBroadcast.name}"`,
      evidence:
        `"${stoppedBroadcast.name}" stopped part-way: ${stoppedBroadcast.pending} people on its list ` +
        `were never messaged and ${stoppedBroadcast.failed} messages failed. It says it stopped because: ` +
        `${stoppedBroadcast.reason}.`,
      recommendation:
        'Stop it properly so the list shows what really happened, then fix the reason before sending again. ' +
        'I can close it out now and tell you exactly what to change at WhatsApp.',
      needsReview: true,
      ...(stopActions.length ? { actions: stopActions } : {}),
    });
  }

  // ── messages nobody answered
  //
  // A window's worth of outbound with zero answers is the loudest possible signal that the message,
  // not the medium, is wrong — and it is the one thing a broadcast report never said out loud.
  if (whatsapp.sent >= 20 && whatsapp.replied === 0) {
    findings.push({
      id: 'whatsapp-no-replies',
      severity: 'risk',
      title: `Nobody answered any of the ${whatsapp.sent} messages you sent`,
      evidence:
        `${whatsapp.sent} messages went out and not one reply came back. When the opening line is right, ` +
        'people answer; silence at this size is about what the first sentence asked them to do.',
      recommendation:
        'Change the opening line and the ask, not the audience. Tell me the one thing you want a reply to say ' +
        'and I will write three openers for you to pick from.',
      needsReview: false,
    });
  }

  // ── pages that used to post, and stopped
  const socials = sources.socials;
  if (
    socials &&
    socials.connected > 0 &&
    socials.publishedLast7Days === 0 &&
    (socials.publishedLast30Days ?? 0) > 0
  ) {
    const daysAgo = socials.lastPublishedAt
      ? Math.max(1, Math.round((Date.now() - Date.parse(socials.lastPublishedAt)) / 86_400_000))
      : null;
    findings.push({
      id: 'socials-quiet',
      severity: 'risk',
      title: 'Your pages have gone quiet',
      evidence:
        `${socials.connected} ${socials.connected === 1 ? 'page is' : 'pages are'} connected and ` +
        `${socials.publishedLast30Days} post${socials.publishedLast30Days === 1 ? '' : 's'} went out in the last month, ` +
        `but nothing at all in the last 7 days` +
        (daysAgo ? ` — the last one was ${daysAgo} days ago.` : '.'),
      recommendation:
        'Put the daily piece out on those pages as well as in your adverts. Say the word and I will publish each ' +
        'morning\'s work to every connected page, and stop asking you after the first day.',
      needsReview: true,
    });
  }

  // ── wins, last so the report does not open with a compliment
  if (leads.booked > 0) {
    findings.push({
      id: 'bookings',
      severity: 'win',
      title: `${leads.booked} ${leads.booked === 1 ? 'booking came' : 'bookings came'} in`,
      evidence: `${leads.booked} of the ${leads.created} enquir${leads.created === 1 ? 'y' : 'ies'} turned into a booking.`,
      recommendation: 'This part is working. I will leave it alone and spend the effort somewhere it is not.',
      needsReview: false,
    });
  }
  if (whatsapp.sent > 0 && whatsapp.replied / Math.max(1, whatsapp.sent) >= 0.3) {
    const replies = inTen(whatsapp.replied, whatsapp.sent);
    findings.push({
      id: 'whatsapp-replying',
      severity: 'win',
      title: `${replies} messages got a reply`,
      evidence: `${whatsapp.replied} people replied to ${whatsapp.sent} messages.`,
      recommendation: 'Send more of the same message. People are reading this one.',
      needsReview: false,
    });
  }

  // ── nothing happened at all
  if (!options.quiet && !findings.length) {
    findings.push({
      id: 'quiet-day',
      severity: 'note',
      title: 'A quiet day — nothing needed you',
      evidence:
        `${comparedToLastWeek(leads.created, leads.previousCreated, `enquir${leads.created === 1 ? 'y' : 'ies'}`)}, ` +
        `${campaigns.active} ad(s) running, ${routines.ran} daily job(s) ran, ${credits.balance} credits left.`,
      recommendation:
        'Nothing to fix. If you want more enquiries, that is a decision about money rather than a repair — ' +
        'tell me and I will quote it first.',
      needsReview: false,
    });
  }

  const order: Record<Severity, number> = { blocked: 0, risk: 1, win: 2, note: 3 };
  return findings.sort((a, b) => (order[a.severity] === order[b.severity] ? a.id.localeCompare(b.id) : order[a.severity] - order[b.severity]));
}

/** One line for a push notification or the card header. */
export function summariseFindings(findings: readonly Finding[]): string {
  if (!findings.length) return 'Nothing to report.';
  const blocked = findings.filter((finding) => finding.severity === 'blocked').length;
  const risks = findings.filter((finding) => finding.severity === 'risk').length;
  const wins = findings.filter((finding) => finding.severity === 'win').length;

  const parts: string[] = [];
  if (blocked) parts.push(`${blocked} ${blocked === 1 ? 'thing needs' : 'things need'} you now`);
  if (risks) parts.push(`${risks} worth watching`);
  if (wins) parts.push(`${wins} working`);
  if (!parts.length) parts.push(`${findings.length} note${findings.length === 1 ? '' : 's'}`);
  return `${parts.join(', ')}.`;
}

/**
 * The report as text, for the daily card and for the agent to read back.
 *
 * Capped by severity rather than by count: an owner will read three real problems and will
 * not read thirty.
 */
export function renderReport(metrics: DayMetrics, findings: readonly Finding[], options: { limit?: number } = {}): string {
  const limit = Math.max(1, Math.min(20, options.limit ?? 6));
  // A one-day report should not read "10 Feb to 10 Feb".
  const span =
    metrics.window.from === metrics.window.to
      ? metrics.window.from
      : `${metrics.window.from} to ${metrics.window.to}`;
  const lines: string[] = [`What happened — ${span}`, summariseFindings(findings), ''];
  for (const finding of findings.slice(0, limit)) {
    lines.push(finding.title);
    lines.push(`  the numbers: ${finding.evidence}`);
    lines.push(`  what I would do: ${finding.recommendation}${finding.needsReview ? ' (I will ask you first)' : ''}`);
  }
  if (findings.length > limit) lines.push(`…and ${findings.length - limit} more.`);
  return lines.join('\n');
}

/* ---------------------------------------------------------------------------------------------
 * What users could not get done.
 *
 * Every capability gap the app is currently carrying: the reasons users hit, and how often. This is
 * the half the report never had. `analyseDay` watches the account's MONEY and LEADS — spend, runway,
 * enquiries, broadcasts — which answers "is the business healthy". It cannot answer "is the product
 * letting people down", because a refusal costs nothing and moves no number: the agent says "I can't
 * do that", the owner shrugs, and the same wall is hit again next week by somebody else.
 *
 * So these findings are deliberately different in one way. A data finding carries resolved work —
 * this campaign id, these enquiry ids — and the owner's approval applies exactly that. A capability
 * gap is a missing piece of the product: closing it means changing code, so it carries NO action.
 * It is a judgement call by design, and a button claiming otherwise would be the report pretending
 * to know something it does not.
 * ------------------------------------------------------------------------------------------- */

export interface CapabilityGapRow {
  /** The machine reason the refusal carried, e.g. `needs_booking_trigger`. */
  reason: string;
  surface?: string;
  /** What the user actually asked for, in their words. */
  ask?: string;
  createdAt?: string;
}

/** The reasons we know, said the way an owner would say them. Falls back to the raw code. */
const GAP_IN_OWNER_WORDS: Record<string, string> = {
  needs_booking_trigger: 'time a step from the appointment without using the "appointment booked" trigger',
  unknown_trigger: 'start a flow from an event this system does not fire on',
  no_steps: 'save an automation with nothing to do',
  delay_too_long: 'wait longer than a delay step allows inside a flow',
  empty_message: 'send a message with no text',
  empty_email: 'send an email with no body',
  no_template: 'send a template without naming which one',
  unknown_step: 'use a step kind the runner does not have',
  keywords_not_supported: 'filter a flow by keyword on a trigger that carries no message text',
  action_needs_identity_trigger_lacks: 'message or call someone whose event carries no phone number',
  impossible_action: 'send a WhatsApp or place a call from an event that yields no phone number',
  duplicate_flow: 'run a second flow on a trigger that already has one',
  scheduler_cannot_run_notify: 'notify the team from a lead- or booking-triggered automation',
  scheduler_cannot_run_webhook: 'call their own webhook from a lead- or booking-triggered automation',
  scheduler_cannot_run_split: 'split an A/B test on a lead- or booking-triggered automation',
  scheduler_cannot_run_qualify: 'score a lead and branch on it in a scheduled automation',
  scheduler_cannot_run_follow_up: 'schedule a follow-up from a scheduled automation',
  scheduler_cannot_run_questions: 'ask the qualifying questions from a scheduled automation',
  scheduler_cannot_run_ai_reply: 'have the AI reply from a scheduled automation',
  no_untag_internal_action: 'remove a tag once a lead has moved on',
  quiet_hours_timezone_not_stored: 'have quiet hours follow their own timezone',
};

export function describeGapReason(reason: string): string {
  return GAP_IN_OWNER_WORDS[reason] ?? reason.replace(/_/g, ' ');
}

/**
 * Turn raw gap rows into findings.
 *
 * Repetition is the whole point: one owner hitting a wall once is a note, several hitting the same
 * wall is the product failing and belongs at the top of the report as blocked.
 */
export function analyseCapabilityGaps(
  gaps: readonly CapabilityGapRow[],
  options: { limit?: number; repeatedAt?: number } = {},
): Finding[] {
  const limit = Math.max(1, options.limit ?? 5);
  const repeatedAt = Math.max(2, options.repeatedAt ?? 2);
  const byReason = new Map<string, { reason: string; surface: string; count: number; example: string; last: string }>();

  for (const gap of gaps) {
    const reason = String(gap?.reason ?? '').trim();
    if (!reason) continue;
    const surface = String(gap?.surface ?? 'unknown');
    const key = `${surface}::${reason}`;
    const seen = String(gap?.createdAt ?? '');
    const existing = byReason.get(key);
    if (existing) {
      existing.count += 1;
      if (seen > existing.last) existing.last = seen;
      if (!existing.example && gap?.ask) existing.example = String(gap.ask);
    } else {
      byReason.set(key, {
        reason,
        surface,
        count: 1,
        example: String(gap?.ask ?? ''),
        last: seen,
      });
    }
  }

  return [...byReason.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
    .map((entry) => {
      const who = entry.example ? ` — last asked: "${entry.example.slice(0, 120)}"` : '';
      return {
        id: `gap:${entry.reason}`,
        severity: entry.count >= repeatedAt ? ('blocked' as Severity) : ('note' as Severity),
        title: `Users could not ${describeGapReason(entry.reason)}`,
        evidence:
          `${entry.count} request${entry.count === 1 ? '' : 's'} in the last 14 days` +
          (entry.last ? `, most recent ${entry.last.slice(0, 10)}` : '') +
          who,
        recommendation:
          'Nothing in the account is wrong; the product is missing this. It needs a code change, so ' +
          'there is no button here that pretends to fix it — mention it in the next conversation and ' +
          'I will implement it and add a test that keeps it working.',
        // It reaches no customer and spends nothing, but it does need a person to decide.
        needsReview: true,
      };
    });
}
