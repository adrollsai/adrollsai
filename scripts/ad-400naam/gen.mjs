/**
 * Nobogent "400 naam" ad — asset pipeline.
 *
 * Why a script and not a dozen one-off calls: every image and clip here costs credits,
 * and a re-run after a timeout must not pay twice. So every task id is written to
 * prep/state.json the moment it is accepted, and a re-run resumes polling instead of
 * submitting again. Finished files on disk are skipped outright.
 *
 * Models are the platform's own final decisions (lib/agent/media-models.ts):
 *   image  gpt-image-2-5-flare-text-to-image / -image-to-image
 *   video  grok-imagine-video-1-5-preview   (image-to-video, silent, <= 6 s)
 *   voice  google/gemini-3-8-flash-tts      (speakers[] required, style MUST be '')
 *   music  ai-music-api/generate            (input.model = 'V6_MINI')
 *
 * Usage:  node scripts/ad-400naam/gen.mjs [--only=images|video|voice|music|poll] [--upload]
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const PREP = path.join(PROJ, 'prep');
const ASSETS = path.join(PROJ, 'assets');
const MASCOT = 'C:/Users/Adrolls/Downloads/nobognet mascot.png';

fs.mkdirSync(PREP, { recursive: true });
for (const d of ['img', 'video', 'audio', 'ref']) fs.mkdirSync(path.join(ASSETS, d), { recursive: true });

// ── env ────────────────────────────────────────────────────────────────────────────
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
const KEY = env.KIE_API_KEY;
if (!KEY) throw new Error('KIE_API_KEY missing');

const argv = process.argv.slice(2);
const only = (argv.find((a) => a.startsWith('--only=')) || '').split('=')[1] || null;
const doUpload = argv.includes('--upload');

const STATE_PATH = path.join(PREP, 'state.json');
const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')) : {};
const saveState = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── kie ───────────────────────────────────────────────────────────────────────────
const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';
const INFO = 'https://api.kie.ai/api/v1/jobs/recordInfo';

async function createTask(id, payload) {
  if (state[id]?.taskId) {
    log(`  ${id}: already submitted (${state[id].taskId}), not resubmitting`);
    return state[id].taskId;
  }
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let j = {};
  try {
    j = JSON.parse(text);
  } catch {
    /* keep raw */
  }
  const taskId = j?.data?.taskId ?? null;
  if (!taskId) {
    log(`  ${id}: REFUSED http ${res.status} — ${text.slice(0, 600)}`);
    state[id] = { ...(state[id] || {}), error: text.slice(0, 600), at: Date.now() };
    saveState();
    return null;
  }
  state[id] = { taskId, model: payload.model, at: Date.now() };
  saveState();
  log(`  ${id}: submitted ${taskId} (${payload.model})`);
  return taskId;
}

function resultUrls(data) {
  const out = [];
  const push = (u) => {
    if (typeof u === 'string' && /^https?:/.test(u) && !out.includes(u)) out.push(u);
  };
  if (data?.resultJson) {
    try {
      const p = typeof data.resultJson === 'string' ? JSON.parse(data.resultJson) : data.resultJson;
      for (const k of ['resultUrls', 'result_urls', 'fullResultUrls', 'urls']) {
        if (Array.isArray(p?.[k])) p[k].forEach(push);
      }
      // `ai-music-api/generate` nests its takes: {code, data:[{audio_url, duration}]}
      if (Array.isArray(p?.data)) {
        for (const take of p.data) for (const k of ['audio_url', 'audioUrl', 'url']) push(take?.[k]);
      }
      if (p?.data && !Array.isArray(p.data)) {
        for (const k of ['audio_url', 'url', 'video_url']) push(p.data[k]);
      }
      for (const k of ['url', 'imageUrl', 'image_url', 'video_url', 'videoUrl', 'audio_url', 'audioUrl']) push(p?.[k]);
    } catch {
      /* ignore */
    }
  }
  for (const k of ['resultUrls', 'result_urls', 'urls']) if (Array.isArray(data?.[k])) data[k].forEach(push);
  for (const k of ['resultUrl', 'imageUrl', 'image_url', 'videoUrl', 'video_url', 'url', 'audioUrl']) push(data?.[k]);
  return out;
}

/**
 * kie reports a TTS overrun as the bare string `generate task timeout`, which
 * lib/agent/media-models.ts already classifies as transient (the second identical
 * request usually goes through). So a failed task is cleared and resubmitted, but
 * only up to `max` times — a permanent rejection must not loop and burn credits.
 */
