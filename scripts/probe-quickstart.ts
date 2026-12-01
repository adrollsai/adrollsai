/**
 * Rehearse the six quick-start cards on the demo account, one at a time.
 *
 * The cards on the agent's empty state are the first thing anybody taps, on a call, in front of people. So
 * each one is run for real here and measured: how many tool calls, how long, and what the first line of the
 * answer says. The prompts are read OUT of `AgentWelcome.tsx` rather than copied, so this cannot rehearse a
 * card that no longer exists.
 *
 *   npx esbuild scripts/probe-quickstart.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-quickstart.mjs && node --env-file=.env.local .tmp-quickstart.mjs
 *
 *   --only="Hot leads"     run one card
 *   --account=<uuid>       whose account to run on (default: the demo account)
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
const ACCOUNT = arg('account', 'c8881a74-5a40-473f-b7e5-c0b286e587e2');
const ONLY = arg('only');
const BUDGET_CALLS = Number(arg('max-calls', '90')) || 90;
const BUDGET_SECONDS = Number(arg('max-seconds', '360')) || 360;

/** The cards, as the component defines them. */
const src = fs.readFileSync('components/agent/AgentWelcome.tsx', 'utf8');
const cards: Array<{ title: string; prompt: string }> = [];
for (const block of src.split(/\n  \{\n/).slice(1)) {
  const title = block.match(/title: '([^']+)'/)?.[1];
  const prompt = block.match(/prompt:\s*\n?\s*'([\s\S]*?)',\n\s*icon:/)?.[1] ?? block.match(/prompt:\s*'([^']+)'/)?.[1];
  if (!title || !prompt) continue;
  cards.push({ title, prompt: prompt.replace(/'\s*\+\s*'/g, '').replace(/\\'/g, "'").trim() });
}
if (!cards.length) throw new Error('could not read any cards out of AgentWelcome.tsx');
const selected = ONLY ? cards.filter((c) => c.title.toLowerCase().includes(ONLY.toLowerCase())) : cards;

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});
const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
const user = users.users.find((u) => u.id === ACCOUNT);
if (!user?.email) throw new Error('no such account');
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
const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
const otp = await supa.auth.verifyOtp({ type: 'magiclink', token_hash: (link.data as any)?.properties?.hashed_token });
if (otp.error) throw new Error(otp.error.message);
const cookie = Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');

console.log(`\naccount: ${user.email} (${ACCOUNT})\nrunning ${selected.length} card(s)\n`);

const results: Array<{ card: string; ok: boolean; calls: number; seconds: number; first: string }> = [];

for (const card of selected) {
  console.log(`── ${card.title}`);
  console.log(`   "${card.prompt.slice(0, 110)}${card.prompt.length > 110 ? '…' : ''}"`);
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let calls = 0;
  let answer = '';
  let ok = false;
  try {
    const res = await fetch(`${BASE}/api/agent/v3/chat`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: card.prompt }),
      signal: AbortSignal.timeout(BUDGET_SECONDS * 1000 + 30_000),
    });
    const stream = await res.text();
    ok = res.ok && stream.length > 200;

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
      .limit(4000);
    const all = (events ?? []) as any[];
    calls = all.filter((e) => e.type === 'tool.call').length;
    answer = String(
      all
        .filter((e) => e.type === 'assistant.text')
        .map((e) => e.data?.text)
        .pop() ?? '',
    );
  } catch (err: any) {
    console.log(`   ERROR: ${err?.message}`);
  }
  const seconds = Math.round((Date.now() - t0) / 1000);
  const first = answer.trim().split('\n').filter(Boolean)[0]?.slice(0, 150) ?? '(no answer)';
  console.log(`   ${ok ? 'answered' : 'NO ANSWER'} in ${seconds}s, ${calls} tool calls`);
  console.log(`   → ${first}\n`);
  results.push({ card: card.title, ok: ok && !!answer.trim(), calls, seconds, first });
}

console.log('══════════════════════════════════════════════════════════════════');
console.log(' card                     result   calls   seconds   first line');
for (const r of results) {
  console.log(
    ` ${r.card.padEnd(24)} ${(r.ok ? 'ok' : 'FAIL').padEnd(7)} ${String(r.calls).padStart(5)}   ${String(r.seconds).padStart(6)}   ${r.first.slice(0, 60)}`,
  );
}
const slow = results.filter((r) => r.seconds > 240);
const broke = results.filter((r) => !r.ok);
console.log('══════════════════════════════════════════════════════════════════');
if (broke.length) console.log(`${broke.length} card(s) produced no answer`);
if (slow.length) console.log(`${slow.length} card(s) took over 4 minutes: ${slow.map((r) => `${r.card} ${r.seconds}s`).join(', ')}`);
if (!broke.length && !slow.length) console.log('every card answered inside four minutes');
console.log('');
process.exit(broke.length ? 1 : 0);
