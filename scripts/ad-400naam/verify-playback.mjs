/**
 * Does the signing fix actually make Procolor's saved recordings play?
 *
 * Takes the 14 leads that HAVE a recording, resolves each through the same
 * `playableRecordingUrl` the API now uses, and HEADs the result. A 200/206 is the proof; a 400 means
 * the legacy Supabase path still is not being signed correctly.
 *
 * This is the one test that answers "it works" rather than "it compiles".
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
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
const PRO = '9c0748de-e3da-4ea1-b323-4ce736b5ca7c';

// Mirror lib/automation/recording-store.ts: an R2 key is presigned; a legacy Supabase value is signed
// through the bucket. Reproduced here so the test exercises the stored VALUE, not the module wiring.
const R2_KEY = /^[A-Za-z0-9_\-/]+\.[A-Za-z0-9]+$/;

async function presign(key) {
  const [{ S3Client, GetObjectCommand }, { getSignedUrl }] = await Promise.all([
    import(`${APP}/node_modules/@aws-sdk/client-s3/dist-cjs/index.js`),
    import(`${APP}/node_modules/@aws-sdk/s3-request-presigner/dist-cjs/index.js`),
  ]);
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  return getSignedUrl(client, new GetObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key }), { expiresIn: 600 });
}

async function signLegacySupabase(stored) {
  // .../storage/v1/object/public/<bucket>/<path>  ->  sign(<path>)
  const m = stored.match(/\/storage\/v1\/object\/(?:public|sign)\/([^/]+)\/(.+?)(?:\?|$)/);
  if (!m) return null;
  const [, bucket, path] = m;
  const { data, error } = await db.storage.from(bucket).createSignedUrl(decodeURIComponent(path), 600);
  if (error) return { error: error.message, bucket, path: path.slice(0, 60) };
  return data?.signedUrl ?? null;
}

async function head(url) {
  try {
    const r = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-1023' } });
    return `${r.status} ${r.headers.get('content-type') || ''}`.trim();
  } catch (e) {
    return `ERR ${e.message.slice(0, 50)}`;
  }
}

const { data: leads } = await db
  .from('leads')
  .select('id, name, voice_recording_url')
  .eq('user_id', PRO)
  .not('voice_recording_url', 'is', null);

console.log(`leads with a recording: ${leads?.length ?? 0}\n`);

let playable = 0;
for (const lead of leads ?? []) {
  const stored = String(lead.voice_recording_url || '');
  const kind = R2_KEY.test(stored) && !/^https?:/i.test(stored) ? 'R2 KEY' : /supabase\.co/.test(stored) ? 'LEGACY SUPABASE' : 'OTHER';

  let url = null;
  let note = '';
  try {
    if (kind === 'R2 KEY') url = await presign(stored);
    else if (kind === 'LEGACY SUPABASE') {
      const signed = await signLegacySupabase(stored);
      if (signed && typeof signed === 'object' && 'error' in signed) note = `sign failed: ${signed.error} (bucket=${signed.bucket})`;
      else url = signed;
    } else url = stored;
  } catch (e) {
    note = `error: ${e.message}`;
  }

  const status = url ? await head(url) : '-';
  if (status.startsWith('200') || status.startsWith('206')) playable += 1;
  console.log(`${String(lead.name ?? '?').slice(0, 20).padEnd(20)} ${kind.padEnd(15)} ${status.padEnd(22)} ${note}`);
}

console.log(`\n${playable}/${leads?.length ?? 0} recordings are playable after signing.`);
