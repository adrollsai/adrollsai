/**
 * Re-generate the voice lines that came back truncated, and verify them properly.
 *
 * Measured fault (prep/lines.json): the plate for L2 delivered "The AI that runs your entire
 * real estate business." — no "Meet Nobo." L9 lost "Nobogent." L7 delivered only "not
 * managing" out of eight words. The pattern across 7 of 9 lines is the same: the model drops
 * the opening and starts late, and it gets worse the tighter the requested duration is
 * relative to the length of the line.
 *
 * Two changes, both aimed at that cause:
 *   1. Ask for much more duration than the line needs (the model takes up to 15 s) so the
 *      read never feels squeezed into the clip.
 *   2. Tell it explicitly to begin speaking in the first frame, rather than relying on it to
 *      find the start.
 *
 * Then re-measure: speech bounds, trimmed duration, and a transcript with word coverage.
 * A line only counts if its coverage clears 0.80.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';
const A = path.join(PROJ, 'assets');
const PREP = path.join(PROJ, 'prep');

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
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const STATE_PATH = path.join(PREP, 'state.json');
const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
const save = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

const NOBO =
  'The character is Nobo: a white glossy rounded dome robot head with a black glass visor face, ' +
  'glowing cyan crescent eyes and a thin cyan smile curve on the visor, two thin antennae ending in ' +
  'small white ball tips, white over-ear headphone cups, white gloved hands, and a black hoodie with ' +
  'a white letter N on the chest.';
const STUDIO =
  'Dark near-black navy studio, a soft violet-to-blue gradient glow behind him, rim light along the ' +
  'white dome, the cyan visor the only other light. Premium product-launch photography.';
const STARTER = 'in a rich, low, magnetic male voice, calm and assured, a premium film narrator';

// duration is now ~2.4x the spoken estimate, capped at the model's 15 s ceiling
const REDO = [
  { id: 'L2', still: 'still-wide', dur: 9, text: 'Meet Nobo. The AI that runs your entire real estate business.' },
  { id: 'L3', still: 'still-close', dur: 15, text: 'No agencies. No telecaller shifts. No site visit left unfollowed. Nobo writes the ads, launches them, calls every lead, and books the visit.' },
  { id: 'L4', still: 'still-wide', dur: 12, text: 'Your ads, your calling, your WhatsApp, your site visits, your CRM. One system. One voice. One bill.' },
  { id: 'L6', still: 'still-three-quarter', dur: 12, text: 'And every night, your CEO agent sends one page. What worked. What to cut. What to do tomorrow.' },
  { id: 'L7', still: 'still-wide', dur: 9, text: 'So you go back to selling. Not managing.' },
  { id: 'L8', still: 'still-close', dur: 8, text: 'What will you close this month?' },
  { id: 'L9', still: 'still-wide', dur: 8, text: 'Nobogent. Your whole business. One AI.' },
];

const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';
const INFO = 'https://api.kie.ai/api/v1/jobs/recordInfo';

async function submit(l) {
  const key = `${l.id}v2`;
  if (state[key]?.taskId && !state[key]?.failed) return state[key].taskId;
  const stillUrl = state[`${l.still}-url`]?.url;
  if (!stillUrl) throw new Error(`no published url for ${l.still}`);
  const prompt =
    '16:9 landscape shot. ' +
    NOBO +
    ' He is on camera, speaking straight to the audience with natural, confident head movement. ' +
    STUDIO +
    ' He begins speaking in the very first frame of the clip, with no pause before his first word. ' +
    'Continuous natural motion, no freeze, blinking, real micro-expressions. ' +
    `He says the whole line, and only this line, word for word, ${STARTER}, taking his time: "${l.text}" ` +
    'Recorded on a close microphone, clean room sound, no music, no other voices. ' +
    'No captions, no subtitles, no on-screen text, no watermark, no cuts, no scene change, no morphing.';
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KIE}` },
    body: JSON.stringify({
      model: 'grok-imagine-video-1-5-preview',
      input: {
        prompt,
        aspect_ratio: '16:9',
        resolution: '1080p',
        duration: l.dur,
        nsfw_checker: true,
        image_urls: [stillUrl],
      },
    }),
  });
  const j = JSON.parse(await res.text());
  const taskId = j?.data?.taskId ?? null;
  if (!taskId) {
    log(`${key}: REFUSED ${JSON.stringify(j).slice(0, 300)}`);
    return null;
  }
  state[key] = { taskId, at: Date.now() };
  save();
  log(`${key}: ${taskId} (${l.dur}s)`);
  return taskId;
}

async function poll(id) {
  for (let i = 0; i < 240; i++) {
    const r = await fetch(`${INFO}?taskId=${state[id].taskId}`, { headers: { Authorization: `Bearer ${KIE}` } });
    const d = (await r.json())?.data || {};
    const st = String(d.state || '').toLowerCase();
    if (['success', 'succeeded', 'completed', 'done', 'finish'].includes(st)) {
      const rj = JSON.parse(d.resultJson || '{}');
      const u = (rj.resultUrls || rj.result_urls || [])[0];
      return u || null;
    }
    if (['fail', 'failed', 'error'].includes(st)) {
      log(`${id}: FAIL ${d.failCode} ${d.failMsg}`);
      state[id].failed = `${d.failCode} ${d.failMsg}`;
      save();
      return null;
    }
    await new Promise((res) => setTimeout(res, 5000));
  }
  return null;
}

const norm = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

async function heardOf(file) {
  const b64 = fs.readFileSync(file).toString('base64');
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
              { text: 'Transcribe this audio verbatim. Return only the words spoken, no commentary.' },
            ],
          },
        ],
      }),
    },
  );
  const j = JSON.parse(await res.text());
  return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(' ').trim();
}

function bounds(file) {
  const r = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-34dB:d=0.20', '-f', 'null', '-'],
    { encoding: 'utf8' },
  );
  const s = r.stderr || '';
  const total = Number(
    spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], {
      encoding: 'utf8',
    }).stdout.trim(),
  );
  const starts = [...s.matchAll(/silence_start:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...s.matchAll(/silence_end:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  const first = ends.length && starts.length && starts[0] < 0.15 ? ends[0] : 0;
  const last = starts.length ? starts[starts.length - 1] : total;
  return last > first ? { first, last, total } : { first: 0, last: total, total };
}

// ── submit all ───────────────────────────────────────────────────────────────────
for (const l of REDO) await submit(l);

// ── collect, extract, measure ────────────────────────────────────────────────────
const lines = JSON.parse(fs.readFileSync(path.join(PREP, 'lines.json'), 'utf8'));
for (const l of REDO) {
  const key = `${l.id}v2`;
  const dest = path.join(A, 'video', `${l.id}.mp4`);
  if (!state[key]?.downloaded) {
    const u = await poll(key);
    if (!u) continue;
    const b = Buffer.from(await (await fetch(u)).arrayBuffer());
    fs.writeFileSync(dest, b);
    state[key].downloaded = true;
    save();
    log(`${key}: saved ${(b.length / 1024 / 1024).toFixed(1)} MB`);
  }

  const raw = path.join(A, 'vo', `${l.id}.wav`);
  spawnSync('ffmpeg', [
    '-y', '-v', 'error', '-i', dest,
    '-vn', '-af', 'highpass=f=85,afftdn=nf=-25,acompressor=threshold=-18dB:ratio=2.5:attack=8:release=180,loudnorm=I=-18:TP=-2:LRA=9',
    '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', raw,
  ]);
  const b = bounds(raw);
  const from = Math.max(0, b.first - 0.14);
  const to = Math.min(b.total, b.last + 0.30);
  const dur = Math.max(0.4, to - from);
  const tr = path.join(A, 'vo', `${l.id}-t.wav`);
  spawnSync('ffmpeg', [
    '-y', '-v', 'error', '-ss', from.toFixed(3), '-t', dur.toFixed(3), '-i', raw,
    '-af', 'loudnorm=I=-17:TP=-2:LRA=9', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', tr,
  ]);

  const heard = await heardOf(tr);
  const want = new Set(norm(l.text).split(' ').filter(Boolean));
  const got = new Set(norm(heard).split(' ').filter(Boolean));
  let hit = 0;
  for (const w of want) if (got.has(w)) hit += 1;
  const coverage = Number((hit / Math.max(1, want.size)).toFixed(2));

  const rec = lines.find((x) => x.id === l.id);
  if (rec) {
    rec.dur = Number(dur.toFixed(3));
    rec.heard = heard;
    rec.coverage = coverage;
  }
  log(`${l.id}: ${dur.toFixed(2)}s  coverage ${coverage}`);
  console.log(`   want : ${l.text}`);
  console.log(`   heard: ${heard.replace(/\s+/g, ' ').slice(0, 220)}`);
}

fs.writeFileSync(path.join(PREP, 'lines.json'), JSON.stringify(lines, null, 2));
console.log('\n— summary —');
for (const r of lines) console.log(`  ${r.id}  ${String(r.dur).padStart(6)}s  cov ${r.coverage}  ${r.coverage >= 0.8 ? 'OK' : 'WEAK'}`);
console.log('total speech', lines.reduce((s, r) => s + r.dur, 0).toFixed(2), 's');
