/**
 * Prove the seven voice files say what the script asked for.
 *
 * The house rule is that a generated performance is verified, not assumed. The first
 * attempt at this failed only because kie's whole service was returning 500/524 at the
 * time (the same outage that pushed generation onto Google's TTS endpoint directly), so
 * this retries now that some minutes have passed.
 *
 * Comparison is word-set to word-set: a transcriber writes Hinglish, Devanagari and brand
 * names the way it hears them, so the question is whether the line's words are present,
 * not whether the string matches.
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const AUDIO = path.join(PROJ, 'assets', 'audio');
const PREP = path.join(PROJ, 'prep');

function readEnv() {
  const txt = fs.readFileSync(path.join(APP, '.env.local'), 'utf8');
  const out = {};
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^['"]/.test(v) && v.endsWith(v[0]) && v.length > 1) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}
const env = readEnv();
const KIE = env.KIE_API_KEY;

const voice = JSON.parse(fs.readFileSync(path.join(PREP, 'voice.json'), 'utf8'));

async function publish(file) {
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  const key = `nobogent-ads/tts-check/${path.basename(file)}`;
  await r2.send(
    new PutObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: key,
      Body: fs.readFileSync(file),
      ContentType: 'audio/wav',
    }),
  );
  return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
}

async function transcribe(url) {
  const create = await fetch('https://api.kie.ai/api/v1/jobs/createTask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KIE}` },
    body: JSON.stringify({ model: 'nvidia/nemotron-3-5-transcribe', input: { audio_url: url } }),
  });
  const cj = JSON.parse(await create.text());
  const taskId = cj?.data?.taskId;
  if (!taskId) return { error: `refused: ${JSON.stringify(cj).slice(0, 160)}` };
  for (let i = 0; i < 40; i++) {
    const r = await fetch(`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${taskId}`, {
      headers: { Authorization: `Bearer ${KIE}` },
    });
    const d = (await r.json())?.data || {};
    const state = String(d.state || '').toLowerCase();
    if (state === 'success') {
      const rj = JSON.parse(d.resultJson || '{}');
      const outUrl = (rj.resultUrls || rj.result_urls || [])[0];
      if (!outUrl) return { error: 'no result url' };
      const j = await (await fetch(outUrl)).json();
      return { text: j?.resultObject?.text || j?.text || JSON.stringify(j).slice(0, 200) };
    }
    if (state === 'fail') return { error: `${d.failCode} ${d.failMsg}` };
    await new Promise((res) => setTimeout(res, 4000));
  }
  return { error: 'timeout' };
}

const norm = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

for (const v of voice) {
  const file = path.join(AUDIO, `${v.id}.wav`);
  try {
    const url = await publish(file);
    const r = await transcribe(url);
    v.heard = r.text || `ERROR ${r.error}`;
    if (r.text) {
      const want = new Set(norm(v.roman).split(' ').filter((w) => w.length > 1));
      const got = new Set(norm(r.text).split(' ').filter((w) => w.length > 1));
      let hit = 0;
      for (const w of want) if (got.has(w)) hit += 1;
      v.coverage = Number((hit / Math.max(1, want.size)).toFixed(2));
    }
  } catch (e) {
    v.heard = `ERROR ${e.message}`;
  }
  console.log(`${v.id}\n  wrote : ${v.roman}\n  heard : ${String(v.heard).replace(/\s+/g, ' ').slice(0, 200)}\n  cover : ${v.coverage ?? 'n/a'}`);
}

fs.writeFileSync(path.join(PREP, 'voice.json'), JSON.stringify(voice, null, 2));
const ok = voice.filter((v) => typeof v.coverage === 'number' && v.coverage >= 0.4).length;
console.log(`\n${ok}/${voice.length} lines verified at >=0.40 word coverage`);
