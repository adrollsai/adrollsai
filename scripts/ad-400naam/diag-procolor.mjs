/**
 * The decisive check for "recordings are not saved": does the account the call belongs to carry
 * its OWN Vobiz sub-account credentials?
 *
 * The status callback resolves credentials as
 *   profile.business_info.voice_vobiz_auth_id  ->  process.env.VOBIZ_AUTH_ID  ->  hardcoded master
 * and `VOBIZ_AUTH_ID` is NOT set in Vercel production. So an account without its own credentials
 * silently asks the MASTER account for a recording that belongs to a SUB-account, gets nothing
 * back, and stores nothing. This prints enough to confirm or rule that out.
 *
 * Read-only. Prints presence of keys, never the secret values.
 */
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
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const PROCOLOR_ORG = '9c0748de-e3da-4ea1-b323-4ce736b5ca7c';

console.log('=== leads owned by the procolor org id, and their users ===');
const { data: leads } = await db
  .from('leads')
  .select('id, user_id, name, created_at, voice_recording_url, voice_call_status, custom_fields')
  .eq('user_id', PROCOLOR_ORG)
  .order('created_at', { ascending: false })
  .limit(200);
console.log('leads under that exact user_id:', leads?.length ?? 0);

// If none, find procolor's real user ids by business name in profiles.
let userIds = [...new Set((leads ?? []).map((l) => l.user_id))];
if (!userIds.length) {
  const { data: profs } = await db
    .from('profiles')
    .select('id, business_name, full_name')
    .ilike('business_name', '%procolor%')
    .limit(5);
  console.log('profiles matching "procolor":', profs?.length ?? 0);
  for (const p of profs ?? []) console.log('   ', p.id, '|', p.business_name, '|', p.full_name);
  userIds = (profs ?? []).map((p) => p.id);
  if (!userIds.length) {
    console.log('\n  Could not resolve procolor. Newest 10 profiles instead:');
    const { data: any10 } = await db.from('profiles').select('id, business_name, full_name').order('id', { ascending: false }).limit(10);
    for (const p of any10 ?? []) console.log('   ', p.id, '|', p.business_name, '|', p.full_name);
  }
}

for (const uid of userIds) {
  console.log(`\n=== profile ${uid} ===`);
  const { data: prof } = await db.from('profiles').select('*').eq('id', uid).maybeSingle();
  if (!prof) {
    console.log('  no profile row');
    continue;
  }
  const bi = typeof prof.business_info === 'string' ? (() => { try { return JSON.parse(prof.business_info) } catch { return {} } })() : (prof.business_info || {});
  console.log('  business_name:', prof.business_name ?? '(none)');
  console.log('  has own Vobiz auth id   :', Boolean(bi?.voice_vobiz_auth_id));
  console.log('  has own Vobiz auth token:', Boolean(bi?.voice_vobiz_auth_token));
  console.log('  has kyc_data sub auth   :', Boolean(bi?.kyc_data?.vobizSubAuthId));
  console.log('  business_info keys      :', Object.keys(bi || {}).slice(0, 20).join(', ') || '(empty)');

  const { data: cls } = await db
    .from('call_logs')
    .select('id, lead_id, phone_number, status, duration, recording_url, started_at')
    .eq('user_id', uid)
    .order('started_at', { ascending: false })
    .limit(10);
  console.log('  recent call_logs:', cls?.length ?? 0);
  for (const c of cls ?? []) {
    console.log(`    ${String(c.started_at).slice(0, 19)} dur=${String(c.duration).padStart(4)} rec=${c.recording_url ? 'YES' : 'no'}  lead=${c.lead_id ? 'yes' : 'none'}`);
  }

  const { count: leadCount } = await db.from('leads').select('id', { count: 'exact', head: true }).eq('user_id', uid);
  const { count: recCount } = await db.from('leads').select('id', { count: 'exact', head: true }).eq('user_id', uid).not('voice_recording_url', 'is', null);
  const { count: uuidCount } = await db.from('leads').select('id', { count: 'exact', head: true }).eq('user_id', uid).not('custom_fields->>vobiz_call_uuid', 'is', null);
  console.log(`  leads: ${leadCount ?? 0}  with recording: ${recCount ?? 0}  with stored call uuid: ${uuidCount ?? 0}`);
}
