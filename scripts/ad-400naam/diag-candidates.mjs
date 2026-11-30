import fs from 'node:fs';
const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const env = (() => {
  const txt = fs.readFileSync(`${APP}/.env.local`, 'utf8');
  const out = {};
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^['"]/.test(v) && v.endsWith(v[0]) && v.length > 1) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
})();
const { createClient } = await import('@supabase/supabase-js');
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const PRO = '9c0748de-e3da-4ea1-b323-4ce736b5ca7c';

const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();

async function count(label, build) {
  const { count, error } = await build();
  console.log(`${label.padEnd(62)} ${error ? 'ERR ' + error.message : count}`);
}

await count('ALL leads (all accounts)', () =>
  db.from('leads').select('id', { count: 'exact', head: true }),
);
await count('procolor leads', () =>
  db.from('leads').select('id', { count: 'exact', head: true }).eq('user_id', PRO),
);
await count('procolor: completed', () =>
  db.from('leads').select('id', { count: 'exact', head: true }).eq('user_id', PRO).eq('voice_call_status', 'completed'),
);
await count('procolor: completed + no recording', () =>
  db.from('leads').select('id', { count: 'exact', head: true })
    .eq('user_id', PRO).eq('voice_call_status', 'completed').is('voice_recording_url', null),
);
await count('procolor: completed + no rec + phone', () =>
  db.from('leads').select('id', { count: 'exact', head: true })
    .eq('user_id', PRO).eq('voice_call_status', 'completed').is('voice_recording_url', null).not('phone', 'is', null),
);
await count(`procolor: ... + last_call_at >= 7d  (what the sweep uses)`, () =>
  db.from('leads').select('id', { count: 'exact', head: true })
    .eq('user_id', PRO).eq('voice_call_status', 'completed').is('voice_recording_url', null)
    .not('phone', 'is', null).gte('last_call_at', since),
);
await count('ALL accounts: completed + no rec + phone + last_call_at >= 7d (sweep)', () =>
  db.from('leads').select('id', { count: 'exact', head: true })
    .eq('voice_call_status', 'completed').is('voice_recording_url', null)
    .not('phone', 'is', null).gte('last_call_at', since),
);
await count('ALL accounts: completed + no rec + phone + updated_at >= 7d', () =>
  db.from('leads').select('id', { count: 'exact', head: true })
    .eq('voice_call_status', 'completed').is('voice_recording_url', null)
    .not('phone', 'is', null).gte('updated_at', since),
);

console.log('\n=== the sweep\'s 2 candidates: what do they look like? ===');
const { data: cands } = await db.from('leads')
  .select('id, user_id, name, phone, voice_call_status, voice_recording_url, last_call_at, updated_at, created_at')
  .eq('voice_call_status', 'completed').is('voice_recording_url', null)
  .not('phone', 'is', null).gte('last_call_at', since).limit(5);
for (const c of cands ?? []) console.log(`  ${c.name} | ${c.phone} | last_call_at=${c.last_call_at} | updated_at=${c.updated_at}`);

console.log('\n=== procolor leads with a completed call: how recent? ===');
const { data: sample } = await db.from('leads')
  .select('id, name, phone, voice_call_status, last_call_at, updated_at, created_at, voice_recording_url')
  .eq('user_id', PRO).eq('voice_call_status', 'completed').is('voice_recording_url', null)
  .order('created_at', { ascending: false }).limit(8);
for (const s of sample ?? []) {
  console.log(`  ${String(s.name ?? '?').slice(0, 18).padEnd(18)} phone=${String(s.phone ?? '-').padEnd(14)} last_call_at=${String(s.last_call_at ?? 'NULL').slice(0,19).padEnd(20)} created=${String(s.created_at).slice(0,19)}`);
}
