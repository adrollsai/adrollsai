/**
 * Measure and verify the nine voice performances.
 *
 * A dialogue plate's audio is as long as the clip, with air on both sides of the line, so the
 * raw wav is useless as a timeline unit. This finds the speech inside each one with
 * silencedetect, trims to it with a short pre/post roll, and then transcribes the result to
 * prove the model said the line and not something plausible.
 *
 * That check is not ceremony: on the previous film it caught a trim that had removed the
 * final word of a Hindi line. Here the risk is different but just as real — the model has 11
 * seconds to fill for a 24-word line, and if it improvised, every downstream timing is built
 * on nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';
const VO = path.join(PROJ, 'assets', 'vo');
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
const GK = env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY;

const LINES = [
  { id: 'L1', text: 'What if running your whole business felt as effortless as having an idea?' },
  { id: 'L2', text: 'Meet Nobo. The AI that runs your entire real estate business.' },
  { id: 'L3', text: 'No agencies. No telecaller shifts. No site visit left unfollowed. Nobo writes the ads, launches them, calls every lead, and books the visit.' },
  { id: 'L4', text: 'Your ads, your calling, your WhatsApp, your site visits, your CRM. One system. One voice. One bill.' },
  { id: 'L5', text: 'Ask. Approve. Watch.' },
  { id: 'L6', text: 'And every night, your CEO agent sends one page. What worked. What to cut. What to do tomorrow.' },
  { id: 'L7', text: 'So you go back to selling. Not managing.' },
  { id: 'L8', text: 'What will you close this month?' },
  { id: 'L9', text: 'Nobogent. Your whole business. One AI.' },
];

const PRE = 0.14;
const POST = 0.30;

function speechBounds(file) {
  const r = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-nostats', '-i', file, '-af', 'silencedetect=noise=-34dB:d=0.22', '-f', 'null', '-'],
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
  // first speech = end of the first silence (or 0 if the file opens loud)
  let first = ends.length ? ends[0] : 0;
  if (starts.length && starts[0] < 0.2) first = ends.length ? ends[0] : 0;
  // last speech = start of the final silence (or the file end)
  let last = total;
  if (starts.length) last = starts[starts.length - 1];
  if (last <= first) {
    first = 0;
    last = total;
  }
  return { first, last, total };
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

const out = [];
for (const l of LINES) {
  const src = path.join(VO, `${l.id}.wav`);
  if (!fs.existsSync(src)) {
    console.log(`${l.id}: missing`);
    continue;
  }
  const b = speechBounds(src);
  const from = Math.max(0, b.first - PRE);
  const to = Math.min(b.total, b.last + POST);
  const dur = Math.max(0.4, to - from);

  const tr = path.join(VO, `${l.id}-t.wav`);
  spawnSync('ffmpeg', [
    '-y', '-v', 'error', '-ss', from.toFixed(3), '-t', dur.toFixed(3), '-i', src,
    '-af', 'loudnorm=I=-17:TP=-2:LRA=9', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', tr,
  ]);

  const heard = await heardOf(tr);
  const want = new Set(norm(l.text).split(' ').filter(Boolean));
  const got = new Set(norm(heard).split(' ').filter(Boolean));
  let hit = 0;
  for (const w of want) if (got.has(w)) hit += 1;
  const coverage = Number((hit / Math.max(1, want.size)).toFixed(2));

  out.push({ id: l.id, start: 0, dur: Number(dur.toFixed(3)), file: `assets/vo/${l.id}-t.wav`, text: l.text, heard, coverage });
  console.log(`\n${l.id}  speech ${b.first.toFixed(2)}–${b.last.toFixed(2)} of ${b.total.toFixed(2)}s  trimmed ${dur.toFixed(2)}s  coverage ${coverage}`);
  console.log(`  want: ${l.text}`);
  console.log(`  heard: ${heard.replace(/\s+/g, ' ').slice(0, 220)}`);
}

fs.writeFileSync(path.join(PREP, 'lines.json'), JSON.stringify(out, null, 2));
const ok = out.filter((o) => o.coverage >= 0.8).length;
console.log(`\n${ok}/${out.length} lines at >=0.80 word coverage. Total speech ${out.reduce((s, o) => s + o.dur, 0).toFixed(2)}s`);
