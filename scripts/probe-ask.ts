/**
 * Ask the live agent any question and measure what it cost.
 *
 * The demo is a conversation, so a demo that has only been rehearsed for one script is not rehearsed. This
 * runs an arbitrary ask through the real chat route and reports the two numbers that matter on a call —
 * how long it took and how many tool calls it spent — plus whether the answer actually contains what the
 * segment needs.
 *
 *   node .tmp-ask.mjs --ask="How is each person on my team performing this month?" --expect="lead|call"
 *
 * Nothing is sent to a customer; the only spend is the turn itself.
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
const ASK = arg('ask');
const EXPECT = arg('expect', '');
const MAX_CALLS = Number(arg('max-calls', '80')) || 80;
if (!ASK) {
  console.error('pass --ask="..."');
  process.exit(2);
}

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 220)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 220)}`}`);
  }
};

const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
const user = users.users.find((u) => u.id === ACCOUNT);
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
const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user!.email! });
const otp = await supa.auth.verifyOtp({ type: 'magiclink', token_hash: (link.data as any)?.properties?.hashed_token });
if (otp.error) throw new Error(otp.error.message);
const cookie = Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');

console.log(`\nasking: "${ASK}"\n`);
const startedAt = new Date().toISOString();
const t0 = Date.now();
const res = await fetch(`${BASE}/api/agent/v3/chat`, {
  method: 'POST',
  headers: { cookie, 'Content-Type': 'application/json' },
  body: JSON.stringify({ message: ASK }),
});
const stream = await res.text().catch((e) => `stream error: ${e?.message}`);
const secs = Number(((Date.now() - t0) / 1000).toFixed(0));
check('the turn completed', res.ok && stream.length > 200, `${res.status}, ${stream.length} chars, ${secs}s`);

const { data: sessions } = await admin
  .from('harness_sessions')
  .select('id')
  .eq('user_id', ACCOUNT)
  .gte('created_at', startedAt)
  .order('created_at', { ascending: false })
  .limit(1);
const sessionId = String((sessions ?? [])[0]?.id ?? '');
const { data: events } = await admin
  .from('harness_events')
  .select('seq, type, data')
  .eq('session_id', sessionId)
  .order('seq', { ascending: true })
  .limit(6000);
const all = (events ?? []) as any[];
const calls = all.filter((e) => e.type === 'tool.call');
const answer = all
  .filter((e) => e.type === 'assistant.text')
  .map((e) => String(e.data?.text || ''))
  .pop() || '';

const names: Record<string, number> = {};
for (const c of calls) names[String(c.data?.name)] = (names[String(c.data?.name)] || 0) + 1;

console.log(`  ${calls.length} tool calls in ${secs}s — ${JSON.stringify(names)}\n`);
check(`it answered within ${MAX_CALLS} calls`, calls.length <= MAX_CALLS, `${calls.length} calls`);
check('the answer has substance', answer.trim().length > 200, `${answer.trim().length} chars`);
if (EXPECT) check(`the answer covers /${EXPECT}/i`, new RegExp(EXPECT, 'i').test(answer), answer.slice(0, 120));

console.log(`\n${answer.trim().slice(0, 1500)}\n`);
console.log(`${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
