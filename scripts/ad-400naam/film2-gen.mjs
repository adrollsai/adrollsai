/**
 * Nobogent launch film — base footage and voice.
 *
 * The brief is specific and it decides the architecture: the video base comes from
 * grok-imagine and NOBO SPEAKS WITH THE MODEL'S OWN VOICE, not a TTS track. That means every
 * line is a `dialogue` plate — voice and picture from one generation — and the plate's audio
 * track is additionally extracted to a wav, so a line can also play over b-roll or over the
 * HyperFrames graphics without losing the same voice.
 *
 * Verified live before this was written (prep/voice-test): three voice directions, all nine
 * words correct, male, no artefacts, "virtually indistinguishable from a professional
 * voiceover artist". The model defaults to General American whatever accent is asked for —
 * which happens to match the reference film's narrator exactly.
 *
 * Resumable: task ids are checkpointed and finished files are skipped, so a re-run never
 * pays twice.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';
const PREP = path.join(PROJ, 'prep');
const A = path.join(PROJ, 'assets');
for (const d of ['img', 'video', 'vo', 'audio', 'sfx']) fs.mkdirSync(path.join(A, d), { recursive: true });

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
const MASCOT = fs.readFileSync(`${PREP}/mascot-url.txt`, 'utf8').trim();

const STATE_PATH = path.join(PREP, 'state.json');
const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {};
const save = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';
const INFO = 'https://api.kie.ai/api/v1/jobs/recordInfo';

const NOBO =
  'The character is Nobo: a white glossy rounded dome robot head with a black glass visor face, ' +
  'glowing cyan crescent eyes and a thin cyan smile curve on the visor, two thin antennae ending in ' +
  'small white ball tips, white over-ear headphone cups, white gloved hands, and a black hoodie with ' +
  'a white letter N on the chest.';

const STUDIO =
  'Dark near-black navy studio, a soft violet-to-blue gradient glow behind him, rim light along the ' +
  'white dome, the cyan visor the only other light. Premium product-launch photography, subtle film ' +
  'grain.';

const NOTE = 'No captions, no subtitles, no on-screen text, no watermark, no logo overlay.';

async function create(id, payload) {
  if (state[id]?.taskId && !state[id]?.failed) {
    log(`  ${id}: already submitted`);
    return state[id].taskId;
  }
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KIE}` },
    body: JSON.stringify(payload),
  });
  const txt = await res.text();
  let j = {};
  try {
    j = JSON.parse(txt);
  } catch {
    /* keep raw */
  }
  const taskId = j?.data?.taskId ?? null;
  if (!taskId) {
    log(`  ${id}: REFUSED ${txt.slice(0, 400)}`);
    state[id] = { ...(state[id] || {}), error: txt.slice(0, 400) };
    save();
    return null;
  }
  state[id] = { taskId, model: payload.model, at: Date.now() };
  save();
  log(`  ${id}: ${taskId} (${payload.model})`);
  return taskId;
}

function urlsOf(data) {
  const out = [];
  const push = (u) => typeof u === 'string' && /^https?:/.test(u) && !out.includes(u) && out.push(u);
  if (data?.resultJson) {
    try {
      const p = typeof data.resultJson === 'string' ? JSON.parse(data.resultJson) : data.resultJson;
      for (const k of ['resultUrls', 'result_urls', 'fullResultUrls', 'urls']) if (Array.isArray(p?.[k])) p[k].forEach(push);
      if (Array.isArray(p?.data)) for (const t of p.data) push(t?.audio_url || t?.url);
      for (const k of ['url', 'imageUrl', 'image_url', 'video_url', 'videoUrl', 'audio_url']) push(p?.[k]);
    } catch {
      /* ignore */
    }
  }
  for (const k of ['resultUrls', 'result_urls']) if (Array.isArray(data?.[k])) data[k].forEach(push);
  for (const k of ['resultUrl', 'videoUrl', 'video_url', 'url']) push(data?.[k]);
  return out;
}

