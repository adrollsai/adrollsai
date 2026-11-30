/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows are untyped (stale generated types). */
/**
 * Record the capability gaps found by the user-journey audit.
 *
 * These are the node types and settings that exist in the registry but that the SCHEDULED flow
 * path (`lib/flows/start.ts` -> the ledger) cannot run, plus one configuration gap. Each was found
 * by driving the matrix, and each is recorded here rather than left silent so it shows up in
 * `GET /api/agent/capability-gaps?days=14&all=1` next to the gaps real users produce.
 *
 * Run once:  npx esbuild scripts/record-audit-gaps.ts --bundle --platform=node --format=esm \
 *              --packages=external --alias:@=./ --outfile=.tmp-audit-gaps.mjs --log-level=warning \
 *            && node --env-file=.env.local .tmp-audit-gaps.mjs
 */
import { createClient } from '@supabase/supabase-js';
import { recordCapabilityGap, type CapabilityGap } from '../lib/agent/capability-gap';

const GAPS: Array<Pick<CapabilityGap, 'surface' | 'reason' | 'ask' | 'refusal'> & { detail?: Record<string, unknown> }> = [
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_notify',
    ask: '"tell my team when a lead comes in from my Facebook campaign"',
    refusal:
      'A notifyNode validates and is listed as executable, but the scheduled planner has no branch for it, ' +
      'so on a CRM-lead or booking trigger the step is dropped with "not a step the scheduler can run". ' +
      'It only ever runs on the inbound WhatsApp path.',
  },
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_webhook',
    ask: '"post to my own CRM webhook when a lead is added"',
    refusal:
      'customApiNode / custom_webhook are listed as executed but the scheduled planner does not recognise them, ' +
      'so a webhook step on a CRM or booking trigger never fires.',
  },
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_split',
    ask: '"send variant A to half my leads and variant B to the other half"',
    refusal:
      'action_split_traffic routes correctly in the WhatsApp runner and in resolveExecutionPlan, but the ' +
      'scheduled planner drops it, so an A/B split on a CRM or booking trigger never branches.',
  },
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_qualify',
    ask: '"score the lead and only follow up with the hot ones"',
    refusal:
      'action_qualify scores answers in the WhatsApp runner but the scheduled planner drops it, so a ' +
      'qualification score cannot gate a follow-up on the CRM or booking path.',
  },
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_follow_up',
    ask: '"schedule a follow-up in three days"',
    refusal:
      'action_follow_up is documented as writing next_action_due_at so the follow-up engine picks it up, ' +
      'but the scheduled planner drops it, so the step writes nothing.',
  },
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_questions',
    ask: '"ask them the qualifying questions over WhatsApp"',
    refusal:
      'action_whatsapp_questions attaches the question set in the WhatsApp runner, but the scheduled planner ' +
      'drops it, so the questions are never attached on a CRM or booking trigger.',
  },
  {
    surface: 'flow',
    reason: 'no_untag_internal_action',
    ask: '"remove the hot tag once they have bought"',
    refusal:
      'action_remove_tag validates, but the internal writer only knows note / tag / stage / assign — there is no ' +
      'untag, so the step has nowhere to land.',
  },
  {
    surface: 'flow',
    reason: 'scheduler_cannot_run_ai_reply',
    ask: '"have the AI answer them on WhatsApp"',
    refusal:
      'aiAgentNode drafts a reply in the WhatsApp runner but the scheduled planner drops it, so an AI-authored ' +
      'message cannot be planned on the CRM or booking path.',
  },
  {
    surface: 'flow',
    reason: 'quiet_hours_timezone_not_stored',
    ask: '"do not message anyone between 9pm and 9am"',
    refusal:
      'QuietHours.timeZone is honoured by isQuiet/nextAllowedTime now, but flow_settings has no timezone column, ' +
      'so quietHoursFor() cannot supply one and a real account still has its quiet hours evaluated in the ' +
      "server's timezone. Needs a migration adding flow_settings.timezone (or reading the account timezone).",
  },
];

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error('missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY — run with --env-file=.env.local');
    process.exit(1);
  }
  const supabase = createClient(url, key);
  const { data: owner } = await supabase
    .from('leads')
    .select('user_id')
    .not('user_id', 'is', null)
    .limit(1)
    .maybeSingle();
  const userId = (owner as any)?.user_id;
  if (!userId) {
    console.error('could not resolve an account to record against');
    process.exit(1);
  }

  let recorded = 0;
  for (const gap of GAPS) {
    const id = await recordCapabilityGap(supabase, {
      userId,
      surface: gap.surface,
      reason: gap.reason,
      ask: gap.ask,
      refusal: gap.refusal,
      detail: { source: 'user-journey-audit', ...(gap.detail ?? {}) },
    });
    if (id) recorded += 1;
    console.log(`${id ? '✓' : '✗'} ${gap.reason}`);
  }
  console.log(`\nrecorded ${recorded}/${GAPS.length} gaps for account ${userId}`);
  if (recorded !== GAPS.length) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
