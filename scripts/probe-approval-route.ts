/**
 * Does the owner's Approve button still work now that consent rows are service-role-only?
 *
 * The RLS change (20261201000100) made `agent_events` unwritable by a signed-in browser token, which is
 * exactly what the approval route used to do. So the honest check is the button's own path: seed a pending
 * approval with the service key, then decide it as the owner over HTTP, then read the row back.
 *
 *   npx esbuild scripts/probe-approval-route.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-approval-route.mjs && node .tmp-approval-route.mjs
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { createServerClient } from '@supabase/ssr';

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
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 200)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 200)}`}`);
  }
};

const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
const user = users.users.find((u) => u.id === ACCOUNT)!;
const jar = new Map<string, string>();
const supa = createServerClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('NEXT_PUBLIC_SUPABASE_ANON_KEY'), {
  cookies: {
    getAll: () => Array.from(jar.entries()).map(([name, value]) => ({ name, value })),
    setAll: (list: any[]) => {
      for (const { name, value } of list) {
        if (!value) jar.delete(name);
        else jar.set(name, value);
      }
    },
  },
});
const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email! });
const otp = await supa.auth.verifyOtp({ type: 'magiclink', token_hash: (link.data as any)?.properties?.hashed_token });
if (otp.error) throw new Error(otp.error.message);
const cookie = Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');

const actionId = `probe_approval_${Date.now()}`;
const { data: seeded, error: seedError } = await admin
  .from('agent_events')
  .insert({
    user_id: ACCOUNT,
    event_type: 'PENDING_ACTION_APPROVAL',
    status: 'pending',
    scheduled_for: new Date().toISOString(),
    payload: { actionType: 'custom', actionId, title: `probe ${actionId}` },
  })
  .select('id')
  .single();
check('a pending approval can be seeded by the server', !seedError, seedError?.message);

const res = await fetch(`${BASE}/api/agent/v2/action`, {
  method: 'POST',
  headers: { cookie, 'Content-Type': 'application/json' },
  body: JSON.stringify({ actionId, decision: 'approved' }),
});
const body: any = await res.json().catch(() => ({}));
check('the owner can approve over HTTP', res.ok && body?.success === true, { status: res.status, body: body?.error || body?.status });

const { data: after } = await admin.from('agent_events').select('status').eq('id', (seeded as any)?.id).maybeSingle();
check('and the row actually says approved', String((after as any)?.status) === 'approved', (after as any)?.status);

// The gate the agent's spend checks read is the same table, so a second approve must find nothing pending.
const again = await fetch(`${BASE}/api/agent/v2/action`, {
  method: 'POST',
  headers: { cookie, 'Content-Type': 'application/json' },
  body: JSON.stringify({ actionId, decision: 'approved' }),
});
check('approving twice is not silently accepted', again.status === 404 || !(await again.json().catch(() => ({})))?.success, again.status);

await admin.from('agent_events').delete().eq('id', (seeded as any)?.id);

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