async function poll(id, { tries = 240, ms = 5000 } = {}) {
  const s = state[id];
  if (!s?.taskId) return null;
  for (let i = 0; i < tries; i++) {
    const r = await fetch(`${INFO}?taskId=${s.taskId}`, { headers: { Authorization: `Bearer ${KIE}` } });
    const d = (await r.json())?.data || {};
    const st = String(d.state || '').toLowerCase();
    if (['success', 'succeeded', 'completed', 'done', 'finish'].includes(st)) {
      const u = urlsOf(d);
      if (!u.length) {
        log(`  ${id}: success, no url`);
        return null;
      }
      s.urls = u;
      save();
      return u;
    }
    if (['fail', 'failed', 'error'].includes(st)) {
      log(`  ${id}: FAIL ${d.failCode} ${d.failMsg}`);
      s.failed = `${d.failCode} ${d.failMsg}`;
      save();
      return null;
    }
    if (i % 8 === 0) log(`  ${id}: ${st || 'queued'} (${i})`);
    await new Promise((res) => setTimeout(res, ms));
  }
  return null;
}

async function dl(url, dest) {
  const b = Buffer.from(await (await fetch(url)).arrayBuffer());
  fs.writeFileSync(dest, b);
  return b.length;
}

async function publish(file, key, type = 'image/png') {
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  await r2.send(
    new PutObjectCommand({ Bucket: env.R2_BUCKET_NAME, Key: key, Body: fs.readFileSync(file), ContentType: type }),
  );
  return `${env.R2_PUBLIC_URL.replace(/\/$/, '')}/${key}`;
}

// ── three framings, so nine plates read as coverage rather than one frozen take ────
const STILLS = [
  {
    id: 'still-wide',
    prompt:
      NOBO +
      ' Chest-up, centred, facing camera, calm and composed, hands relaxed at his sides. ' +
      STUDIO +
      ' Wide 16:9 framing with generous dark space either side for typography. ' +
      NOTE,
  },
  {
    id: 'still-close',
    prompt:
      NOBO +
      ' Head and shoulders, close, three-quarter facing camera, head tilted very slightly, warm and ' +
      'confident. ' +
      STUDIO +
      ' 85mm, shallow depth of field, wide 16:9. ' +
      NOTE,
  },
  {
    id: 'still-three-quarter',
    prompt:
      NOBO +
      ' Three-quarter turn, looking slightly off-axis toward the right of frame, one white gloved hand ' +
      'raised in a small open gesture as if explaining something. ' +
      STUDIO +
      ' 50mm, wide 16:9, dark space on the right for typography. ' +
      NOTE,
  },
];

async function phaseStills() {
  log('— stills —');
  for (const s of STILLS) {
    const dest = path.join(A, 'img', `${s.id}.png`);
    if (fs.existsSync(dest)) continue;
    const id = await create(s.id, {
      model: 'gpt-image-2-5-flare-image-to-image',
      input: { prompt: s.prompt, aspect_ratio: '16:9', image_urls: [MASCOT] },
    });
    if (!id) continue;
    const u = await poll(id);
    if (u) log(`  ${s.id} saved ${(await dl(u[0], dest)) / 1024 | 0} KB`);
  }
}

// ── the nine lines, as dialogue plates ───────────────────────────────────────────
const STARTER = 'in a rich, low, magnetic male voice, calm and assured, a premium film narrator';

const LINES = [
  { id: 'L1', still: 'still-three-quarter', dur: 7, text: 'What if running your whole business felt as effortless as having an idea?' },
  { id: 'L2', still: 'still-wide', dur: 6, text: 'Meet Nobo. The AI that runs your entire real estate business.' },
  { id: 'L3', still: 'still-close', dur: 11, text: 'No agencies. No telecaller shifts. No site visit left unfollowed. Nobo writes the ads, launches them, calls every lead, and books the visit.' },
  { id: 'L4', still: 'still-wide', dur: 9, text: 'Your ads, your calling, your WhatsApp, your site visits, your CRM. One system. One voice. One bill.' },
  { id: 'L5', still: 'still-close', dur: 5, text: 'Ask. Approve. Watch.' },
  { id: 'L6', still: 'still-three-quarter', dur: 9, text: 'And every night, your CEO agent sends one page. What worked. What to cut. What to do tomorrow.' },
  { id: 'L7', still: 'still-wide', dur: 5, text: 'So you go back to selling. Not managing.' },
  { id: 'L8', still: 'still-close', dur: 5, text: 'What will you close this month?' },
  { id: 'L9', still: 'still-wide', dur: 5, text: 'Nobogent. Your whole business. One AI.' },
];

