/**
 * Diagnostic: did the silence trim eat the last word of lines 4 and 6?
 *
 * The Gemini read-back of vo-04 came out as "...अपनी भाषा" (no "में") and vo-06 as
 * "जब आप साइट पे" (no "थे"). Both are short trailing words, and both lines were passed
 * through a two-stage silenceremove. Hindi without the final postposition or the past
 * tense is broken grammar, so this compares the RAW model output against the trimmed
 * file before we accept either reading.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const RAW = path.join(PROJ, 'prep', 'tts');
const AUDIO = path.join(PROJ, 'assets', 'audio');

const env = (() => {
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
})();
const GK = env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY;

const dur = (f) =>
  Number(
    execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], {
      encoding: 'utf8',
    }).trim(),
  );

async function heard(file) {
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
              {
                text:
                  'Transcribe this audio verbatim in Devanagari, including every final particle and ' +
                  'postposition. Return only the words.',
              },
            ],
          },
        ],
      }),
    },
  );
  const j = JSON.parse(await res.text());
  return (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(' ').trim();
}

for (const id of ['vo-04-nobo-weeks', 'vo-06-nobo-site']) {
  const raw = path.join(RAW, `${id}.raw.wav`);
  const trimmed = path.join(AUDIO, `${id}.wav`);
  console.log(`\n=== ${id} ===`);
  console.log(`raw     ${dur(raw).toFixed(2)}s -> ${await heard(raw)}`);
  console.log(`trimmed ${dur(trimmed).toFixed(2)}s -> ${await heard(trimmed)}`);
  console.log(`lost ${((dur(raw) - dur(trimmed)) * 1000).toFixed(0)} ms to the trim`);
}
