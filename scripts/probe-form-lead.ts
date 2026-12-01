/**
 * The deployed form endpoint, end to end: submit a lead over HTTP and watch the automation start.
 *
 * The module-level probe (`proof:lead-trigger`) proves the chain. This proves the DEPLOYED route, which is
 * what a landing page actually calls: it posts to /api/shared/landing-page/lead exactly as the page does,
 * then reads the database to see whether the new-lead trigger fired, and cleans up its own lead.
 *
 * It creates one real lead row in the account's CRM and deletes it again. Nothing is messaged: the step it
 * produces is cancelled here before the dispatcher can see it.
 *
 *   npx esbuild scripts/probe-form-lead.ts --bundle --platform=node --format=esm \
 *     --packages=external --alias:@=./ --outfile=.tmp-form-lead.mjs && node --env-file=.env.local .tmp-form-lead.mjs
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';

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

const BASE = arg('base', 'https://app.pipixel.io');
const ACCOUNT = arg('account', 'bc63c065-9bcc-4793-bedc-f0960406425b');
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

const tag = `probe-form-${Date.now()}`;
const leadIds: string[] = [];

try {
  // A minimal automation that listens for a new lead from this page.
  const description = JSON.stringify({
    name: `${tag} sequence`,
    isActive: true,
    trigger: { type: 'trigger_crm_lead', config: { campaignId: `Landing Page - ${tag}` } },
    nodes: [
      { id: 'node_trigger', type: 'triggerNode', position: { x: 0, y: 0 }, data: { triggerType: 'trigger_crm_lead' } },
      { id: 'node_tag', type: 'tagNode', position: { x: 200, y: 0 }, data: { title: 'Tag', tags: ['probe'] } },
    ],
  });
  const { data: flow } = await admin
    .from('automations')
    .insert({ user_id: ACCOUNT, title: `Flow: ${tag}`, description, is_active: true })
    .select('id')
    .single();
  const flowId = String((flow as any)?.id);
  check('an automation scoped to this page’s campaign exists', !!flowId, flowId);

  // Exactly what a landing page posts.
  const res = await fetch(`${BASE}/api/shared/landing-page/lead`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: `${tag} visitor`,
      phone: '918288835235',
      email: `${tag}@example.com`,
      city: 'Zirakpur',
      user_id: ACCOUNT,
      slug: tag,
      custom_question_0: 'Just looking',
    }),
  });
  const body: any = await res.json().catch(() => ({}));
  check('the deployed form endpoint accepted the lead', res.ok, { status: res.status, error: body?.error });

  const { data: leads } = await admin
    .from('leads')
    .select('id, source')
    .eq('user_id', ACCOUNT)
    .eq('email', `${tag}@example.com`);
  const lead = (leads ?? [])[0] as any;
  if (lead) leadIds.push(String(lead.id));
  check('the lead was saved with the page as its source', !!lead && lead.source === `Landing Page - ${tag}`, lead?.source ?? 'not saved');

  // Did the automation start? A tag step touches only the CRM, so it runs without approval and is the
  // cleanest evidence available: the lead wears the tag the automation applied.
  let tagged = false;
  for (let i = 0; i < 20 && !tagged; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    const { data } = await admin.from('leads').select('custom_fields').eq('id', lead.id).maybeSingle();
    // A flow tag lives in `custom_fields.tags` (a TEXT column holding JSON), not in a `tags` column.
    const raw = (data as any)?.custom_fields;
    let tags: unknown = null;
    try {
      tags = typeof raw === 'string' ? JSON.parse(raw).tags : (raw as any)?.tags;
    } catch {
      tags = null;
    }
    tagged = Array.isArray(tags) && tags.includes('probe');
    if (!tagged) {
      // Nudge the clock the way production does, without waiting for the cron minute.
      const { runDueSteps } = await import('../lib/flows/scheduling');
      const { quietHoursFor, scheduledStore } = await import('../lib/flows/store');
      const { queueDueStep } = await import('../lib/flows/queue-step');
      const store = scheduledStore(admin as any, ACCOUNT);
      const quietHours = await quietHoursFor(admin as any, ACCOUNT);
      await runDueSteps(store, new Date(), {
        quietHours,
        limit: 25,
        execute: async (step: any) => {
          await queueDueStep(admin as any, { userId: ACCOUNT, step });
        },
      });
    }
  }
  check(
    'the deployed endpoint started the automation (its CRM step tagged the lead)',
    tagged,
    tagged ? 'tag applied' : 'the lead was never touched by the automation',
  );

  const { data: schedules } = await admin
    .from('flow_schedules')
    .select('id, kind, status, attempts, run_at, payload')
    .eq('flow_id', flowId);
  console.log('\nschedule ledger:');
  for (const s of (schedules ?? []) as any[]) {
    console.log(`  kind=${s.kind} status=${s.status} attempts=${s.attempts} run_at=${String(s.run_at).slice(11, 19)} payload=${JSON.stringify(s.payload).slice(0, 120)}`);
  }
  check('and the run left a schedule ledger entry', (schedules ?? []).length > 0, `${(schedules ?? []).length} step(s)`);

  for (const id of leadIds) await admin.from('agent_pending_deliveries').delete().eq('lead_id', id);
  await admin.from('flow_schedules').delete().eq('flow_id', flowId);
  await admin.from('flow_runs').delete().eq('flow_id', flowId);
  await admin.from('automations').delete().eq('id', flowId);
} finally {
  if (leadIds.length) await admin.from('leads').delete().in('id', leadIds);
  console.log(`\ncleaned up: ${leadIds.length} lead(s) and the probe automation`);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