function resetIfRetryable(id, max = 2) {
  const s = state[id];
  if (!s?.failed) return true;
  s.attempts = (s.attempts || 1) + 1;
  if (s.attempts > max) {
    log(`  ${id}: giving up after ${s.attempts - 1} attempts (${s.failed})`);
    saveState();
    return false;
  }
  log(`  ${id}: retrying after transient failure "${s.failed}" (attempt ${s.attempts})`);
  delete s.taskId;
  delete s.failed;
  delete s.urls;
  delete s.downloaded;
  saveState();
  return true;
}

async function pollOne(id, { tries = 200, ms = 6000 } = {}) {
  const s = state[id];
  if (!s?.taskId) return null;
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${INFO}?taskId=${s.taskId}`, { headers: { Authorization: `Bearer ${KEY}` } });
    const j = await res.json().catch(() => ({}));
    const data = j?.data;
    const raw = String(data?.state || data?.status || '').toLowerCase();
    if (['fail', 'failed', 'error'].includes(raw)) {
      log(`  ${id}: FAILED — ${data?.failMsg || data?.error || j?.msg || 'unknown'}`);
      state[id].failed = data?.failMsg || data?.error || 'failed';
      saveState();
      return null;
    }
    if (['success', 'succeeded', 'completed', 'done', 'finish'].includes(raw)) {
      const urls = resultUrls(data);
      if (!urls.length) {
        log(`  ${id}: success but no url in result`);
        return null;
      }
      return urls;
    }
    if (i % 5 === 0) log(`  ${id}: ${raw || 'waiting'} (${i})`);
    await new Promise((r) => setTimeout(r, ms));
  }
  log(`  ${id}: timed out polling`);
  return null;
}

async function downloadTo(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download ${res.status} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  return buf.length;
}

// ── R2 (the mascot has to be a public https URL before it can be a reference) ─────
async function uploadMascot() {
  const dest = path.join(PREP, 'mascot-url.txt');
  if (fs.existsSync(dest)) {
    const u = fs.readFileSync(dest, 'utf8').trim();
    if (u) {
      log(`mascot already uploaded: ${u}`);
      return u;
    }
  }
  const { S3Client, PutObjectCommand } = await import('@aws-sdk/client-s3');
  const bucket = env.R2_BUCKET_NAME;
  const r2 = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY },
  });
  const key = 'nobogent-ads/mascot/nobo-mascot.png';
  await r2.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: fs.readFileSync(MASCOT),
      ContentType: 'image/png',
    }),
  );
  const base = env.R2_PUBLIC_URL.replace(/\/$/, '');
  const candidates = [`${base}/${bucket}/${key}`, `${base}/${key}`];
  for (const url of candidates) {
    const head = await fetch(url, { method: 'HEAD' }).catch(() => null);
    if (head?.ok) {
      log(`mascot public at ${url}`);
      fs.writeFileSync(dest, url);
      return url;
    }
    log(`  not resolvable: ${url} (${head?.status ?? 'err'})`);
  }
  throw new Error('uploaded but no public URL resolves — check R2_PUBLIC_URL');
}

// ── the film's assets ─────────────────────────────────────────────────────────────
const CHARACTER =
  'Keep the character EXACTLY as in the reference image: a white glossy rounded dome robot head, ' +
  'a black glass visor face showing two glowing cyan crescent eyes and a thin cyan smile, two thin ' +
  'antennae with small white ball tips, white over-ear headphone cups, white gloved hands, and a ' +
  'black hoodie with a white letter N on the chest. Do not change his face, proportions or colours.';

const KIT =
  "a small Indian real-estate broker's office: laminate desk, a marble sample tile, a plastic chair, " +
  'a wall calendar, a desk fan, warm tungsten lamp light, evening.';

const NO_TEXT = 'Absolutely no text, no lettering, no logos, no signage and no writing anywhere in the image.';

const IMAGES = [
  {
    id: 'img-notebooks',
    kind: 't2i',
    ratio: '9:16',
    prompt:
      'Photorealistic vertical photograph. A thick stack of nine worn ruled exercise notebooks, ' +
      'different colours and thicknesses, piled on a laminate office desk in ' +
      KIT +
      ' Their covers are plain and unbranded, edges frayed, corners curled from use. Warm tungsten ' +
      'desk lamp from the left, dust motes in the light, shallow depth of field, 50mm, natural grain. ' +
      'No hands, no people. ' +
      NO_TEXT,
  },
  {
    id: 'img-page',
    kind: 't2i',
    ratio: '9:16',
    prompt:
      'Photorealistic vertical macro photograph. An open ruled notebook page shot top-down, filled with ' +
      'rows of dense blue-ink handwriting with most rows struck through by a single line and a few ' +
      'circled. Very shallow depth of field so the writing is an out-of-focus ink pattern rather than ' +
      'readable words. Warm lamp light from the left, visible paper fibre and tooth, a steel pen resting ' +
      'on the page. ' +
      NO_TEXT.replace('no writing anywhere in the image', 'no legible words'),
  },
  {
    id: 'img-nobo-slide',
    kind: 'i2i',
    ratio: '9:16',
    prompt:
      CHARACTER +
      ' Scene: he is seated behind a laminate desk in ' +
      KIT +
      ' He pushes an open silver laptop across the desk toward the camera with one white gloved hand, ' +
      'calm and slightly amused, looking toward the camera. Shot from across the desk at eye level, ' +
      '35mm, warm tungsten key light, the office softly out of focus behind him, a marble sample tile and ' +
      'a cup of chai on the desk. Photorealistic, shallow depth of field. ' +
      NO_TEXT,
  },
  {
    id: 'img-nobo-phone',
    kind: 'i2i',
    ratio: '9:16',
    prompt:
      CHARACTER +
      ' Scene: night in ' +
      KIT +
      ' A close three-quarter shot: he holds a phone to the side of his head next to a headphone cup, his ' +
      'other gloved hand resting on the desk, one antenna tip glowing softly. A single warm desk lamp ' +
      'lights him from the right, the rest of the office dark with a faint window glow behind. Focused and ' +
      'calm. Photorealistic, 85mm, shallow depth of field. ' +
      NO_TEXT,
  },
  {
    id: 'img-nobo-lookup',
    kind: 'i2i',
    ratio: '9:16',
    prompt:
      CHARACTER +
      ' Scene: chest-up at his desk in ' +
      KIT +
      ' He has just looked up from an open laptop, head tilted slightly, and his visor eyes have narrowed ' +
      'into a warm happy squint — two curved cyan arcs, slightly closed — while the smile curve glows a ' +
      'little brighter. Warm evening lamp light, office softly out of focus behind him. Photorealistic, ' +
      '50mm, shallow depth of field. ' +
      NO_TEXT,
  },
  {
    id: 'img-endcard',
    kind: 'i2i',
    ratio: '9:16',
    prompt:
      CHARACTER +
      ' Scene: a chest-up hero portrait against a clean, dark warm charcoal background with a soft ' +
      'vignette, visor smiling brightly, one antenna tip lit. Generous empty dark space above his head and ' +
      'below his shoulders for typography. Cinematic key light from the upper left with a subtle rim light ' +
      'on the dome. Photorealistic, 50mm. No props, no background detail. ' +
      NO_TEXT,
  },
];

const VIDEOS = [
  {
    id: 'v-page',
    from: 'img-page',
    seconds: 4,
    prompt:
      'Slow deliberate macro push to the right across the open notebook page. Faint paper flutter, dust ' +
      'motes drifting through warm lamp light, the ink rows sliding past. Camera drifts only, no zoom ' +
      'punch. No people, no hands. Completely silent: no speech, no music, no sound cues.',
  },
  {
    id: 'v-notebooks',
    from: 'img-notebooks',
    seconds: 4,
    prompt:
      'Slow continuous push-in on the stack of worn notebooks, warm lamp glow, dust motes rising, a very ' +
      'slight camera drift to the left. Nothing is picked up, no hands enter. Completely silent: no ' +
      'speech, no music, no sound cues.',
  },
  {
    id: 'v-slide',
    from: 'img-nobo-slide',
    seconds: 5,
    prompt:
      CHARACTER +
      ' He pushes the open laptop a little further across the desk toward the camera and settles his ' +
      'gloved hand on it, then lifts his head slightly toward the camera. Smooth continuous natural ' +
      'motion from the first frame, real micro-movements, one antenna tip blinks once. Camera locked off. ' +
      'Completely silent: no speech, no lip movement, no music.',
  },
  {
    id: 'v-phone',
    from: 'img-nobo-phone',
    seconds: 5,
    prompt:
      CHARACTER +
      ' He holds the phone to his head and nods once, slowly, then his gloved thumb taps the desk ' +
      'thoughtfully. The warm desk lamp flickers faintly. Smooth continuous natural motion, subtle head ' +
      'movement, antenna tip glowing. Camera locked off. Completely silent: no speech, no lip movement, ' +
      'no music.',
  },
  {
    id: 'v-lookup',
    from: 'img-nobo-lookup',
    seconds: 4,
    prompt:
      CHARACTER +
      ' He raises his head further from the laptop, tilts it a touch, and his visor eyes narrow into a ' +
      'warm happy squint that brightens, then he holds the look at the camera. Smooth continuous natural ' +
      'motion, blinking, real micro-expressions. Camera locked off. Completely silent: no speech, no lip ' +
      'movement, no music.',
  },
];

/**
 * One line per call, so each line's measured length is exact and a beat can be cut to it.
 * Speaker 1 is Nobo (bright, quick), Speaker 2 the broker (low, tired, slow).
 * `style` MUST stay '' — kie rejects a non-empty per-speaker style with HTTP 422.
 */
const LINES = [
  {
    id: 'vo-01-realtor-old',
    speaker: 'Speaker 2',
    voice: 'Algieba',
    pace: 'Slow',
    scene:
      'A tired middle-aged Indian real-estate broker in a small office in the evening, speaking slowly and ' +
      'flatly in Hinglish, close to the microphone, quiet room, no music, no reverb. Weary, a little bitter.',
    text: 'Yeh sab purana hai. Kisi ko yaad bhi nahi, kaun kaun hai.',
  },
  {
    id: 'vo-02-nobo-unsuni',
    speaker: 'Speaker 1',
    voice: 'Puck',
    pace: 'Natural',
    scene:
      'A warm, bright, quick-witted robot assistant in the same small Indian office, answering in confident, ' +
      'natural Hinglish. Close microphone, quiet room, no music, no reverb. Calm, kind, not smug.',
    text: 'Purana nahi. Unsuni hai.',
  },
  {
    id: 'vo-03-realtor-call',
    speaker: 'Speaker 2',
    voice: 'Algieba',
    pace: 'Natural',
    scene:
      'The same tired Indian broker, half-scoffing, half-curious, in Hinglish. Close microphone, quiet room, ' +
      'no music, no reverb.',
    text: 'Achha? Toh tu inko call karega?',
  },
  {
    id: 'vo-04-nobo-weeks',
    speaker: 'Speaker 1',
    voice: 'Puck',
    pace: 'Natural',
    scene:
      'The same warm robot assistant, answering plainly and without boasting, in natural Hinglish. Close ' +
      'microphone, quiet room, no music, no reverb.',
    text: 'Chhe hafte se. Roz. Har ek ki apni bhaasha mein.',
  },
  {
    id: 'vo-05-realtor-when',
    speaker: 'Speaker 2',
    voice: 'Algieba',
    pace: 'Slow',
    scene:
      'The same Indian broker, quieter now, genuinely taken aback, in Hinglish. Close microphone, quiet ' +
      'room, no music, no reverb.',
    text: 'Yeh kab hua?',
  },
  {
    id: 'vo-06-nobo-site',
    speaker: 'Speaker 1',
    voice: 'Puck',
    pace: 'Natural',
    scene:
      'The same warm robot assistant, gentle and matter-of-fact, in Hinglish. Close microphone, quiet ' +
      'room, no music, no reverb.',
    text: 'Jab aap site pe the.',
  },
  {
    id: 'vo-07-nobo-close',
    speaker: 'Speaker 1',
    voice: 'Puck',
    pace: 'Natural',
    scene:
      'The same warm robot assistant, closing the film with quiet confidence in Hinglish, a small smile ' +
      'in the voice. Close microphone, quiet room, no music, no reverb.',
    text: 'Aapka purana data. Naya pipeline.',
  },
];

const MUSIC = {
  id: 'music-bed',
  prompt:
    'Warm, sparse, intimate instrumental for a 30-second Indian advertising film: soft felt piano, warm ' +
    'upright bass, brushed shaker, a distant single tabla tap, and a low string pad entering halfway. ' +
    '72 BPM, melancholic at the start and quietly hopeful by the end. No vocals, no lead melody that ' +
    'fights dialogue, no hard drum groove, gentle resolve in the final bars.',
  duration: 40,
};

// ── phases ────────────────────────────────────────────────────────────────────────
async function referenceUrl() {
  if (doUpload || !fs.existsSync(path.join(PREP, 'mascot-url.txt'))) return uploadMascot();
  return fs.readFileSync(path.join(PREP, 'mascot-url.txt'), 'utf8').trim();
}

async function phaseImages() {
  log('— images —');
  const ref = await referenceUrl();
  for (const im of IMAGES) {
    const out = path.join(ASSETS, 'img', `${im.id}.png`);
    if (fs.existsSync(out)) {
      log(`  ${im.id}: done`);
      continue;
    }
    const model = im.kind === 'i2i' ? 'gpt-image-2-5-flare-image-to-image' : 'gpt-image-2-5-flare-text-to-image';
    const input = { prompt: im.prompt, aspect_ratio: im.ratio };
    if (im.kind === 'i2i') input.image_urls = [ref];
    await createTask(im.id, { model, input });
  }
}

async function phaseVideo() {
  log('— video —');
  for (const v of VIDEOS) {
    const out = path.join(ASSETS, 'video', `${v.id}.mp4`);
    if (fs.existsSync(out)) {
      log(`  ${v.id}: done`);
      continue;
    }
    if (!resetIfRetryable(v.id)) continue;
    // image-to-video needs the still on a public URL; use the local kie result url
    const imgUrls = (state[v.from]?.urls || [])[0];
    if (!imgUrls) {
      log(`  ${v.id}: SKIP — ${v.from} has no result url yet`);
      continue;
    }
    await createTask(v.id, {
      model: 'grok-imagine-video-1-5-preview',
      input: {
        prompt: v.prompt,
        aspect_ratio: '9:16',
        resolution: '1080p',
        duration: v.seconds,
        nsfw_checker: true,
        image_urls: [imgUrls],
      },
    });
  }
}

async function phaseVoice() {
  log('— voice —');
  for (const l of LINES) {
    const out = path.join(ASSETS, 'audio', `${l.id}.wav`);
    if (fs.existsSync(out)) {
      log(`  ${l.id}: done`);
      continue;
    }
    if (!resetIfRetryable(l.id)) continue;
    await createTask(l.id, {
      model: 'google/gemini-3-8-flash-tts',
      input: {
        speakers: [
          {
            speaker_id: l.speaker,
            voice_name: l.voice,
            audio_profile: '',
            style: '',
            pace: l.pace,
            accent: 'Neutral',
          },
        ],
        dialogue_turns: [{ speaker_id: l.speaker, text: l.text }],
        temperature: 1,
        scene: l.scene,
        sample_context: 'Natural Hinglish advertising dialogue recorded close-mic in a quiet room',
      },
    });
  }
}

async function phaseMusic() {
  log('— music —');
  const out = path.join(ASSETS, 'audio', 'music-bed.mp3');
  if (fs.existsSync(out)) return log('  done');
  await createTask(MUSIC.id, {
    model: 'ai-music-api/generate',
    // kie refuses `duration` unless customMode is on for V6_MINI (HTTP 422, live):
    // "duration is only supported when customMode is true and model is V5_5, V6, V6_WILD or V6_MINI"
    input: {
      model: 'V6_MINI',
      prompt: MUSIC.prompt,
      customMode: true,
      instrumental: true,
      title: 'Purana data, naya pipeline',
      duration: MUSIC.duration,
    },
  });
}

async function phasePoll() {
  log('— poll + download —');
  const jobs = [
    ...IMAGES.map((i) => ({ id: i.id, ext: 'png', dir: 'img' })),
    ...VIDEOS.map((v) => ({ id: v.id, ext: 'mp4', dir: 'video' })),
    ...LINES.map((l) => ({ id: l.id, ext: 'wav', dir: 'audio' })),
    { id: MUSIC.id, ext: 'mp3', dir: 'audio' },
  ];
  const pending = jobs.filter(
    (j) => !fs.existsSync(path.join(ASSETS, j.dir, `${j.id}.${j.ext}`)) && state[j.id]?.taskId && !state[j.id]?.downloaded,
  );
  log(`  ${pending.length} task(s) to collect (polled concurrently)`);
  // Poll in parallel: these are independent vendor tasks and serialising them would
  // make a 6-minute video clip wait behind an 8-second image.
  const collected = await Promise.all(
    pending.map(async (job) => ({ job, urls: await pollOne(job.id) })),
  );
  for (const { job, urls } of collected) {
    if (!urls) continue;
    state[job.id].urls = urls;
    saveState();
    const dest = path.join(ASSETS, job.dir, `${job.id}.${job.ext}`);
    const n = await downloadTo(urls[0], dest);
    state[job.id].downloaded = true;
    state[job.id].bytes = n;
    saveState();
    log(`  ${job.id}: saved ${(n / 1024 / 1024).toFixed(2)} MB -> ${path.basename(dest)}`);
  }
}

const run = async () => {
  if (!only || only === 'images') await phaseImages();
  if (!only || only === 'video') await phaseVideo();
  if (!only || only === 'voice') await phaseVoice();
  if (!only || only === 'music') await phaseMusic();
  if (!only || only === 'poll') await phasePoll();
  log('— state —');
  for (const [k, v] of Object.entries(state)) {
    log(`  ${k}: ${v.taskId || '-'} ${v.downloaded ? 'downloaded' : ''} ${v.failed ? 'FAILED ' + v.failed : ''}`);
  }
};

await run();
