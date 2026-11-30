/**
 * A webinar, as one object instead of five manual jobs.
 *
 * WHY THIS EXISTS
 * ---------------
 * Running a webinar today is a sequence of things somebody has to remember: get the template
 * approved, blast the list, remind the registrants 24 hours out, remind them again an hour before,
 * chase the no-shows, then work out what it earned. Each step lives in a different screen, and the
 * two numbers that decide whether any of it works — show-up rate and close rate — are not computed
 * anywhere at all.
 *
 * So this module is the arithmetic, not the sending. `planWebinarMessages` turns one date into the
 * message calendar (the caller sends it, with its own approvals and caps), and `summariseWebinar`
 * turns attendance and closes into the two rates that decide whether the next session is worth
 * running.
 *
 * Pure: no clock, no database, so the gate can prove the arithmetic.
 */

export type WebinarAudience = 'registered' | 'no_show' | 'attended';

export type WebinarMessageKind =
  /** 24 hours before: the one that sets the appointment. */
  | 'reminder_24h'
  /** One hour before: the one that produces attendance. */
  | 'reminder_1h'
  /** At start: "we are live". */
  | 'starting_now'
  /** Two hours after: the recording, for people who did not come. */
  | 'recording_to_no_show'
  /** The day after: book the closing call with whoever stayed to the end. */
  | 'booking_ask';

