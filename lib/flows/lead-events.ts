import type { SupabaseClient } from '@supabase/supabase-js';
import { fireFlowTrigger } from './ingress';

/**
 * "WHEN A NEW LEAD ARRIVES" — the bell that was never wired.
 *
 * Measured 1 Dec: `trigger_crm_lead` existed as a trigger, appeared in the builder, could be planned,
 * scheduled and delivered — and **nothing in the product ever fired it**. Flows started from a WhatsApp
 * message, an ad click-to-WhatsApp, a template button or a booking. A lead created by a landing page, a
 * portal webhook or Meta's own lead forms started nothing at all, so every "when a lead comes in, do X"
 * automation was a diagram. The agent found this by itself when it built a Diwali sequence and then said,
 * correctly, that the webinar form would not start it.
 *
 * Every source that creates a lead now calls this one function, so the four of them cannot drift:
 *
 *   landing-page form  → `app/api/shared/landing-page/lead`
 *   portal webhook     → `app/api/webhooks/housing/[token]`
 *   Meta lead ads      → `app/api/webhooks/facebook` (instant forms) and `app/api/cron/sync-meta-leads`
 *
 * WHAT IS DELIBERATELY NOT WIRED: CSV / spreadsheet imports and CRM bulk sync. A 16,000-row import that
 * fired this would start sixteen thousand sequences at once and ring sixteen thousand people. Bulk data
 * arriving is not a lead arriving; if that is ever wanted it needs its own explicit switch and its own
 * pacing, not this function.
 *
 * THE CAMPAIGN IS WHAT MAKES IT USEFUL. "When a lead comes from the Diwali campaign" only means something
 * if the event carries which campaign the lead came from, so this passes the lead's `campaign_id` and its
 * `source` label, and `matchesFlowTrigger` accepts a flow scoped to either.
 *
 * It never throws: a broken automation must not fail a form submission or delay Meta's webhook
 * acknowledgement. A failure is logged with the lead id and reported to the caller.
 */

export interface NewLeadEvent {
  userId: string;
  leadId: string;
  /** The ad campaign this lead came from, when the platform knows it (`leads.campaign_id`). */
  campaignId?: string | null;
  /** The human-readable provenance: "Landing Page - diwali-webinar", "Housing.com", "Facebook Ads". */
  source?: string | null;
}

export interface NewLeadResult {
  started: Array<{ flowId: string; title: string; queued: number }>;
  skipped: Array<{ flowId: string; title: string; why: string }>;
  error?: string;
}

export async function fireNewLeadFlow(
  supabaseAdmin: SupabaseClient,
  event: NewLeadEvent,
): Promise<NewLeadResult> {
  const empty: NewLeadResult = { started: [], skipped: [] };
  if (!event?.userId || !event?.leadId) {
    return { ...empty, error: 'no user or lead id, so no automation could be looked up' };
  }
  try {
    const fired = await fireFlowTrigger(supabaseAdmin, {
      userId: event.userId,
      trigger: 'trigger_crm_lead',
      leadId: event.leadId,
      campaignId: event.campaignId ? String(event.campaignId) : null,
      source: event.source ? String(event.source) : null,
      // One run per lead per source. A replayed webhook, a retried fetch or a double-submitted form
      // must not start the sequence twice; the ledger refuses a duplicate runKey.
      runKey: `lead:${event.leadId}`,
    });
    if (fired.started.length) {
      console.log(
        `[New lead] started ${fired.started.length} automation(s) for lead ${event.leadId}: ` +
          fired.started.map((s) => `${s.title} (${s.queued} step(s))`).join(', '),
      );
    }
    return {
      started: fired.started.map((s) => ({ flowId: s.flowId, title: s.title, queued: s.queued })),
      skipped: fired.skipped.map((s) => ({ flowId: s.flowId, title: s.title, why: s.why })),
    };
  } catch (err: any) {
    const message = String(err?.message || err).slice(0, 300);
    console.error(`[New lead] could not start automations for lead ${event.leadId}: ${message}`);
    return { ...empty, error: message };
  }
}