async function phasePlates() {
  log('— dialogue plates —');
  for (const l of LINES) {
    const still = path.join(A, 'img', `${l.still}.png`);
    if (!fs.existsSync(still)) {
      log(`  ${l.id}: waiting for ${l.still}`);
      continue;
    }
    const dest = path.join(A, 'video', `${l.id}.mp4`);
    if (fs.existsSync(dest)) continue;
    const stillUrl = state[`${l.still}-url`]?.url || (await publish(still, `nobogent-ads/launch/${l.still}.png`));
    if (!state[`${l.still}-url`]) {
      state[`${l.still}-url`] = { url: stillUrl };
      save();
    }
    const prompt =
      '16:9 landscape shot. ' +
      NOBO +
      ' He is on camera, speaking straight to the audience with natural, confident head movement. ' +
      STUDIO +
      ' Continuous natural motion from the very first frame, no freeze, blinking, real micro-expressions. ' +
      `The speaker says exactly this line, word for word, ${STARTER}: "${l.text}" ` +
      'Recorded on a close microphone, clean room sound, no music, no other voices. ' +
      'No captions, no subtitles, no on-screen text, no watermark, no cuts, no scene change, no morphing.';
    await create(l.id, {
      model: 'grok-imagine-video-1-5-preview',
      input: {
        prompt,
        aspect_ratio: '16:9',
        resolution: '1080p',
        duration: l.dur,
        nsfw_checker: true,
        image_urls: [stillUrl],
      },
    });
  }
}

// ── silent b-roll, no lettering anywhere ─────────────────────────────────────────
const BROLL = [
  {
    id: 'b-screens',
    prompt:
      'Wide cinematic shot of a dark navy room with three large monitors on a desk, each showing only a ' +
      'soft abstract violet-to-blue gradient, no text and no interface on them. Haze in the air, slow ' +
      'drift. Premium product film lighting, shallow depth of field. Completely silent: no speech, no music.',
  },
  {
    id: 'b-hands-phone',
    prompt:
      'Extreme close-up of a white gloved robot hand holding a glowing phone at night, only the phone and ' +
      'the violet glow around it in frame, the screen an abstract dark-blue gradient with no readable ' +
      'anything. Slow drift, shallow depth of field, premium. Completely silent: no speech, no music.',
  },
  {
    id: 'b-night-office',
    prompt:
      'An empty small real-estate office at night, one desk lamp on, a dark window with violet city glow, ' +
      'papers and a laminate desk, no people, no readable text anywhere. Slow push in. Cinematic, ' +
      'moody navy and violet palette. Completely silent: no speech, no music.',
  },
  {
    id: 'b-one-page',
    prompt:
      'A single blank sheet of white paper on a dark desk in a near-black navy room, lit by one soft ' +
      'light from above so the paper glows, no writing on it at all. Slow drift, shallow depth of field, ' +
      'premium product photography. Completely silent: no speech, no music.',
  },
  {
    id: 'b-city',
    prompt:
      'Night city skyline seen through a dark window, deep navy sky, scattered violet and blue lights, ' +
      'soft bokeh, no text, no signage. Very slow drift. Cinematic, premium, calm. ' +
      'Completely silent: no speech, no music.',
  },
  {
    id: 'b-glow',
    prompt:
      'An abstract premium background: a slow-moving violet-to-blue volumetric gradient in a dark ' +
      'near-black navy space, faint dust particles drifting through the light, no objects, no text. ' +
      'Very slow continuous motion. Completely silent: no speech, no music.',
  },
];