export interface WebinarMessagePlan {
  kind: WebinarMessageKind;
  /** When it goes out. */
  at: Date;
  audience: WebinarAudience;
  /** How it should be sent, given WhatsApp's own rules — not a preference. */
  channel: 'template' | 'freeform' | 'call';
  note: string;
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

/**
 * The message calendar for one session.
 *
 * `registeredUpdatedAt` is not needed here on purpose: whether a registrant is still inside WhatsApp's
 * 24-hour window is a fact about their last inbound message, which the sender knows and this plan
 * does not. So the plan states what KIND of message it is, and the sender decides template vs
 * free-form — the honest split, because getting it wrong in advance is a refused send.
 */
export function planWebinarMessages(
  startAt: Date,
  opts: { formSlug?: string | null; hostName?: string | null } = {},
): WebinarMessagePlan[] {
  const start = new Date(startAt);
  const label = opts.hostName ? `${opts.hostName}'s session` : 'the session';
  return [
    {
      kind: 'reminder_24h',
      at: new Date(start.getTime() - 24 * HOUR),
      audience: 'registered',
      channel: 'template',
      note: 'A marketing template is legal here and is what sets the appointment. Say the time and the value, not just the day.',
    },
    {
      kind: 'reminder_1h',
      at: new Date(start.getTime() - 1 * HOUR),
      audience: 'registered',
      channel: 'template',
      note: 'The single message that decides attendance. One tap to join, time in bold.',
    },
    {
      kind: 'starting_now',
      at: new Date(start.getTime()),
      audience: 'registered',
      channel: 'template',
      note: `We are live — ${label} has started. Keep it to one line and one link.`,
    },
    {
      kind: 'recording_to_no_show',
      at: new Date(start.getTime() + 2 * HOUR),
      audience: 'no_show',
      channel: 'template',
      note: 'The recording, for the people who registered and did not come. This is where the missed closes come back.',
    },
    {
      kind: 'booking_ask',
      at: new Date(start.getTime() + 20 * HOUR),
      audience: 'attended',
      channel: 'call',
      note: 'Whoever stayed to the end is the warmest list you will ever have. Call them; do not text them.',
    },
  ];
}

export interface WebinarOutcome {
  registered: number;
  attended: number;
  /** Attendees who booked a call (or asked to buy). */
  booked: number;
  /** Attendees who actually paid. */
  closed: number;
  /** Revenue booked in paise. */
  revenuePaise: number;
  /** What the session cost: ads + WhatsApp. */
  spendPaise: number;
}

export interface WebinarSummary {
  /** Attended ÷ registered, as a percentage. Null when nobody registered. */
  showUpPct: number | null;
  /** Closed ÷ attended. Null when nobody came — not 0, which would read as a bad session rather than an empty room. */
  closePct: number | null;
  /** Booked ÷ attended: how well the session itself converted intent. */
  bookingPct: number | null;
  revenuePaise: number;
  /** Cost ÷ closed. Null when nobody closed; that is a fact, not a zero. */
  costPerPayerPaise: number | null;
  /** Revenue ÷ spend. Below 1 means the session lost money. */
  roas: number | null;
  verdict: string;
}

export function summariseWebinar(outcome: WebinarOutcome): WebinarSummary {
  const registered = Math.max(0, Number(outcome.registered) || 0);
  const attended = Math.max(0, Number(outcome.attended) || 0);
  const booked = Math.max(0, Number(outcome.booked) || 0);
  const closed = Math.max(0, Number(outcome.closed) || 0);
  const revenuePaise = Math.max(0, Number(outcome.revenuePaise) || 0);
  const spendPaise = Math.max(0, Number(outcome.spendPaise) || 0);

  const pct = (part: number, whole: number): number | null =>
    whole > 0 ? Math.round((part / whole) * 1000) / 10 : null;

  const showUpPct = pct(attended, registered);
  const closePct = pct(closed, attended);
  const bookingPct = pct(booked, attended);
  const costPerPayerPaise = closed > 0 && spendPaise > 0 ? Math.round(spendPaise / closed) : null;
  const roas = spendPaise > 0 ? Math.round((revenuePaise / spendPaise) * 100) / 100 : null;

  let verdict: string;
  if (!registered) {
    verdict = 'Nobody registered, so there is nothing to judge here except the invitation.';
  } else if (!attended) {
    verdict = `${registered} registered and nobody came. The problem is the reminder sequence, not the offer.`;
  } else if (!closed) {
    verdict = `${attended} came and nobody bought. The offer or the closing call is the problem — not the ads.`;
  } else if (roas !== null && roas < 1) {
    verdict = `${closed} closed for ₹${Math.round(revenuePaise / 100).toLocaleString('en-IN')} against ₹${Math.round(spendPaise / 100).toLocaleString('en-IN')} spent: it lost money.`;
  } else {
    verdict = `${closed} closed from ${attended} in the room. Show-up ${showUpPct}%, close ${closePct}%.`;
  }

  return { showUpPct, closePct, bookingPct, revenuePaise, costPerPayerPaise, roas, verdict };
}

/**
 * What the numbers say to do next.
 *
 * The point of splitting the funnel is that each broken stage has a different fix, and reaching for
 * the wrong one is how a month gets spent on the wrong thing: more ads cannot fix a close rate, and a
 * better offer cannot fix a show-up rate.
 */
export function nextActionFor(summary: WebinarSummary): { stage: 'invitation' | 'reminders' | 'offer' | 'scale' | 'none'; advice: string } {
  if (summary.showUpPct === null) {
    return { stage: 'invitation', advice: 'No registrations: fix the ad and the invitation before touching anything else.' };
  }
  if (summary.showUpPct < 20) {
    return {
      stage: 'reminders',
      advice: 'Show-up is under 20%. Keep the ad, rebuild the reminder sequence — 24h, 1h and live. Do not buy more registrations into an empty room.',
    };
  }
  if (summary.closePct !== null && summary.closePct < 5) {
    return {
      stage: 'offer',
      advice: 'People are arriving and not buying. Change the offer and the closing call script — more traffic will only produce more people who do not buy.',
    };
  }
  if (summary.roas !== null && summary.roas >= 3) {
    return { stage: 'scale', advice: 'It is profitable. Put more budget behind this exact session format and creative.' };
  }
  return { stage: 'scale', advice: 'It is working. Repeat the same format and raise the budget in steps you can measure.' };
}
