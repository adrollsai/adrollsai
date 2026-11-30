/**
 * Test 1 for the launch film: can grok-imagine-1.5 give Nobo a *good* male voice?
 *
 * Everything in this film depends on that answer, because a dialogue plate bakes the
 * performance into the clip — voice and picture come out of one generation. If the voice
 * is thin, accented wrong or robotic, the whole "Nobo narrates" premise is dead and the
 * film has to be voiced another way. So this spends a few credits finding out first.
 *
 * Three plates, same still, same line, three different voice directions. The generated
 * audio is then described back by Gemini, because the person making this cannot hear it —
 * "does it sound like an attractive male" is the one thing I cannot judge by looking.
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const W = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film/prep';
fs.mkdirSync(W, { recursive: true });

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
const KIE = env.KIE_API_KEY;
const GK = env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY;
const MASCOT = fs.readFileSync(`${W}/mascot-url.txt`, 'utf8').trim();

const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';
const INFO = 'https://api.kie.ai/api/v1/jobs/recordInfo';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const NOBO_LOOK =
  'The character is Nobo: a white glossy rounded dome robot head with a black glass visor ' +
  'face, glowing cyan crescent eyes and a thin cyan smile curve on the visor, two thin antennae ' +
  'ending in small white ball tips, white over-ear headphone cups, white gloved hands, and a black ' +
  'hoodie with a white letter N on the chest.';

async function create(id, payload) {
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KIE}` },
    body: JSON.stringify(payload),
  });
  const j = JSON.parse(await res.text());
  const taskId = j?.data?.taskId ?? null;
  if (!taskId) {
    log(`${id}: REFUSED ${JSON.stringify(j).slice(0, 400)}`);
    return null;
  }
  log(`${id}: ${taskId}`);
  return taskId;
}

async function wait(taskId, tries = 150, ms = 5000) {
  for (let i = 0; i < tries; i++) {
    const r = await fetch(`${INFO}?taskId=${taskId}`, { headers: { Authorization: `Bearer ${KIE}` } });
    const d = (await r.json())?.data || {};
    const st = String(d.state || '').toLowerCase();
    if (['success', 'succeeded', 'completed', 'done', 'finish'].includes(st)) {
      const rj = JSON.parse(d.resultJson || '{}');
      const urls = rj.resultUrls || rj.result_urls || [];
      return urls[0] || null;
    }
    if (['fail', 'failed', 'error'].includes(st)) {
      log(`  fail ${d.failCode} ${d.failMsg}`);
      return null;
    }
    await new Promise((res) => setTimeout(res, ms));
  }
  return null;
}

async function dl(url, dest) {
  const b = Buffer.from(await (await fetch(url)).arrayBuffer());
  fs.writeFileSync(dest, b);
  return b.length;
}

// ── 1. a 16:9 hero still of Nobo in the reference film's world ────────────────────
const STILL = path.join(W, 'nobo-hero-16x9.png');
if (!fs.existsSync(STILL)) {
  const prompt =
    NOBO_LOOK +
    ' Cinematic portrait, chest-up, centred, in a dark near-black navy studio with a soft violet-to-' +
    'blue gradient glow behind him, rim light along the white dome, glowing cyan visor as the only ' +
    'warm light source. Premium product-launch photography, 50mm, shallow depth of field, subtle film ' +
    'grain, wide 16:9 framing with empty dark space on both sides for typography. ' +
    'Absolutely no text, no lettering, no watermark.';
  const id = await create('still', {
    model: 'gpt-image-2-5-flare-image-to-image',
    input: { prompt, aspect_ratio: '16:9', image_urls: [MASCOT] },
  });
  if (id) {
    const url = await wait(id);
    if (url) log('still saved', await dl(url, STILL));
  }
}
if (!fs.existsSync(STILL)) {
  console.error('no still, stopping');
  process.exit(1);
}

// Publish the still so the video model can use it as its first frame.
async function publish(file, key) {
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  await r2.send(
    new PutObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key, Body: fs.readFileSync(file), ContentType: 'image/png' }),
  );
  return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
}
const stillUrl = await publish(STILL, 'nobogent-ads/launch/nobo-hero-16x9.png');
log('still url', stillUrl);

// ── 2. three dialogue plates, three voice directions ─────────────────────────────
const LINE = 'Meet Nobo. The AI that runs your entire real estate business.';

const VARIANTS = [
  {
    id: 'dialogue-a',
    voice:
      'in a warm, deep, confident male voice, mid-thirties, premium advertising narrator, smooth and ' +
      'unhurried with clean Indian English',
  },
  {
    id: 'dialogue-b',
    voice:
      'in a rich, low, magnetic male voice, calm and assured like a film trailer narrator, natural ' +
      'neutral Indian accent',
  },
  {
    id: 'dialogue-c',
    voice:
      'in a bright, friendly, articulate male voice, early thirties, modern tech-launch narrator energy, ' +
      'light Indian English accent, warm and clear',
  },
];

for (const v of VARIANTS) {
  const dest = path.join(W, `${v.id}.mp4`);
  if (fs.existsSync(dest)) continue;
  const prompt =
    '16:9 landscape shot. ' +
    NOBO_LOOK +
    ' He is on camera, chest-up, centred, speaking straight into the lens with natural head movement. ' +
    'Dark near-black navy studio, violet-to-blue gradient glow behind him, cyan visor glowing. ' +
    'Continuous natural motion from the very first frame, no freeze, blinking, real micro-expressions. ' +
    `The speaker says exactly this line, word for word, ${v.voice}: "${LINE}" ` +
    'Recorded on a close microphone, clean room sound, no music, no other voices. ' +
    'No captions, no subtitles, no on-screen text, no watermark, no cuts, no scene change, no morphing.';
  const id = await create(v.id, {
    model: 'grok-imagine-video-1-5-preview',
    input: {
      prompt,
      aspect_ratio: '16:9',
      resolution: '1080p',
      duration: 8,
      nsfw_checker: true,
      image_urls: [stillUrl],
    },
  });
  if (!id) continue;
  const url = await wait(id);
  if (url) log(`${v.id} saved`, await dl(url, dest));
}

// ── 3. describe each generated voice back, since I cannot hear them ──────────────
async function describe(file) {
  // Extract the audio track; the voice IS the deliverable of a dialogue plate.
  const wav = file.replace(/\.mp4$/, '.wav');
  const { spawnSync } = await import('node:child_process');
  spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
  if (!fs.existsSync(wav)) return 'no audio track extracted';
  const b64 = fs.readFileSync(wav).toString('base64');
  const res = await fetch(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GK },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'audio/wav', data: b64 } },
              {
                text:
                  'This is a voice generated for a premium product film. Report: (1) the exact words ' +
                  'spoken; (2) gender and apparent age; (3) accent as specifically as you can; ' +
                  '(4) timbre in a few adjectives; (5) whether it sounds like a polished advert narrator ' +
                  'or synthetic/GUI-robot; (6) any artefact — clipping, warble, wrong stress. Be blunt.',
              },
            ],
          },
        ],
      }),
    },
  );
  const j = JSON.parse(await res.text());
  return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(' ').trim() || 'no answer';
}

for (const v of VARIANTS) {
  const dest = path.join(W, `${v.id}.mp4`);
  if (!fs.existsSync(dest)) continue;
  log(`\n=== ${v.id} ===`);
  log(await describe(dest));
}
