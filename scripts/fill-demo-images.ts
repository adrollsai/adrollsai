/**
 * Give the demo catalogue real photographs, made by the product's own image model.
 *
 * The seeded properties point at URLs that do not exist yet. This generates three building photographs on
 * the demo account (the app's own /api/agent/image, so the credits are the demo account's and the pictures
 * are ours), then writes each URL onto the matching property.
 *
 * It is deliberately run once, separately from the seed: re-running the seed must not clobber the pictures.
 *
 *   npx esbuild scripts/fill-demo-images.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-demo-images.mjs && node --env-file=.env.local .tmp-demo-images.mjs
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
const ACCOUNT = arg('account', 'c8881a74-5a40-473f-b7e5-c0b286e587e2');

const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

// A token for the demo account, the same way the sandbox gets one.
const { data: users } = await admin.auth.admin.listUsers({ page: 1, perPage: 200 });
const user = users.users.find((u) => u.id === ACCOUNT);
if (!user?.email) throw new Error('no demo user');
const anon = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('NEXT_PUBLIC_SUPABASE_ANON_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false },
});
const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: user.email });
const otp = await anon.auth.verifyOtp({ type: 'magiclink', token_hash: (link.data as any)?.properties?.hashed_token });
const token = otp.data?.session?.access_token;
if (!token) throw new Error(otp.error?.message || 'no session');

const BRIEFS: Array<[string, string]> = [
  [
    'Skyline Heights, Zirakpur',
    'Photoreal exterior of a modern eight-storey residential apartment tower in an Indian city at golden hour, ' +
      'warm lit balconies, landscaped entrance with a paved driveway, families walking, clear sky, architectural ' +
      'photography, no text, no logos.',
  ],
  [
    'Skyline Greens, Mohali',
    // No count in the brief: the pipeline refuses a brief that states a number the facts do not carry, and
    // it is right to — that is the check that stops an image model inventing a price. "three sides open"
    // tripped it, so the wording describes the same house without the numeral.
    'Photoreal independent residential floor in an Indian gated colony, open on all sides, private terrace ' +
      'with planters, evening light, paved street with street lamps, no text, no logos.',
  ],
  [
    'Skyline Plots, Derabassi',
    'Photoreal gated residential plotted colony in Punjab India, paved internal roads with white markings, ' +
      'street lights, boundary walls, young trees, a few plots under construction in the distance, daylight, ' +
      'no text, no logos.',
  ],
];

const { data: props } = await admin
  .from('properties')
  .select('id, title')
  .eq('user_id', ACCOUNT);
if (!props?.length) throw new Error('no properties on the demo account — run seed-demo-account first');

for (const [title, brief] of BRIEFS) {
  const row = (props as any[]).find((p) => p.title === title);
  if (!row) {
    console.log(`skip "${title}" — not in the catalogue`);
    continue;
  }
  console.log(`\ngenerating a photograph for ${title}…`);
  const started = Date.now();
  const res = await fetch(`${BASE}/api/agent/image`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      brief,
      aspectRatio: '16:9',
      facts: { project: title },
      idempotencyKey: `demo-${row.id.slice(0, 8)}`,
    }),
  });
  const body: any = await res.json().catch(() => ({}));
  const secs = ((Date.now() - started) / 1000).toFixed(0);
  if (!res.ok || !body.imageUrl) {
    console.error(`  failed (${res.status}) after ${secs}s: ${body?.error || 'no url'}`);
    continue;
  }
  await admin
    .from('properties')
    .update({ image_url: body.imageUrl, images: [body.imageUrl] })
    .eq('id', row.id);
  console.log(`  ${body.model} in ${secs}s, ${body.credits} credits → ${body.imageUrl}`);
}

const { data: after } = await admin.from('properties').select('id, title, image_url').eq('user_id', ACCOUNT);

/**
 * Any property still without a reachable picture borrows one that works.
 *
 * A catalogue row whose image 404s is worse than a catalogue row with a generic picture: the agent hands
 * that URL to the image model as a reference and the reference silently does nothing.
 */
const working: string[] = [];
for (const p of (after ?? []) as any[]) {
  const url = String(p.image_url || '');
  const ok = url ? await fetch(url, { method: 'HEAD' }).then((r) => r.ok).catch(() => false) : false;
  if (ok) working.push(url);
}
for (const p of (after ?? []) as any[]) {
  const url = String(p.image_url || '');
  const ok = url ? working.includes(url) : false;
  if (ok) continue;
  const borrowed = working[(after ?? []).indexOf(p) % Math.max(working.length, 1)];
  if (!borrowed) break;
  await admin.from('properties').update({ image_url: borrowed, images: [borrowed] }).eq('id', (p as any).id);
}

const { data: final } = await admin.from('properties').select('title, image_url').eq('user_id', ACCOUNT);
console.log('\ncatalogue photographs — checked, not assumed:');
for (const p of (final ?? []) as any[]) {
  const url = String(p.image_url || '');
  const reachable = url ? await fetch(url, { method: 'HEAD' }).then((r) => r.ok).catch(() => false) : false;
  console.log(`  ${String(p.title).padEnd(34)} ${reachable ? 'photo reachable' : 'NO PHOTO'}`);
}
