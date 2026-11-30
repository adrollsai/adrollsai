/**
 * Transcribe the reference film so the new script can match its structure, pacing and
 * register rather than guessing from the pictures.
 *
 * Gemini takes audio inline, which keeps this to one request. The clip is 53 s, so it is
 * downmixed to 16 kHz mono first — the transcript does not improve above that and the
 * base64 payload stays small.
 */
import fs from 'node:fs';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const W = 'C:/Users/Adrolls/Desktop/Nobo Native App/refs-pzv';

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

const b64 = fs.readFileSync(`${W}/ref-16k.wav`).toString('base64');
console.log('audio base64 size:', (b64.length / 1024 / 1024).toFixed(1), 'MB');

const prompt =
  'You are analysing a 53-second product advert so its style can be reproduced. Do all of this:\n' +
  '1. Transcribe the voiceover verbatim, split into numbered beats, each with an approximate ' +
  'start time in seconds (mm:ss).\n' +
  '2. Describe the VOICE: apparent gender, age, accent, timbre, pace in words per second, ' +
  'energy, and whether it is one narrator or several.\n' +
  '3. Describe the MUSIC: instrumentation, tempo feel, energy arc.\n' +
  '4. If there are sound effects, name where they land.\n' +
  'Return plain text, no markdown tables.';

const res = await fetch(
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
  {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GK },
    body: JSON.stringify({
      contents: [
        { role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: b64 } }, { text: prompt }] },
      ],
    }),
  },
);
const txt = await res.text();
if (!res.ok) {
  console.error('HTTP', res.status, txt.slice(0, 800));
  process.exit(1);
}
const j = JSON.parse(txt);
const out = (j?.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('\n').trim();
fs.writeFileSync(`${W}/ref-transcript.txt`, out, 'utf8');
console.log('\n' + out);
