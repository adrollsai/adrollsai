/**
 * TEN MINUTES BEFORE THE CALL.
 *
 * A live demo of an autonomous agent has more moving parts than a page demo: a deployment that must be the
 * commit you think it is, a sandbox that must provision itself on demand, vendor keys that only exist on the
 * server, credits that must not run out mid-sentence, a streaming route that must not hang, and a WhatsApp
 * account that may be paused for reasons nothing on this side controls.
 *
 * Every one of those has broken at least once in this project, and every one of them fails in a way that
 * looks like the agent being stupid on stage. So this asks each of them, in the order the demo touches
 * them, and ends with a verdict plus the exact thing to say if a step is not ready.
 *
 *   npm run demo:preflight               read-only checks
 *   npm run demo:preflight -- --warm     ...plus one real agent turn, timed (provisions the sandbox)
 *
 * Nothing is sent to a customer, nothing is published, and the only spend is the warm-up turn.
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
// @ts-ignore - the app's own health module, bundled by esbuild
import { whatsAppHealth } from '../lib/whatsapp/health';

function env(name: string): string {
  const raw = fs.readFileSync('.env.local', 'utf8');
  const m = raw.match(new RegExp('^' + name + '=(.*)$', 'm'));
  return (m?.[1] ?? '').trim().replace(/^["']|["']$/g, '');
}
const arg = (name: string, fallback = '') => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const BASE = arg('base', 'https://app.pipixel.io');
const ACCOUNT = arg('account', 'bc63c065-9bcc-4793-bedc-f0960406425b');
const WARM = process.argv.includes('--warm');

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

let blockers = 0;
let warnings = 0;
const ok = (name: string, detail = '') => console.log(`  PASS  ${name}${detail ? `  — ${detail}` : ''}`);
const warn = (name: string, detail = '') => {
  warnings++;
  console.log(`  WARN  ${name}${detail ? `  — ${detail}` : ''}`);
};
const bad = (name: string, detail = '') => {
  blockers++;
  console.log(`  FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
};
const head = (t: string) => console.log(`\n${'─'.repeat(72)}\n${t}\n`);

async function get(url: string, headers: Record<string, string> = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
    return { status: res.status, ms: Date.now() - started, body: await res.text().catch(() => '') };
  } catch (e: any) {
    return { status: 0, ms: Date.now() - started, body: String(e?.message || e) };
  }
}

/** A bearer token for the demo account, minted the way the acceptance scripts do it. */
async function bearerToken(): Promise<string> {
  const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  const user = users.users.find((u) => u.id === ACCOUNT);
  if (!user?.email) throw new Error('no email for the demo account');
  const anon = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('NEXT_PUBLIC_SUPABASE_ANON_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
  const hashed = (link.data as any)?.properties?.hashed_token;
  const otp = await anon.auth.verifyOtp({ type: 'magiclink', token_hash: hashed });
  if (otp.error || !otp.data?.session?.access_token) throw new Error(otp.error?.message || 'no session');
  return otp.data.session.access_token;
}

async function cookieHeader(): Promise<string> {
  const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  const user = users.users.find((u) => u.id === ACCOUNT);
  const jar = new Map<string, string>();
  const { createServerClient } = await import('@supabase/ssr');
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
  const hashed = (link.data as any)?.properties?.hashed_token;
  const otp = await supa.auth.verifyOtp({ type: 'magiclink', token_hash: hashed });
  if (otp.error) throw new Error(otp.error.message);
  return Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');
}

// ───────────────────────────────────────────────────────────── 1. the deployment
head('1. The thing people will look at is the code you think it is');

const token = env('VERCEL_TOKEN');
const projectId = env('VERCEL_PROJECT_ID') || 'prj_MBAdR1z3k4ePe9KgITej9F1SmTrH';
const teamId = env('VERCEL_TEAM_ID') || 'team_MvJM71nplI4w6jbMm7jJIPB1';
if (token) {
  const r = await fetch(`https://api.vercel.com/v6/deployments?projectId=${projectId}&teamId=${teamId}&limit=1&target=production`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  })
    .then(async (res) => ({ status: res.status, json: await res.json().catch(() => ({}) as any) }))
    .catch((e) => ({ status: 0, json: {} as any }));
  const d: any = (r.json?.deployments ?? [])[0];
  if (!d) bad('a production deployment exists', `HTTP ${r.status}`);
  else {
    const state = String(d.readyState || d.state || '');
    if (state === 'READY') ok('production is READY', `${d.url} · ${d.meta?.githubCommitSha?.slice(0, 8) ?? 'no sha'}`);
    else bad('production is READY', `state=${state} — do not start the call on a building deployment`);
    const ageMin = Math.round((Date.now() - Number(d.createdAt || 0)) / 60_000);
    if (ageMin < 30) warn('the deployment is very new', `${ageMin} min old — cold functions; the warm-up turn fixes this`);
  }
} else {
  warn('no VERCEL_TOKEN locally', 'skipped the deployment check');
}

