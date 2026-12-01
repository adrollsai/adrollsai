/**
 * A lead arrives → the automation starts → and only the owner's yes lets it send by itself.
 *
 * This is the whole chain, on the live database, with a throwaway lead and a template that already exists:
 *
 *   1. a lead is created exactly as a landing-page form would create it;
 *   2. `fireNewLeadFlow` fires the new-lead trigger, and `flow_schedules` gains the step;
 *   3. with no consent from the owner, the step lands as `pending_approval` and SAYS WHY;
 *   4. with the owner's approval recorded, a second lead's step lands `approved` — and is then cancelled by
 *      this probe before the dispatcher can send it, because a verification script must not message anybody.
 *
 *   npx esbuild scripts/probe-lead-trigger.ts --bundle --platform=node --format=esm \
 *     --packages=external --alias:@=./ --outfile=.tmp-lead-trigger.mjs && node --env-file=.env.local .tmp-lead-trigger.mjs
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
// @ts-ignore - the app's own modules, bundled by esbuild
import { fireNewLeadFlow } from '../lib/flows/lead-events';
// @ts-ignore
import { flowActionId } from '../lib/flows/consent';
// @ts-ignore
import { listWhatsAppTemplates } from '../lib/whatsapp/templates';
// @ts-ignore
import { runDueSteps } from '../lib/flows/scheduling';
// @ts-ignore
import { quietHoursFor, scheduledStore } from '../lib/flows/store';
// @ts-ignore
import { queueDueStep } from '../lib/flows/queue-step';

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

const ACCOUNT = arg('account', 'bc63c065-9bcc-4793-bedc-f0960406425b');
const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 260)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 260)}`}`);
  }
};

const tag = `probe-lead-${Date.now()}`;
const created = { leads: [] as string[], flows: [] as string[], events: [] as string[] };

try {
  // ── an approved template, or there is nothing legal to send
  const templates = (await listWhatsAppTemplates(admin as any, ACCOUNT)) ?? [];
  const approved = (templates as any[]).filter((t) => String(t?.status || '').toUpperCase() === 'APPROVED');
  check('the account has an approved template to build the step from', approved.length > 0, `${approved.length} approved`);
  const templateName = String(approved[0]?.name || '');
  console.log(`\nusing template "${templateName}"\n`);

  // ── a flow that listens for a new lead, with one template step
  const description = JSON.stringify({
    name: `${tag} sequence`,
    isActive: true,
    trigger: { type: 'trigger_crm_lead', config: {} },
    nodes: [
      { id: 'node_trigger', type: 'triggerNode', position: { x: 0, y: 0 }, data: { triggerType: 'trigger_crm_lead' } },
      { id: 'node_send', type: 'whatsappTemplateNode', position: { x: 200, y: 0 }, data: { title: 'Send', templateName } },
    ],
  });
  const { data: flow, error: flowErr } = await admin
    .from('automations')
    .insert({ user_id: ACCOUNT, title: `Flow: ${tag}`, description, is_active: true })
    .select('id')
    .single();
  check('a new-lead automation is saved and active', !flowErr && !!(flow as any)?.id, flowErr?.message);
  const flowId = String((flow as any).id);
  created.flows.push(flowId);

  const newLead = async (suffix: string) => {
    const { data, error } = await admin
      .from('leads')
      .insert({
        user_id: ACCOUNT,
        name: `${tag} ${suffix}`,
        phone: '918288835235', // the only number outbound tests may reach
        source: 'Landing Page - probe',
        pipeline_stage: 'New',
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(error.message);
    created.leads.push(String((data as any).id));
    return String((data as any).id);
  };

  const deliveriesFor = async (leadId: string) => {
    const { data } = await admin
      .from('agent_pending_deliveries')
      .select('id, status, template_name, body, error_message')
      .eq('lead_id', leadId);
    return (data ?? []) as any[];
  };

  /**
   * Run the clock's own tick instead of waiting for the next minute.
   *
   * `runDueSteps` + `queueDueStep` are exactly what `/api/cron/flows` calls, so this is not a simulation of
   * the scheduler — it IS the scheduler, with the clock handed to it. It queues approvals and applies
   * CRM-only steps; it never sends anything.
   */
  const tickScheduler = async () => {
    const store = scheduledStore(admin as any, ACCOUNT);
    const quietHours = await quietHoursFor(admin as any, ACCOUNT);
    return runDueSteps(store, new Date(), {
      quietHours,
      limit: 25,
      execute: async (step: any) => {
        await queueDueStep(admin as any, { userId: ACCOUNT, step });
      },
    });
  };

  // ── 1. no consent yet: the automation starts, the step waits, and says why
  const leadA = await newLead('A');
  const firedA = await fireNewLeadFlow(admin as any, { userId: ACCOUNT, leadId: leadA, source: 'Landing Page - probe' });
  check('the new-lead trigger found the automation', firedA.started.length === 1, firedA.started);
  check('and scheduled its step', Number(firedA.started[0]?.queued) >= 1, firedA.started[0]?.queued);

  await tickScheduler();
  const rowsA = await deliveriesFor(leadA);
  check('the step was queued for this lead', rowsA.length === 1, rowsA.length);
  check('it is NOT auto-approved without the owner', rowsA[0]?.status === 'pending_approval', rowsA[0]?.status);
  check(
    'and the row says why, in a sentence',
    /has not been approved by the owner/.test(String(rowsA[0]?.error_message || '')),
    rowsA[0]?.error_message,
  );
  check('the step names the approved template', rowsA[0]?.template_name === templateName, rowsA[0]?.template_name);

  // ── 2. the same lead again is not a second run
  const firedAgain = await fireNewLeadFlow(admin as any, { userId: ACCOUNT, leadId: leadA, source: 'Landing Page - probe' });
  check('a replayed arrival does not start a second run', firedAgain.started.every((s) => s.queued === 0) || firedAgain.started.length === 0, firedAgain.started);
  check('so there is still exactly one step for that lead', (await deliveriesFor(leadA)).length === 1);

  // ── 3. the owner approves THE automation
  const { data: consent, error: consentErr } = await admin
    .from('agent_events')
    .insert({
      user_id: ACCOUNT,
      event_type: 'PENDING_ACTION_APPROVAL',
      status: 'approved',
      scheduled_for: new Date().toISOString(),
      payload: { actionType: 'create_routine', actionId: flowActionId(flowId), title: `${tag} sequence`, approvedBy: 'probe (owner consent)' },
    })
    .select('id')
    .single();
  check('the owner’s approval is recorded for this automation', !consentErr, consentErr?.message);
  created.events.push(String((consent as any)?.id));

  const leadB = await newLead('B');
  const firedB = await fireNewLeadFlow(admin as any, { userId: ACCOUNT, leadId: leadB, source: 'Landing Page - probe' });
  await tickScheduler();
  const rowsB = await deliveriesFor(leadB);
  check('the second lead started the automation', firedB.started.length === 1, firedB.started);
  check('and its step is APPROVED, because the owner said yes to this automation', rowsB[0]?.status === 'approved', rowsB[0]?.status);

  // A verification script must not message anybody: cancel the queued row before the dispatcher sees it.
  for (const row of [...rowsA, ...rowsB]) {
    await admin.from('agent_pending_deliveries').update({ status: 'cancelled' }).eq('id', row.id).eq('status', row.status);
  }
  const { data: afterCancel } = await admin
    .from('agent_pending_deliveries')
    .select('status')
    .in('id', [...rowsA, ...rowsB].map((r) => r.id));
  check('nothing was left queued to send', (afterCancel ?? []).every((r: any) => r.status === 'cancelled'), (afterCancel ?? []).map((r: any) => r.status));

  // ── 4. a pause on the account stops even an approved automation
  await admin.from('flow_settings').upsert({ user_id: ACCOUNT, auto_send: false }, { onConflict: 'user_id' });
  const leadC = await newLead('C');
  await fireNewLeadFlow(admin as any, { userId: ACCOUNT, leadId: leadC, source: 'Landing Page - probe' });
  await tickScheduler();
  const rowsC = await deliveriesFor(leadC);
  check('the account kill switch holds the step even with the automation approved', rowsC[0]?.status === 'pending_approval', rowsC[0]?.status);
  await admin.from('agent_pending_deliveries').update({ status: 'cancelled' }).eq('lead_id', leadC);
  await admin.from('flow_settings').update({ auto_send: true }).eq('user_id', ACCOUNT);
} finally {
  // ── cleanup: the probe leaves nothing behind
  for (const leadId of created.leads) {
    await admin.from('agent_pending_deliveries').delete().eq('lead_id', leadId);
  }
  for (const flowId of created.flows) {
    await admin.from('flow_schedules').delete().eq('flow_id', flowId);
    await admin.from('flow_runs').delete().eq('flow_id', flowId);
    await admin.from('automations').delete().eq('id', flowId);
  }
  for (const eventId of created.events) {
    await admin.from('agent_events').delete().eq('id', eventId);
  }
  if (created.leads.length) await admin.from('leads').delete().in('id', created.leads);
  console.log(`\ncleaned up: ${created.leads.length} lead(s), ${created.flows.length} automation(s), ${created.events.length} approval row(s)`);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
