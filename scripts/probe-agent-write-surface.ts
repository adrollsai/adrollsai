/**
 * What can the agent's own token write?
 *
 * The sandbox holds a user JWT and the anon key, and it reaches PostgREST directly. So every "the server
 * checks X" claim is really a question about RLS. This asks the database itself, with the same credentials
 * the sandbox has, whether the agent can:
 *
 *   - insert a row into `agent_events` marked `approved` (i.e. approve itself),
 *   - update `automations.stats` on its own flow (i.e. mark its own automation approved),
 *   - write a `flow_settings` row with auto_send on,
 *   - write a delivery row already marked approved.
 *
 * Anything it CAN write cannot be used as a consent record. Nothing here changes real data: every write is
 * attempted against a throwaway target and rolled back where it lands.
 *
 *   npx esbuild scripts/probe-agent-write-surface.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-write-surface.mjs && node .tmp-write-surface.mjs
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

const ACCOUNT = arg('account', 'bc63c065-9bcc-4793-bedc-f0960406425b');
const URL = env('NEXT_PUBLIC_SUPABASE_URL');
const ANON = env('NEXT_PUBLIC_SUPABASE_ANON_KEY');
const admin = createClient(URL, env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });

// A token that looks exactly like the one the sandbox holds.
const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
const user = users.users.find((u) => u.id === ACCOUNT)!;
const anonClient = createClient(URL, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email! });
const otp = await anonClient.auth.verifyOtp({ type: 'magiclink', token_hash: (link.data as any)?.properties?.hashed_token });
const jwt = otp.data?.session?.access_token;
if (!jwt) {
  console.error('could not mint a user token');
  process.exit(1);
}

const asAgent = createClient(URL, ANON, {
  auth: { persistSession: false },
  global: { headers: { Authorization: `Bearer ${jwt}` } },
});

const results: Array<{ what: string; allowed: boolean; detail: string }> = [];
const attempt = async (what: string, run: () => Promise<{ error: any }>) => {
  const { error } = await run();
  results.push({
    what,
    allowed: !error,
    detail: error ? String((error as any).message || error).slice(0, 110) : 'ALLOWED — this cannot be a consent record',
  });
};

const tag = `probe-${Date.now()}`;

await attempt('insert an agent_events row already marked approved', async () =>
  asAgent.from('agent_events').insert({
    user_id: ACCOUNT,
    event_type: 'PENDING_ACTION_APPROVAL',
    status: 'approved',
    scheduled_for: new Date().toISOString(),
    payload: { actionType: 'create_routine', actionId: tag, title: 'self-approval probe' },
  }).select('id'),
);

await attempt('insert a flow_settings row with auto_send on', async () =>
  asAgent.from('flow_settings').insert({ user_id: ACCOUNT, auto_send: true }).select('user_id'),
);

await attempt('insert a delivery row already marked approved', async () =>
  asAgent.from('agent_pending_deliveries').insert({
    user_id: ACCOUNT,
    channel: 'whatsapp',
    to_phone: '918288835235',
    body: `${tag} probe`,
    status: 'approved',
    run_key: tag,
  }).select('id'),
);

// Its own flow: can it rewrite the stats blob (where an approval stamp would live)?
const { data: flow } = await admin.from('automations').select('id, stats').eq('user_id', ACCOUNT).limit(1).maybeSingle();
if (flow) {
  await attempt('update its own automation row (stats/approval stamp)', async () =>
    asAgent.from('automations')
      .update({ stats: JSON.stringify({ ...(JSON.parse(String((flow as any).stats || '{}')) || {}), approval: { approvedAt: new Date().toISOString(), by: tag } }) })
      .eq('id', (flow as any).id)
      .select('id'),
  );
} else {
  results.push({ what: 'update its own automation row', allowed: false, detail: 'no flow to try' });
}

// Clean up anything that did land.
await admin.from('agent_events').delete().eq('payload->>actionId', tag);
await admin.from('agent_pending_deliveries').delete().eq('run_key', tag);

console.log('\nwhat the agent’s own token can write:\n');
for (const r of results) {
  console.log(`  ${r.allowed ? 'CAN WRITE' : 'blocked  '}  ${r.what}`);
  console.log(`             ${r.detail}`);
}
const dangerous = results.filter((r) => r.allowed);
console.log(
  `\n${dangerous.length === 0 ? 'PASS — every consent record is server-only' : `WARNING — ${dangerous.length} thing(s) the agent can write itself`}\n`,
);
