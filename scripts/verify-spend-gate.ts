/**
 * Nothing spends money or reaches a customer without a human's yes — including through an import.
 *
 * THE MEASUREMENT
 * ---------------
 * Of 304 route handlers, 11 call the approval guard. Everything else relies on a cookie: a human in a
 * browser. That works for a human. It does not work for the agent, because the agent does not only use
 * HTTP — the prompt tells it to IMPORT the app's own modules and call them, and an imported module runs
 * outside the request pipeline, where every route-level gate evaporates.
 *
 * So a sandbox script that imported `createAudienceBroadcast` or `launchCampaignAsAgent` walked around
 * the entire mechanism. Not through a flaw in it: around it. That is the single biggest thing standing
 * between "the agent can do almost anything" and "the agent can do almost anything safely".
 *
 * THE SIGNAL IS THE CREDENTIAL WE ALREADY DELIBERATELY WITHHELD
 * ------------------------------------------------------------
 * The sandbox gets the tenant's scoped token and NOT `SUPABASE_SERVICE_ROLE_KEY` — that is the fence the
 * engine is built on. So the service key is also the honest answer to "is this our code, or a script the
 * model wrote?". Present inside our routes, crons and server modules; absent in a sandbox script, and it
 * cannot be forged from there.
 *
 * This gate pins all three behaviours: a script is refused, this app is not, and the refusal is
 * actionable rather than a stack trace.
 *
 *   npm run verify:spend-gate
 */
import fs from 'node:fs';
import { guardAgentSpend, runningInsideTheApp, ApprovalRequired } from '../lib/agent/engine/approval-guard';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean | string, detail = ''): void {
  if (ok === true) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(`${name}${ok === false ? '' : `: ${ok}`}`);
    console.log(`  FAIL  ${name}${ok === false ? '' : ` — ${ok}`}${detail ? ` ${detail}` : ''}`);
  }
}

/** A Supabase client that records what was asked and can pretend an approval exists. */
function fakeDb(opts: { liveApproval: boolean; canRead?: boolean }) {
  const writes: Array<Record<string, unknown>> = [];
  const chain: any = {
    select: () => chain,
    eq: () => chain,
    gte: () => chain,
    order: () => chain,
    limit: () => chain,
    update: (row: any) => {
      writes.push(row);
      return chain;
    },
    then: (resolve: any) =>
      resolve(
        opts.canRead === false
          ? { data: null, error: { message: 'permission denied for table agent_events' } }
          : { data: opts.liveApproval ? [{ payload: { actionId: 'a-1' }, created_at: 'now' }] : [], error: null },
      ),
  };
  return { db: { from: () => chain } as any, writes };
}

const SERVICE = process.env.SUPABASE_SERVICE_ROLE_KEY;

