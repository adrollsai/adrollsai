/**
 * The demo's centrepiece, rehearsed: "why did a thousand messages fail?"
 *
 * It has to be fast, and it has to be RIGHT — the whole point is telling "Meta throttled marketing cadence,
 * nobody needs contacting" apart from "your WhatsApp account is blocked, fix it at Meta". So this runs the
 * real question through the real chat route and then checks the events: did it find
 * `/api/agent/broadcasts`, how many steps did it take, and does the answer contain the causes rather than
 * only a failure total?
 *
 *   npx esbuild scripts/probe-broadcast-why.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-why.mjs && node .tmp-why.mjs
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
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 240)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 240)}`}`);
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

const ASK = 'Why did my last broadcast fail for a thousand people? Was it something we did?';
console.log(`\nasking: "${ASK}"\n`);

const startedAt = new Date().toISOString();
const t0 = Date.now();
const res = await fetch(`${BASE}/api/agent/v3/chat`, {
  method: 'POST',
  headers: { cookie, 'Content-Type': 'application/json' },
  body: JSON.stringify({ message: ASK }),
});
const stream = await res.text().catch((e) => `stream error: ${e?.message}`);
const secs = ((Date.now() - t0) / 1000).toFixed(0);
check('the turn ran', res.ok, res.status);

const { data: sessions } = await admin
  .from('harness_sessions')
  .select('id')
  .eq('user_id', ACCOUNT)
  .gte('created_at', startedAt)
  .order('created_at', { ascending: false })
  .limit(1);
const sessionId = String((sessions ?? [])[0]?.id ?? '');
check('it opened a session', !!sessionId);

const { data: events } = await admin
  .from('harness_events')
  .select('seq, type, data')
  .eq('session_id', sessionId)
  .order('seq', { ascending: true })
  .limit(4000);
const all = (events ?? []) as any[];
const blob = JSON.stringify(all);
const toolCalls = all.filter((e) => String(e.type).includes('tool.call')).length;
const answer = all
  .filter((e) => e.type === 'assistant.text')
  .map((e) => String(e.data?.text || ''))
  .pop() || '';

console.log(`  ${toolCalls} tool calls in ${secs}s\n`);

check('it used the broadcast route instead of paging recipients', /api\/agent\/broadcasts/.test(blob));
{
  /**
   * WHERE it looks matters more than how many calls it spends. Rehearsed twice on 1 Dec:
   *   - call 4 to the route, then five scratch scripts chasing an overlap question → 75 s, correct answer;
   *   - call 6 to the route, then the overlap computed properly → 133 s, and the answer named the actual
   *     cause: 1,319 of the last campaign's 1,419 people had received marketing from this business three
   *     times in four days. That is worth the extra minute, and it is the sentence an owner needs to hear.
   */
  const calls = all.filter((e) => e.type === 'tool.call');
  const at = calls.findIndex((e) => /api\/agent\/broadcasts/.test(JSON.stringify(e.data || {})));
  check('and reached it within the first eight calls', at >= 0 && at < 8, at < 0 ? 'never' : `call ${at + 1}`);
}
check('it took a handful of steps, not dozens', toolCalls <= 12, `${toolCalls} calls`);
check('the answer names the causes', /frequency cap|131049/.test(answer), answer.slice(0, 120));
check(
  'it says nobody needs contacting, in whatever words it chooses',
  /nobody needs (a call|contacting)|no one needs (a call|contacting)|nothing you did wrong|a few days/i.test(answer),
  answer.slice(0, 100),
);
check('it does not blame the owner for a Meta cap', !/you (should|need to) (check|contact|fix)/i.test(answer) || /account health|eligibility/i.test(answer));
check('it gives the real numbers, not a total', /\d{1,3}(,\d{3})+|\b\d{2,4} of \d/.test(answer));

console.log(`\n${answer.trim().slice(0, 1200)}\n`);
console.log(`${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
