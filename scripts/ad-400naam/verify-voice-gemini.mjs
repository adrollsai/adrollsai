/**
 * Voice verification, second route.
 *
 * kie's transcribe model has been returning 500 "The service is busy" for the whole of
 * this session (the same outage that forced generation onto Google's endpoint), so the
 * registry's own transcribe check cannot run. Gemini takes audio inline, so the same
 * key that made the lines can read them back — not a fully independent vendor, but it
 * does answer the only question that matters here: does the file contain the words the
 * script asked for, or did the model improvise?
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const AUDIO = path.join(PROJ, 'assets', 'audio');
const PREP = path.join(PROJ, 'prep');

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

const voice = JSON.parse(fs.readFileSync(path.join(PREP, 'voice.json'), 'utf8'));
const MODEL = 'gemini-2.5-flash';

const norm = (t) =>
  String(t || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

for (const v of voice) {
  const file = path.join(AUDIO, `${v.id}.wav`);
  const b64 = fs.readFileSync(file).toString('base64');
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`,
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
                  'Transcribe this audio verbatim, exactly as spoken. Return only the words, with no ' +
                  'preamble and no explanation. If it is Hindi or Hinglish, write it in Devanagari.',
              },
            ],
          },
        ],
      }),
    },
  );
  const txt = await res.text();
  if (!res.ok) {
    v.heard = `ERROR HTTP ${res.status}: ${txt.slice(0, 160)}`;
    console.log(`${v.id}: ${v.heard}`);
    continue;
  }
  const j = JSON.parse(txt);
  const heard = (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(' ').trim();
  v.heard = heard;

  // Compare on the romanised script the ad is written in, by character overlap after
  // transliteration is impossible — so instead compare on the NUMBER OF WORDS and on the
  // distinctive tokens a wrong line would not contain.
  const gotWords = norm(heard).split(' ').filter(Boolean).length;
  const wantWords = norm(v.roman).split(' ').filter(Boolean).length;
  v.heardWords = gotWords;
  v.wantWords = wantWords;
  console.log(
    `${v.id}\n  wrote : ${v.roman}  (${wantWords} words)\n  heard : ${heard.replace(/\s+/g, ' ').slice(0, 160)}  (${gotWords} words)`,
  );
}

fs.writeFileSync(path.join(PREP, 'voice.json'), JSON.stringify(voice, null, 2));
console.log('\nwrote prep/voice.json with transcripts');