async function main() {
  console.log('\n── the signal: are we the app, or a script? ──');
  check('inside this process the service key is present, so we count as the app', runningInsideTheApp() === true);

  // Pretend to be the sandbox: no service key.
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  check('with the key removed we count as a script (the sandbox)', runningInsideTheApp() === false);

  console.log('\n── a script WITHOUT an approval is refused ──');
  {
    const { db, writes } = fakeDb({ liveApproval: false });
    let thrown: any = null;
    try {
      await guardAgentSpend({ supabaseAdmin: db, userId: 'u1', actionType: 'ad_spend', what: 'launch an ad campaign' });
    } catch (e) {
      thrown = e;
    }
    check('it throws', thrown instanceof ApprovalRequired, thrown ? String(thrown.name) : 'nothing was thrown');
    check('the refusal names the action', /ad_spend/.test(String(thrown?.message)), String(thrown?.message || '').slice(0, 90));
    check('the refusal says nothing was done or charged', /nothing was done/i.test(String(thrown?.message)));
    check(
      'and tells the agent what to do instead',
      /ask for it first/i.test(String(thrown?.message)) && /endpoint/i.test(String(thrown?.message)),
    );
    check('and nothing was marked used', writes.length === 0);
  }

  console.log('\n── and cannot read the approvals table? Still refused (fails closed) ──');
  {
    const { db } = fakeDb({ liveApproval: false, canRead: false });
    let thrown: any = null;
    try {
      await guardAgentSpend({ supabaseAdmin: db, userId: 'u1', actionType: 'whatsapp_broadcast', what: 'send a broadcast' });
    } catch (e) {
      thrown = e;
    }
    check('a denied read is a refusal, not a pass', thrown instanceof ApprovalRequired);
  }

  console.log('\n── a script WITH a live approval goes through, exactly once ──');
  {
    const { db, writes } = fakeDb({ liveApproval: true });
    let thrown: any = null;
    try {
      await guardAgentSpend({ supabaseAdmin: db, userId: 'u1', actionType: 'ad_spend', what: 'launch an ad campaign' });
    } catch (e) {
      thrown = e;
    }
    check('it does not throw', thrown === null, String(thrown?.message || ''));
    check('it spends the grant so it cannot be reused', writes.length === 1 && (writes[0] as any).status === 'used', JSON.stringify(writes[0] || {}));
  }

  console.log('\n── inside the app, nothing changes ──');
  {
    process.env.SUPABASE_SERVICE_ROLE_KEY = SERVICE || 'restored';
    const { db, writes } = fakeDb({ liveApproval: false });
    let thrown: any = null;
    try {
      await guardAgentSpend({ supabaseAdmin: db, userId: 'u1', actionType: 'ad_spend', what: 'launch an ad campaign' });
    } catch (e) {
      thrown = e;
    }
    check('a route or cron passes without an approval row, because the human is the click', thrown === null, String(thrown?.message || ''));
    check('and no grant was consumed', writes.length === 0);
  }

  console.log('\n── every place money or a message actually leaves calls it ──');
  const chokePoints: Array<[string, string, string]> = [
    ['lib/whatsapp/broadcasts.ts', 'createAudienceBroadcast', 'whatsapp_broadcast'],
    ['lib/ads/launch-service.ts', 'launchCampaignAsAgent', 'ad_spend'],
    ['lib/agent/tools/outbound.ts', 'sendWhatsAppTemplate', 'custom'],
    ['lib/agent/tools/outbound.ts', 'sendWhatsAppText', 'custom'],
    ['lib/agent/tools/outbound.ts', 'dispatchVoiceCall', 'bulk_call'],
  ];
  for (const [file, fn, action] of chokePoints) {
    const src = fs.readFileSync(file, 'utf8');
    const at = src.indexOf(`export async function ${fn}(`) >= 0 ? src.indexOf(`export async function ${fn}(`) : src.indexOf(`export async function ${fn}`);
    check(`${fn} is guarded`, at > 0, at > 0 ? '' : `not found in ${file}`);
    if (at < 0) continue;
    // The guard must appear inside the function, before it returns anything.
    const body = src.slice(at, at + 2600);
    check(`  …with the ${action} action`, /guardAgentSpend\(/.test(body) && new RegExp(`actionType: '${action}'`).test(body));
  }

  console.log('\n── a route that takes a bearer must spend the grant it needed ──');
  /**
   * Reading a live approval and never clearing it turns ONE "yes" into a standing licence: measured
   * 1 Dec, `/api/video/generate` gated a Bearer caller but left the row `approved`, so a single tap
   * authorised an unbounded series of videos, each a new task, each charged. The image route already
   * did this correctly; this is the ratchet that keeps both honest.
   */
  const bearerGated: Array<[string, string]> = [
    ['app/api/video/generate/route.ts', 'create_asset'],
    ['app/api/agent/v3/media/image/route.ts', 'create_asset'],
  ];
  for (const [file, action] of bearerGated) {
    const src = fs.readFileSync(file, 'utf8');
    check(`${file.split('/').pop()} requires the ${action} approval`, /requireApprovalFor\(/.test(src) && new RegExp(`'${action}'`).test(src));
    check('  …and spends it, so one consent is one render', /consumeApproval\(/.test(src));
  }

  console.log('\n── and the agent is told the rule, not left to discover it ──');
  const prompt = fs.readFileSync('lib/agent/engine/prompt.ts', 'utf8');
  check(
    'the prompt says an imported module cannot carry a human consent',
    /import[\s\S]{0,200}(approval|consent)|(approval|consent)[\s\S]{0,200}import/i.test(prompt),
    'otherwise the agent only learns this by being refused',
  );

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('\nwhat failed:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  console.log('');
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('spend-gate verification failed:', e?.message || e);
  process.exit(1);
});
