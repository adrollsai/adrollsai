/**
 * Backfill the missing `call_logs` rows for recordings that were archived.
 *
 * Procolor has 14 leads carrying a recording and ZERO `call_logs` rows pointing at any of their 1,531
 * leads. The audio exists; the row that the call-history screen reads does not. This creates those
 * rows so the recordings become visible, and it is insert-only — nothing is updated or deleted.
 *
 * `--dry` prints what it would insert without writing.
 */
import fs from 'node:fs';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const DRY = process.argv.includes('--dry');
const PRO = '9c0748de-e3da-4ea1-b323-4ce736b5ca7c';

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

console.log(DRY ? '--- DRY RUN ---' : '--- LIVE ---');

const { data: leads, error } = await db
  .from('leads')
  .select('id, user_id, name, phone, voice_recording_url, voice_call_status, last_call_at, created_at')
  .eq('user_id', PRO)
  .not('voice_recording_url', 'is', null);
if (error) {
  console.error('query failed:', error.message);
  process.exit(1);
}

console.log(`leads with a recording: ${leads?.length ?? 0}`);

let inserted = 0;
let skipped = 0;

for (const lead of leads ?? []) {
  const { data: existing, error: exErr } = await db
    .from('call_logs')
    .select('id')
    .eq('lead_id', lead.id)
    .limit(1);
  if (exErr) {
    console.log(`  ${lead.name ?? lead.id}: could not read call_logs (${exErr.message})`);
    skipped += 1;
    continue;
  }
  if (existing && existing.length) {
    skipped += 1;
    continue;
  }

  const startedAt = lead.last_call_at || lead.created_at || new Date().toISOString();
  const row = {
    user_id: lead.user_id,
    lead_id: lead.id,
    phone_number: lead.phone ?? null,
    call_type: 'AI_OUTGOING',
    duration: 0,
    status: 'CONNECTED',
    recording_url: lead.voice_recording_url,
    notes: 'AI Voice Call — recording backfilled from leads.voice_recording_url',
    started_at: startedAt,
  };

  if (DRY) {
    console.log(`  would insert call_log for ${lead.name ?? lead.id} @ ${String(startedAt).slice(0, 19)}`);
    inserted += 1;
    continue;
  }

  const { error: insErr } = await db.from('call_logs').insert(row);
  if (insErr) {
    console.log(`  ${lead.name ?? lead.id}: insert failed (${insErr.message})`);
    skipped += 1;
  } else {
    inserted += 1;
    console.log(`  inserted call_log for ${lead.name ?? lead.id} @ ${String(startedAt).slice(0, 19)}`);
  }
}

console.log(`\n${DRY ? 'would insert' : 'inserted'}: ${inserted}   skipped (already had a row / failed): ${skipped}`);
