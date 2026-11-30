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

// procolor's lead ids (page through enough to cover recent activity)
const leadIds = [];
for (let from = 0; from < 1500; from += 500) {
  const { data } = await db.from('leads').select('id').eq('user_id', PRO).range(from, from + 499);
  if (!data?.length) break;
  leadIds.push(...data.map((d) => d.id));
}
console.log('procolor lead ids collected:', leadIds.length);

// call_logs that point at those leads, whatever user_id they carry
let found = 0;
const byUser = {};
for (let i = 0; i < leadIds.length; i += 200) {
  const slice = leadIds.slice(i, i + 200);
  const { data, error } = await db
    .from('call_logs')
    .select('id, user_id, lead_id, status, duration, recording_url, started_at')
    .in('lead_id', slice);
  if (error) { console.log('ERR', error.message); continue; }
  for (const r of data ?? []) {
    found += 1;
    byUser[r.user_id] = (byUser[r.user_id] || 0) + 1;
    if (found <= 6) console.log(`  ${String(r.started_at).slice(0,19)} user=${r.user_id} dur=${r.duration} rec=${r.recording_url ? 'YES' : 'no'}`);
  }
}
console.log('\ncall_logs pointing at procolor leads:', found);
console.log('carried user_ids:', JSON.stringify(byUser, null, 0));

// and the 14 leads that DO have a recording: when, and does a call_log exist for them?
const { data: withRec } = await db
  .from('leads')
  .select('id, name, voice_recording_url, voice_call_status, created_at, custom_fields')
  .eq('user_id', PRO)
  .not('voice_recording_url', 'is', null)
  .limit(20);
console.log('\nleads WITH a recording:', withRec?.length ?? 0);
for (const l of withRec ?? []) {
  const v = String(l.voice_recording_url || '');
  const kind = v.startsWith('http') ? (v.includes('supabase.co') ? 'SUPABASE URL' : 'other URL') : 'R2 KEY';
  console.log(`  ${String(l.created_at).slice(0,10)} status=${l.voice_call_status ?? '?'} ${kind}  ${v.slice(0, 70)}`);
}