const liveHome = await get(`${BASE}/`);
if (liveHome.status === 200 || liveHome.status === 307) ok(`${BASE} answers`, `HTTP ${liveHome.status} in ${liveHome.ms}ms`);
else bad(`${BASE} answers`, `HTTP ${liveHome.status} ${liveHome.body.slice(0, 80)}`);

// ───────────────────────────────────────────────────────────── 2. the agent's doors
head('2. Every door the agent will knock on');

let bearer = '';
try {
  bearer = await bearerToken();
  ok('a session token can be minted for the demo account');
} catch (e: any) {
  bad('a session token can be minted', e?.message);
}

const doors: Array<[string, string, (status: number, body: string) => boolean]> = [
  ['/api/agent/image', 'the image model', (s, b) => s === 200 && /imageUrl|usage|brief/i.test(b)],
  ['/api/agent/broadcasts', 'the campaign explanation', (s, b) => s === 200 && /broadcasts|howToRead/i.test(b)],
  ['/api/agent/media', 'reading a video', (s, b) => s < 500],
  // This route validates its input before doing anything, so a 400 naming sessionId is the proof that
  // it is deployed and reachable — the same shape an agent's POST would get if it forgot the field.
  ['/api/agent/runs/resume', 'resuming a long job', (s, b) => s === 400 && /sessionId/.test(b)],
];
for (const [path, what, looksRight] of doors) {
  if (!bearer) break;
  const r = await get(`${BASE}${path}`, { Authorization: `Bearer ${bearer}` });
  if (looksRight(r.status, r.body)) ok(`${path} — ${what}`, `${r.status} in ${r.ms}ms`);
  else if (r.status === 401) bad(`${path} — ${what}`, 'rejected the token: the route or the auth path changed');
  else bad(`${path} — ${what}`, `HTTP ${r.status} ${r.body.slice(0, 90)}`);
}

