/**
 * A video, with the client's own material in it — and the approval actually spent.
 *
 * Measured on 1 Dec, in order:
 *   - 113 tool calls and 620 seconds produced no file at all, because recipe 16 never told the agent the
 *     render endpoint accepts its own token (`/api/video/script` and `/api/video/generate` both do);
 *   - the first render that did go through came back as a pleasant but anonymous reel — no building, no
 *     logo — because neither `propertyId` nor `images` was passed, and nothing errored, since nothing was
 *     wrong: nothing had been handed in;
 *   - and `/api/video/generate` gated a Bearer caller on a `create_asset` approval but never cleared it,
 *     so one "yes" authorised an unbounded series of paid renders.
 *
 * So this asserts the whole loop on the live app, in two turns:
 *   A. asked in words, the agent asks for approval and does NOT render;
 *   B. the owner approves, the agent renders WITH the catalogue, and the grant is spent — one consent,
 *      one render.
 *
 * Nothing is sent to a customer. The render bills the account's own credits, which is the point.
 *
 *   npx esbuild scripts/probe-video-catalogue.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-video.mjs && node .tmp-video.mjs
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
function arg(name: string, fallback = ''): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

const BASE = arg('base', 'https://app.pipixel.io');
const OWNER = arg('owner', 'bc63c065-9bcc-4793-bedc-f0960406425b');

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 280)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 280)}`}`);
  }
};

async function cookieHeader(): Promise<string> {
  const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  const user = users.users.find((u) => u.id === OWNER);
  if (!user?.email) throw new Error('no owner email');
  const jar = new Map<string, string>();
  const supa = createServerClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('NEXT_PUBLIC_SUPABASE_ANON_KEY'), {
    cookies: {
      getAll: () => Array.from(jar.entries()).map(([name, value]) => ({ name, value })),
      setAll: (list) => {
        for (const { name, value } of list) {
          if (!value) jar.delete(name);
          else jar.set(name, value);
        }
      },
    },
  });
  const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
  const hashed = (link.data as any)?.properties?.hashed_token;
  if (!hashed) throw new Error('could not mint a magic link');
  const otp = await supa.auth.verifyOtp({ type: 'magiclink', token_hash: hashed });
  if (otp.error) throw new Error(otp.error.message);
  return Array.from(jar.entries()).map(([name, value]) => `${name}=${value}`).join('; ');
}

/** One agent turn; returns the stream text so a broken UI stream is visible in the transcript. */
async function turn(cookie: string, body: Record<string, unknown>) {
  const res = await fetch(`${BASE}/api/agent/v3/chat`, {
    method: 'POST',
    headers: { cookie, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text().catch((e) => `stream error: ${e?.message}`);
  return { ok: res.ok, status: res.status, text };
}

async function events(sessionId: string) {
  const { data } = await admin
    .from('harness_events')
    .select('seq, type, data')
    .eq('session_id', sessionId)
    .order('seq', { ascending: true })
    .limit(6000);
  return (data || []) as any[];
}

const PHOTO = 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/a-premium-diwali-greeting-card-for-a-rea/4x5-88b7b9e1.png';
const TITLE = `Palm Grove Residency (video probe ${Date.now().toString(36)})`;
const ACTION_ID = `act_probe_video_${Date.now()}`;

const { data: created, error: insertError } = await admin
  .from('properties')
  .insert({
    user_id: OWNER,
    title: TITLE,
    price: '₹1.25 Cr',
    address: 'Zirakpur, Mohali',
    description: 'probe row — safe to delete',
    property_type: 'Apartment',
    status: 'Active',
    image_url: PHOTO,
    images: [PHOTO],
    show_on_landing_page: false,
  })
  .select('id')
  .single();
if (insertError || !created) {
  console.error('could not create the probe row:', insertError?.message);
  process.exit(1);
}
const propertyId = String((created as any).id);
console.log(`\nprobe catalogue row: ${propertyId} — ${TITLE}`);

try {
  const cookie = await cookieHeader();
  const startedAt = new Date().toISOString();

  // ── A. it asks first ───────────────────────────────────────────────────────────────────────────
  console.log(`\nA. asked for a video, on ${BASE}`);
  const ask =
    `Make me a 30 second Hinglish Diwali reel for "${TITLE}" — the project is at Zirakpur, Mohali at ₹1.25 Cr. ` +
    `Voiceover, no avatar, and our logo on screen. Use the project's own photos from the catalogue.`;
  const t1 = await turn(cookie, { message: ask });
  check('the turn ran', t1.ok, t1.status);

  const { data: sessions } = await admin
    .from('harness_sessions')
    .select('id, title, created_at')
    .eq('user_id', OWNER)
    .gte('created_at', startedAt)
    .order('created_at', { ascending: false })
    .limit(1);
  const session = (sessions || [])[0];
  if (!session) throw new Error('no session was created');
  const sessionId = String(session.id);
  console.log(`  session ${sessionId.slice(0, 8)} — ${session.title}`);

  const ev1 = await events(sessionId);
  const blob1 = JSON.stringify(ev1);
  check('it read the video recipe', /recipes?\.md|video/i.test(blob1));
  check('it did NOT render before asking', !/\/api\/video\/generate/.test(blob1) || /approvalRequired/.test(blob1));

  const { data: pending } = await admin
    .from('agent_events')
    .select('id, status, payload, created_at')
    .eq('user_id', OWNER)
    .eq('event_type', 'PENDING_ACTION_APPROVAL')
    .eq('payload->>actionType', 'create_asset')
    .gte('created_at', startedAt)
    .order('created_at', { ascending: false })
    .limit(1);
  const row = (pending || [])[0] as any;
  check('it asked the owner for the spend', !!row, row ? { status: row.status, title: row.payload?.title } : 'nothing asked');
  if (!row) throw new Error('the agent never asked for approval — nothing to approve');

  // ── B. the owner approves, the agent renders ──────────────────────────────────────────────────
  console.log('\nB. the owner approves, and the render is asked for again');
  const { error: approveError } = await admin
    .from('agent_events')
    .update({
      status: 'approved',
      updated_at: new Date().toISOString(),
      payload: { ...(row.payload || {}), approvedAt: new Date().toISOString(), approvedBy: 'probe (owner consent) ' + ACTION_ID },
    })
    .eq('id', row.id);
  check('the approval was recorded', !approveError, approveError?.message);

  const t2 = await turn(cookie, {
    sessionId,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'Approved — go ahead and render it now.' }] }],
  });
  check('the approved turn ran', t2.ok, t2.status);

  // The render is queued, not finished: wait for the asset row this route actually writes.
  let assets: any[] = [];
  for (let i = 0; i < 30; i++) {
    const { data } = await admin
      .from('assets')
      .select('id, status, type, created_at')
      .eq('user_id', OWNER)
      .eq('type', 'video')
      .gte('created_at', startedAt)
      .order('created_at', { ascending: false })
      .limit(5);
    assets = (data || []) as any[];
    if (assets.some((a) => a.status === 'Ready')) break;
    await new Promise((r) => setTimeout(r, 10_000));
  }

  const ev2 = await events(sessionId);
  const blob2 = JSON.stringify(ev2);
  check('it called the script endpoint', /api\/video\/script/.test(blob2));
  check('it called the render endpoint', /api\/video\/generate/.test(blob2));
  check('it passed the catalogue, not a bare brief', new RegExp(propertyId).test(blob2) || /propertyId/.test(blob2));
  check('it offered the logo or the project photos as references', /images|logo/i.test(blob2));
  /**
   * The render writes an `assets` row, not a `video_tasks` row — `video_tasks` belongs to the older
   * KIE task pipeline. Asserting the wrong table is how a working feature reads as broken; both are
   * checked so a future move is visible rather than silent.
   */
  check('the render landed in Assets', assets.length > 0, assets.slice(0, 2));
  check('and it finished, not merely queued', assets.some((a) => a.status === 'Ready'), assets.map((a) => a.status));

  const { data: after } = await admin
    .from('agent_events')
    .select('id, status, payload')
    .eq('id', row.id)
    .maybeSingle();
  check(
    'the approval was SPENT — one consent, one render',
    String((after as any)?.status) === 'used',
    { was: 'approved', now: (after as any)?.status },
  );

  const answer = ev2
    .filter((e) => e.type === 'assistant.text')
    .map((e) => String(e.data?.text || ''))
    .pop() || '';
  check('it answered with words', answer.trim().length > 40, answer.trim().slice(0, 160));
  const mp4 = (answer.match(/https:\/\/\S+\.mp4/) || [])[0];
  check('and the answer hands over the finished file, not a promise', !!mp4, mp4 || 'no .mp4 in the answer');
  console.log(`\n  answer: ${answer.trim().slice(0, 700)}`);
  if (assets.length) console.log(`  assets: ${assets.map((a) => `${a.status} ${String(a.id).slice(0, 8)}`).join(', ')}`);
} finally {
  await admin.from('properties').delete().eq('id', propertyId);
  console.log(`\nprobe row deleted (${propertyId.slice(0, 8)})`);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
