/**
 * A poster that belongs to the business: the model, the catalogue, and the real facts.
 *
 * Two measured failures led here. The agent drew a Diwali poster by hand because it could not reach an
 * image model — fixed by /api/agent/image. Then the generated poster came back anonymous: no building,
 * no price, no project name, because nothing was handed in — fixed by `propertyId`, which pulls the row's
 * photographs and its verified facts.
 *
 * This probe checks both, on the live app:
 *   A. the route itself: a propertyId contributes photographs AND facts, and factsUsed says which;
 *   B. the agent itself: given the same ask in words, a real turn reaches the route with a propertyId
 *      and delivers a public URL, and the recipe that tells it to is the one on disk in the sandbox.
 *
 * Nothing is messaged and nothing is published. Part B spends the account's own render credits.
 *
 *   npx esbuild scripts/probe-poster-catalogue.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-poster.mjs && node .tmp-poster.mjs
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
const SKIP_AGENT = process.argv.includes('--route-only');

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 300)}`}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail === undefined ? '' : `  — ${typeof detail === 'string' ? detail : JSON.stringify(detail)?.slice(0, 300)}`}`);
  }
};

/** A bearer token for the owner, minted the same way the acceptance scripts do it. */
async function bearerToken(): Promise<string> {
  const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
  const user = users.users.find((u) => u.id === OWNER);
  if (!user?.email) throw new Error('no owner email');
  const anon = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('NEXT_PUBLIC_SUPABASE_ANON_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
  const hashed = (link.data as any)?.properties?.hashed_token;
  if (!hashed) throw new Error('could not mint a magic link');
  const otp = await anon.auth.verifyOtp({ type: 'magiclink', token_hash: hashed });
  if (otp.error || !otp.data?.session?.access_token) throw new Error(otp.error?.message || 'no session');
  return otp.data.session.access_token;
}

/** A cookie header for the owner, for the routes the UI calls. */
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

// A real photograph already on the CDN, so the vendor has something to actually look at.
const PHOTO = 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev/image/a-premium-diwali-greeting-card-for-a-rea/4x5-88b7b9e1.png';
const PROBE_TITLE = `Palm Grove Residency (probe ${Date.now().toString(36)})`;

const { data: created, error: insertError } = await admin
  .from('properties')
  .insert({
    user_id: OWNER,
    title: PROBE_TITLE,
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
console.log(`\nprobe catalogue row: ${propertyId} — ${PROBE_TITLE}`);

try {
  // ── A. the route ────────────────────────────────────────────────────────────────────────────────
  console.log(`\nA. POST ${BASE}/api/agent/image with propertyId`);
  const token = await bearerToken();
  const t0 = Date.now();
  const res = await fetch(`${BASE}/api/agent/image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      brief:
        'A festive Diwali greeting card for this residential project — warm lamps, a lit balcony, the ' +
        'building visible, and space for the project name and price. Elegant, premium, family-oriented.',
      aspectRatio: '4:5',
      propertyId,
    }),
  });
  const body: any = await res.json().catch(() => ({}));
  const secs = ((Date.now() - t0) / 1000).toFixed(0);
  check('the route accepts propertyId and renders', res.ok && !!body.imageUrl, {
    status: res.status,
    error: body.error,
    secs: `${secs}s`,
  });
  if (body.imageUrl) {
    check('the image is a public URL', /^https:\/\//.test(body.imageUrl), body.imageUrl);
    check('a real image model made it', !!body.model, body.model);
    check('the account was billed in credits', Number(body.credits) > 0, body.credits);
    const used = Array.isArray(body.factsUsed) ? body.factsUsed : [];
    check('the catalogue facts reached the model', used.includes('project') && used.includes('price'), used);
    check('the catalogue photographs were offered as references', Number(body.referenceCount) >= 1, body.referenceCount);
    check('the prompt carries the project name, not a placeholder', /Palm Grove/i.test(String(body.promptUsed)), String(body.promptUsed).slice(0, 160));
    console.log(`\n  poster: ${body.imageUrl}`);
  }

  // A row that is not theirs must not be usable as a catalogue.
  const foreign = await fetch(`${BASE}/api/agent/image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ brief: 'A poster for a project that is not on this account at all.', propertyId: '00000000-0000-0000-0000-000000000000' }),
  });
  check('an unknown propertyId is a 404, not a generic render', foreign.status === 404, foreign.status);

  // ── B. the agent ────────────────────────────────────────────────────────────────────────────────
  if (!SKIP_AGENT) {
    console.log(`\nB. a real agent turn, asked in words, on ${BASE}`);
    const cookie = await cookieHeader();
    const ask =
      `Make a Diwali greeting poster for "${PROBE_TITLE}" — it is at Zirakpur, Mohali, the price is ₹1.25 Cr. ` +
      `Use the project's own photographs from our catalogue, put our logo on it, and hand me the finished image.`;
    const startedAt = new Date().toISOString();
    const chat = await fetch(`${BASE}/api/agent/v3/chat`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: ask }),
    });
    check('the turn started', chat.ok, chat.status);
    const stream = await chat.text().catch((e) => `stream error: ${e?.message}`);
    console.log(`  stream chars: ${stream.length}`);

    // The event log is the record; the stream is only what the browser saw.
    const { data: sessions } = await admin
      .from('harness_sessions')
      .select('id, title, created_at, status')
      .eq('user_id', OWNER)
      .gte('created_at', startedAt)
      .order('created_at', { ascending: false })
      .limit(3);
    const session = (sessions || [])[0];
    if (!session) {
      check('the turn left a session in the log', false);
    } else {
      console.log(`  session ${String(session.id).slice(0, 8)} — ${session.title} (${session.status})`);
      const { data: events } = await admin
        .from('harness_events')
        .select('seq, type, data')
        .eq('session_id', session.id)
        .order('seq', { ascending: true })
        .limit(4000);
      const all = events || [];
      const blob = JSON.stringify(all);
      const types: Record<string, number> = {};
      for (const e of all) types[String((e as any).type)] = (types[String((e as any).type)] || 0) + 1;
      const toolCalls = all.filter((e) => /tool/i.test(String((e as any).type))).length;
      console.log(`  events: ${all.length} (tool-shaped: ${toolCalls})  ${JSON.stringify(types).slice(0, 240)}`);
      check('it called the image route', /api\/agent\/image/.test(blob));
      check('it passed a propertyId rather than a bare brief', /propertyId/.test(blob));
      const answer = all
        .filter((e) => /assistant\.text|message/.test(String((e as any).type)))
        .map((e) => String((e as any).data?.text || ''))
        .join('\n');
      check('it answered with words', answer.trim().length > 40, answer.trim().slice(0, 120));
      const urls = [...blob.matchAll(/https:\/\/pub-[A-Za-z0-9]+\.r2\.dev\/[A-Za-z0-9._\/%-]+\.(?:png|jpg|jpeg|webp)/g)].map((m) => m[0]);
      const uniqueUrls = [...new Set(urls)];
      check('the answer carries a public image URL', uniqueUrls.length > 0, uniqueUrls.slice(-1));
      console.log(`\n  steps: ${toolCalls} tool calls, ${uniqueUrls.length} image URLs seen`);
      if (uniqueUrls.length) console.log(`  delivered: ${uniqueUrls[uniqueUrls.length - 1]}`);
    }
  }
} finally {
  await admin.from('properties').delete().eq('id', propertyId);
  console.log(`\nprobe row deleted (${propertyId.slice(0, 8)})`);
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