async function phaseBroll() {
  log('— b-roll —');
  for (const b of BROLL) {
    const dest = path.join(A, 'video', `${b.id}.mp4`);
    if (fs.existsSync(dest)) continue;
    await create(b.id, {
      model: 'grok-imagine-video-1-5-preview',
      input: {
        prompt: b.prompt,
        aspect_ratio: '16:9',
        resolution: '1080p',
        duration: 5,
        nsfw_checker: true,
      },
    });
  }
}

// ── music ────────────────────────────────────────────────────────────────────────
async function phaseMusic() {
  log('— music —');
  if (fs.existsSync(path.join(A, 'audio', 'score.mp3'))) return;
  await create('score', {
    model: 'ai-music-api/generate',
    input: {
      model: 'V6_MINI',
      customMode: true,
      instrumental: true,
      title: 'One system',
      duration: 60,
      prompt:
        'Modern electronic product-launch score, instrumental. Starts atmospheric and curious with a ' +
        'single warm synth pad and a soft ascending chime; a gentle arpeggio and clean electronic ' +
        'percussion enter as a steady forward pulse around 125 BPM; subtle sub bass; the energy lifts in ' +
        'the middle third and resolves on a confident, hopeful swell. Futuristic, optimistic, premium, ' +
        'uncluttered so a narrator sits on top. No vocals, no lead melody that fights dialogue.',
    },
  });
}

// ── collect ─────────────────────────────────────────────────────────────────────
async function phaseCollect() {
  log('— collect —');
  const jobs = [
    ...STILLS.map((s) => ({ id: s.id, ext: 'png', dir: 'img' })),
    ...LINES.map((l) => ({ id: l.id, ext: 'mp4', dir: 'video' })),
    ...BROLL.map((b) => ({ id: b.id, ext: 'mp4', dir: 'video' })),
    { id: 'score', ext: 'mp3', dir: 'audio' },
  ];
  const pending = jobs.filter(
    (j) => !fs.existsSync(path.join(A, j.dir, `${j.id}.${j.ext}`)) && state[j.id]?.taskId && !state[j.id]?.downloaded,
  );
  log(`  ${pending.length} to fetch`);
  const done = await Promise.all(pending.map(async (j) => ({ j, urls: await poll(j.id) })));
  for (const { j, urls } of done) {
    if (!urls) continue;
    const dest = path.join(A, j.dir, `${j.id}.${j.ext}`);
    const n = await dl(urls[0], dest);
    state[j.id].downloaded = true;
    save();
    log(`  ${j.id}: ${(n / 1024 / 1024).toFixed(1)} MB`);
  }
}

/**
 * Pull the voice out of every dialogue plate. This is what makes one generated performance
 * usable over footage that is not the plate itself.
 */
function phaseExtractVoice() {
  log('— extract voice —');
  for (const l of LINES) {
    const src = path.join(A, 'video', `${l.id}.mp4`);
    const wav = path.join(A, 'vo', `${l.id}.wav`);
    if (!fs.existsSync(src)) continue;
    spawnSync('ffmpeg', [
      '-y', '-v', 'error', '-i', src,
      '-vn', '-af', 'highpass=f=85,afftdn=nf=-25,acompressor=threshold=-18dB:ratio=2.5:attack=8:release=180,loudnorm=I=-18:TP=-2:LRA=9',
      '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', wav,
    ]);
    const d = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', wav], {
      encoding: 'utf8',
    }).stdout.trim();
    if (fs.existsSync(wav)) {
      state[`${l.id}-vo`] = { dur: Number(d) };
      save();
      log(`  ${l.id}.wav ${Number(d).toFixed(2)}s`);
    }
  }
}

const only = (process.argv.find((a) => a.startsWith('--only=')) || '').split('=')[1];
if (!only || only === 'stills') await phaseStills();
if (!only || only === 'plates') await phasePlates();
if (!only || only === 'broll') await phaseBroll();
if (!only || only === 'music') await phaseMusic();
if (!only || only === 'collect') await phaseCollect();
if (!only || only === 'extract') phaseExtractVoice();
log('— state —');
for (const [k, v] of Object.entries(state)) if (v?.taskId) log(`  ${k}: ${v.taskId}${v.downloaded ? ' ✓' : ''}${v.failed ? ' FAILED' : ''}`);