const chatProbe = await fetch(`${BASE}/api/agent/v3/chat`, {
  method: 'POST',
  headers: bearer ? { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
  body: JSON.stringify({ message: 'ping' }),
  signal: AbortSignal.timeout(20_000),
}).catch((e) => ({ status: 0, text: async () => String(e?.message) }) as any);
// 401 here is CORRECT: the chat route is cookie-only, and a bearer must not be accepted.
if (chatProbe.status === 401) ok('/api/agent/v3/chat is cookie-only, as designed');
else if (chatProbe.status === 200) warn('/api/agent/v3/chat accepted a bearer token', 'it is meant to require a browser session');
else warn('/api/agent/v3/chat', `unexpected HTTP ${chatProbe.status}`);

// ───────────────────────────────────────────────────────────── 3. the sandbox supply
head('3. The sandbox — where the agent actually does the work');

const tarball = env('AGENT3_REPO_TARBALL_URL');
if (!tarball) bad('AGENT3_REPO_TARBALL_URL is set', 'a fresh sandbox has no repo to read');
else {
  const r = await get(tarball);
  if (r.status === 200) ok('the repo tarball is reachable', `${(Number(r.body.length) / 1e6).toFixed(1)} MB`);
  else bad('the repo tarball is reachable', `HTTP ${r.status} — every new sandbox will fail to provision`);
}
const imageVersion = env('AGENT3_IMAGE_VERSION');
/**
 * `.env.local` is not production — it held `f38eb156-2026-11-29` while production was several commits on.
 * So this is informational, and the two checks that actually bind are the tarball above (new sandboxes
 * fetch it) and the warm turn below (proves an existing sandbox plus model plus stream).
 */
if (imageVersion) warn('AGENT3_IMAGE_VERSION in .env.local', `${imageVersion} — production's value is what counts; the warm turn is the real check`);
if (env('E2B_API_KEY')) ok('the sandbox provider key is present');
else bad('E2B_API_KEY is present', 'no sandbox can be created');

// ───────────────────────────────────────────────────────────── 4. money and reach
head('4. Credits, and WhatsApp — the two things that stop mid-demo');

const { data: credits } = await admin.rpc('available_credits', { p_user_id: ACCOUNT });
const balance = Number(credits ?? 0);
if (balance > 500) ok('the demo account has credits', `${Math.round(balance)} — an image is ~10, a 30s reel ~100`);
else if (balance > 100) warn('the balance covers one reel', `${Math.round(balance)}`);
else bad('the balance can pay for the demo', `${Math.round(balance)} credits`);

try {
  const health: any = await whatsAppHealth(admin, ACCOUNT);
  if (health.ok) {
    ok('WhatsApp is healthy', `${health.phone?.displayPhoneNumber ?? 'connected'} · ${health.phone?.qualityRating ?? '?'} · ${health.approvedTemplates} approved template(s)`);
    if (health.messagingLimitTier) ok('messaging tier', `${health.messagingLimitTier} (${health.dailyUniqueLimit ?? '?'} people/day)`);
  } else {
    // Not a demo blocker: a broadcast is never sent live on a call. It IS a blocker for claiming it works.
    warn('WhatsApp is not ready', health.blockers?.[0] || 'unknown');
  }
  for (const w of health.warnings ?? []) warn('WhatsApp warning', w);
} catch (e: any) {
  warn('could not read WhatsApp health', e?.message);
}

// ───────────────────────────────────────────────────────────── 5. the queue
head('5. What is already waiting — the thing that gets clicked by mistake on camera');

const { data: pending } = await admin
  .from('agent_events')
  .select('id, payload, created_at, status')
  .eq('user_id', ACCOUNT)
  .eq('event_type', 'PENDING_ACTION_APPROVAL')
  .eq('status', 'pending')
  .order('created_at', { ascending: false })
  .limit(20);
const pend = pending ?? [];
if (pend.length === 0) ok('no approvals are waiting');
else {
  const stale = pend.filter((p: any) => Date.now() - new Date(p.created_at).getTime() > 24 * 3600_000);
  const line = `${pend.length} waiting (${stale.length} older than a day)`;
  if (stale.length) warn('the approval queue has old items', `${line} — approving one of these on a call approves the wrong thing`);
  else ok('the approval queue is small and current', line);
  for (const p of pend.slice(0, 6)) {
    const title = String((p as any).payload?.title || (p as any).payload?.summary || '(no title)').slice(0, 74);
    console.log(`        · ${String((p as any).payload?.actionType || '?').padEnd(18)} ${title}`);
  }
}

const { data: assets } = await admin
  .from('assets')
  .select('id, status, type, created_at')
  .eq('user_id', ACCOUNT)
  .in('status', ['pending_approval', 'editing', 'Draft'])
  .order('created_at', { ascending: false })
  .limit(20);
const drafts = assets ?? [];
if (drafts.length > 3) warn('drafts are queued for review', `${drafts.length} — a bare "Approve" now asks instead of guessing when the newest is over 48h old, but do not open the approvals screen on a call`);
else ok('the creative review queue is tidy', `${drafts.length} draft(s)`);

// ───────────────────────────────────────────────────────────── 6. what to have in hand
head('6. Assets you can show if a live step stalls');

const { data: videos } = await admin
  .from('assets')
  .select('id, status, type, url, created_at')
  .eq('user_id', ACCOUNT)
  .eq('type', 'video')
  .eq('status', 'Ready')
  .order('created_at', { ascending: false })
  .limit(1);
const reel: any = (videos ?? [])[0];
if (reel?.url) {
  const r = await get(reel.url);
  if (r.status === 200) ok('a finished reel is downloadable', `${reel.url.split('/').pop()}`); else warn('the reel URL', `HTTP ${r.status}`);
} else warn('no finished reel to fall back on', 'render one before the call if video is on the agenda');

const { data: images } = await admin
  .from('assets')
  .select('id, status, type, url, created_at')
  .eq('user_id', ACCOUNT)
  .eq('type', 'image')
  .eq('status', 'Ready')
  .order('created_at', { ascending: false })
  .limit(1);
const still: any = (images ?? [])[0];
if (still?.url) {
  const r = await get(still.url);
  if (r.status === 200) ok('a finished poster is downloadable', `${still.url.split('/').pop()}`); else warn('the poster URL', `HTTP ${r.status}`);
} else warn('no poster asset row', 'the poster is delivered as an image URL; keep the one you generated');

// ───────────────────────────────────────────────────────────── 7. the turns themselves
head('7. Recent turns — is the engine actually finishing?');

const since = new Date(Date.now() - 24 * 3600_000).toISOString();
const { data: runs } = await admin
  .from('harness_runs')
  .select('id, status, created_at, updated_at, error')
  .gte('created_at', since)
  .order('created_at', { ascending: false })
  .limit(50);
const list = (runs ?? []) as any[];
if (list.length === 0) warn('no turns in the last 24h', 'the first turn of the call will be the cold one — use --warm');
else {
  const done = list.filter((r) => r.status === 'completed').length;
  const broke = list.filter((r) => ['failed', 'dead', 'cancelled'].includes(String(r.status)));
  if (broke.length === 0) ok(`all ${list.length} recent turns finished`, `${done} completed`);
  else {
    const reasons = [...new Set(broke.map((r) => String(r.error || r.status).slice(0, 60)))];
    if (broke.length > list.length / 3) bad('a third of recent turns did not finish', reasons.join(' | '));
    else warn(`${broke.length} of ${list.length} recent turns did not finish`, reasons.join(' | '));
  }
}

// ───────────────────────────────────────────────────────────── 8. the warm-up
if (WARM) {
  head('8. ONE REAL TURN — the only check that proves the whole chain');
  if (!bearer && !ACCOUNT) bad('cannot warm', 'no account');
  const cookie = await cookieHeader();
  const started = Date.now();
  const res = await fetch(`${BASE}/api/agent/v3/chat`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'In one line: what business is this and how many leads do I have? Do not use any tools you do not need.' }),
  }).catch((e) => ({ ok: false, status: 0, text: async () => String(e?.message) }) as any);
  const stream = await (res as any).text();
  const secs = ((Date.now() - started) / 1000).toFixed(0);
  if ((res as any).ok && stream.length > 200) {
    ok('a real turn answered end to end', `${secs}s, ${stream.length} chars of stream`);
    if (Number(secs) > 240) warn('that turn was slow', `${secs}s — allow for it on the call, or pick a smaller ask`);
  } else {
    bad('a real turn answered end to end', `HTTP ${(res as any).status} in ${secs}s`);
  }
} else {
  head('8. Skipped the warm-up turn');
  console.log('  Add -- --warm to run one real turn. Do this 10 minutes before the call: it provisions the');
  console.log('  sandbox, warms the functions, and is the only check that exercises model + sandbox + stream.');
}

// ───────────────────────────────────────────────────────────── verdict
console.log(`\n${'═'.repeat(72)}`);
if (blockers === 0 && warnings === 0) console.log('DEMO READY — every check passed.');
else if (blockers === 0) console.log(`DEMO READY with ${warnings} thing(s) to know. Nothing here fails a step; read the WARN lines.`);
else console.log(`NOT READY — ${blockers} blocker(s), ${warnings} warning(s). Fix the FAIL lines before the call.`);
console.log('═'.repeat(72) + '\n');
process.exit(blockers === 0 ? 0 : 1);
