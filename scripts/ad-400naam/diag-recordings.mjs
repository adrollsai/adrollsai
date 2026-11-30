/**
 * Diagnose the Procolor AI call recordings: are they SAVED, and are they PLAYABLE?
 *
 * Read-only. It answers four questions in order, because "the recording does not play" has three
 * completely different causes and they are indistinguishable from the UI:
 *
 *   1. is a recording_url stored at all (nothing saved)?
 *   2. if stored, WHICH KIND of URL is it — a vendor media URL that needs their credentials, our
 *      own private-bucket public path that returns 400, or an R2 object that is genuinely public?
 *   3. does that URL actually respond (HEAD it)?
 *   4. is the same gap present on leads.voice_recording_url?
 */
import fs from 'node:fs';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROCOLOR = '9c0748de-e3da-4ea1-b323-4ce736b5ca7c';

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

// Bare specifier: node resolves node_modules by walking up from this script, which is inside the app.
const { createClient } = await import('@supabase/supabase-js');
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false },
});

const log = (...a) => console.log(...a);

/** Classify a stored recording url. This is the whole diagnosis in one function. */
function classify(url) {
  const v = String(url || '').trim();
  if (!v) return 'EMPTY';
  if (!/^https?:\/\//i.test(v)) return 'NOT-A-URL (bucket path?)';
  let host = '';
  try {
    host = new URL(v).hostname.toLowerCase();
  } catch {
    return 'UNPARSEABLE';
  }
  if (/\.r2\.dev$/.test(host)) return 'R2 public (should play)';
  if (/supabase\.co$/.test(host) && v.includes('/object/public/')) return 'OUR private bucket via /object/public (returns 400)';
  if (/supabase\.co$/.test(host) && v.includes('/object/sign/')) return 'supabase signed (expires)';
  if (/supabase\.co$/.test(host) && v.includes('/storage/v1/object/')) return 'supabase object path';
  if (/vobiz\.ai$|plivo\.com$|twilio\.com$|exotel\.com$/.test(host)) return 'VENDOR media url (needs their credentials)';
  return `other host: ${host}`;
}

async function head(url) {
  try {
    const r = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    return `${r.status} ${r.headers.get('content-type') || ''}`.trim();
  } catch (e) {
    return `ERR ${e.message.slice(0, 60)}`;
  }
}

log('=== 1. who is this account? ===');
const { data: profiles } = await db
  .from('profiles')
  .select('*')
  .or(`id.eq.${PROCOLOR},user_id.eq.${PROCOLOR}`)
  .limit(3);
log('profiles rows:', profiles?.length ?? 0);
if (profiles?.[0]) {
  const p = profiles[0];
  log('  id:', p.id, '| business:', p.business_name ?? p.company_name ?? p.name ?? '(none)');
}
const userIds = new Set([PROCOLOR, ...(profiles || []).map((p) => p.id), ...(profiles || []).map((p) => p.user_id)].filter(Boolean));
log('  candidate user ids:', [...userIds].join(', '));

log('\n=== 2. call_logs for this account ===');
let allLogs = [];
for (const uid of userIds) {
  const { data, error } = await db
    .from('call_logs')
    .select('*')
    .eq('user_id', uid)
    .order('started_at', { ascending: false })
    .limit(200);
  if (error) {
    log(`  user ${uid}: ERROR ${error.message}`);
    continue;
  }
  log(`  user ${uid}: ${data.length} call_logs`);
  allLogs = allLogs.concat(data ?? []);
}
if (!allLogs.length) {
  // Fall back to the newest calls overall so we can see whether ANY account is saving recordings.
  const { data } = await db
    .from('call_logs')
    .select('*')
    .order('started_at', { ascending: false })
    .limit(20);
  log('  (no rows for procolor) — newest 20 call_logs across all accounts:');
  allLogs = data ?? [];
}

log('\n=== 3. columns present on call_logs ===');
if (allLogs[0]) {
  log('  ' + Object.keys(allLogs[0]).sort().join(', '));
}

log('\n=== 4. recording state, newest first ===');
let withUrl = 0;
const kinds = {};
const samples = [];
for (const row of allLogs.slice(0, 40)) {
  const url = row.recording_url ?? row.recording ?? null;
  const kind = classify(url);
  kinds[kind] = (kinds[kind] || 0) + 1;
  if (url) withUrl += 1;
  samples.push(row);
  log(
    `  ${String(row.started_at ?? row.created_at ?? '?').slice(0, 19)}  status=${String(row.status ?? '?').padEnd(10)} dur=${String(row.duration ?? row.duration_seconds ?? '?').padStart(5)}  ${kind}`,
  );
}
log(`\n  ${withUrl}/${allLogs.length} rows in the window have a recording url`);
log('  by kind:');
for (const [k, n] of Object.entries(kinds)) log(`    ${String(n).padStart(3)}  ${k}`);

log('\n=== 5. do the stored urls actually respond? ===');
const live = samples.filter((r) => r.recording_url).slice(0, 4);
for (const row of live) {
  log(`  ${classify(row.recording_url)}`);
  log(`    ${row.recording_url.slice(0, 120)}`);
  log(`    HEAD -> ${await head(row.recording_url)}`);
}

log('\n=== 6. leads.voice_recording_url ===');
for (const uid of userIds) {
  const { data: leads, error } = await db
    .from('leads')
    .select('id, name, phone, voice_recording_url, created_at')
    .eq('user_id', uid)
    .order('created_at', { ascending: false })
    .limit(60);
  if (error) {
    log(`  user ${uid}: ERROR ${error.message}`);
    continue;
  }
  const withRec = (leads || []).filter((l) => l.voice_recording_url);
  log(`  user ${uid}: ${leads?.length ?? 0} leads, ${withRec.length} with a recording`);
  for (const l of withRec.slice(0, 3)) {
    log(`    ${l.name ?? '(no name)'} -> ${classify(l.voice_recording_url)}`);
    log(`      ${String(l.voice_recording_url).slice(0, 110)}`);
  }
}

log('\n=== 7. storage buckets ===');
const { data: buckets, error: bErr } = await db.storage.listBuckets();
if (bErr) log('  ERROR', bErr.message);
else {
  for (const b of buckets) log(`  ${b.name.padEnd(28)} public=${b.public}`);
}

log('\n=== 8. objects in the recording bucket ===');
for (const bucketName of ['lead-voice-recordings', 'call-recordings']) {
  const { data: objs, error } = await db.storage.from(bucketName).list('', { limit: 25, sortBy: { column: 'created_at', order: 'desc' } });
  if (error) {
    log(`  ${bucketName}: ERROR ${error.message}`);
    continue;
  }
  const looksLikePrefix = (objs || []).every((o) => o.id === null);
  log(`  ${bucketName}: ${objs?.length ?? 0} entries${looksLikePrefix ? ' (folders)' : ''}`);
  for (const o of (objs || []).slice(0, 8)) log(`    ${looksLikePrefix ? 'DIR  ' : 'FILE '} ${o.name}`);
}
