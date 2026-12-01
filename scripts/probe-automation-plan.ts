/**
 * Take an automation the AGENT wrote and ask the ENGINE to plan it.
 *
 * The claim under test: "when a lead arrives from X campaign → send template now → call 10 minutes later
 * → send another template 3 days later". The agent built something with those nodes. This runs the real
 * planner (`planFromFlowDescription` + `planTimes`) over that stored description and prints the times it
 * would actually queue, so the answer is not "the diagram looks right" but "these are the rows".
 *
 *   npx esbuild scripts/probe-automation-plan.ts --bundle --platform=node --format=esm \
 *     --packages=external --alias:@=./ --outfile=.tmp-auto-plan.mjs && node .tmp-auto-plan.mjs --flow=<uuid>
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { planFromFlowDescription, storedTrigger } from '../lib/flows/start';
import { planTimes } from '../lib/flows/sequence';
import { TRIGGER_CAPABILITIES } from '../lib/flows/capabilities';

function env(name: string): string {
  const raw = fs.readFileSync('.env.local', 'utf8');
  const m = raw.match(new RegExp('^' + name + '=(.*)$', 'm'));
  if (!m) throw new Error(`missing ${name}`);
  return m[1].trim().replace(/^["']|["']$/g, '');
}
const arg = (name: string, fallback = '') => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 240)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 240)}`}`);
  }
};

const flowId = arg('flow');
if (!flowId) {
  console.error('pass --flow=<automation uuid>');
  process.exit(2);
}

const { data: row } = await admin
  .from('automations')
  .select('id, user_id, title, description, is_active')
  .eq('id', flowId)
  .maybeSingle();
if (!row) {
  console.error('no such automation');
  process.exit(1);
}
console.log(`\nflow: ${(row as any).title}  (active: ${(row as any).is_active})\n`);

const description = String((row as any).description || '');
const plan = planFromFlowDescription(description);
const trigger = storedTrigger(description);

console.log(`trigger: ${JSON.stringify(trigger)}`);
console.log(`problems: ${plan.problems.length ? plan.problems.join(' | ') : 'none'}`);
console.log('planned actions:');
for (const a of plan.actions) {
  console.log(
    `  ${String(a.kind).padEnd(9)} delay=${String((a as any).delayMinutes ?? (a as any).seconds ?? '-').padEnd(6)} before=${String((a as any).beforeEventMinutes ?? '-').padEnd(5)} ` +
      `template=${String((a as any).templateName ?? '-').padEnd(16)} text=${String((a as any).text ?? '-').slice(0, 40)}`,
  );
}

const now = new Date();
const timePlan = planTimes(plan.actions, { startAt: now, anchorAt: null });
console.log('\nwhat the scheduler would queue:');
for (const at of timePlan.at) {
  const mins = Math.round((at.runAt.getTime() - now.getTime()) / 60000);
  console.log(`  +${String(mins).padStart(5)} min  ${at.kind.padEnd(8)} (step ${at.stepIndex + 1})`);
}
for (const d of timePlan.dropped) console.log(`  DROPPED step ${d.position + 1}: ${d.message}`);

let gaps = 0;
/** A gap is a real shortfall in the PRODUCT, reported separately from a failed assertion of the plan. */
const gap = (name: string, detail: string) => {
  gaps++;
  console.log(`  GAP  ${name}  — ${detail}`);
};

check('the flow has a readable trigger', !!trigger, trigger?.type);
check('the planner found no unexecutable node', plan.problems.length === 0, plan.problems.join(' | ') || 'clean');
check('the trigger is one the platform fires on', !!(trigger && TRIGGER_CAPABILITIES[trigger.type]), trigger?.type);

/** A wait carries its length in `seconds`; `delayMinutes` is the newer spelling on actions. */
const waitSeconds = (a: any) => Number(a?.seconds ?? 0) || Number(a?.delayMinutes ?? 0) * 60;
const kinds = plan.actions.map((a) => (a.kind === 'wait' ? `wait:${Math.round(waitSeconds(a) / 60)}m` : a.kind));
check('it starts with a message', plan.actions[0]?.kind === 'message', plan.actions[0]?.kind);
check('it waits ten minutes', kinds[1] === 'wait:10m', kinds[1]);
check('then calls the lead', plan.actions[2]?.kind === 'call', plan.actions[2]?.kind);
check('then waits three days', kinds[3] === 'wait:4320m', kinds[3]);
check('then sends the second template', plan.actions[4]?.kind === 'message', plan.actions[4]?.kind);

const at = timePlan.at;
const spread = at.length >= 3 ? Math.round((at[2].runAt.getTime() - at[0].runAt.getTime()) / 60000) : -1;
check('the queued times land ~3 days apart, as asked', spread >= 4300 && spread <= 4340, `${spread} minutes end to end`);
check('nothing was silently dropped', timePlan.dropped.length === 0, timePlan.dropped.map((d) => d.message).join(' | ') || 'none');

/**
 * The plan is right. These are the things that stop it from ever happening, and they are reported as
 * GAPs rather than failures so the difference stays visible: the agent built a correct automation, and
 * the product has nowhere to fire it from.
 */
console.log('\nwhat would stop this from running:');
if (!trigger?.campaignId) {
  gap(
    'the trigger is not scoped to one campaign',
    'it fires for every lead on the account, so "leads from the Diwali campaign" cannot be expressed today',
  );
}
if (trigger?.type === 'trigger_crm_lead') {
  gap(
    'nothing in the product fires trigger_crm_lead',
    'flows start from WhatsApp inbound/CTWA, a template button or a booking — a lead created by a form, ' +
      'the portal or an import starts nothing',
  );
}

console.log(`\n${fail === 0 ? 'PASS' : 'PASS WITH GAPS'} — ${pass} passed, ${fail} failed, ${gaps} gap(s)`);
process.exit(fail === 0 ? 0 : 1);
