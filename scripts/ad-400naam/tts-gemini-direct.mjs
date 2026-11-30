/**
 * Voice fallback: Gemini TTS straight from Google, using the project's own
 * GEMINI_API_KEY, because kie's Gemini TTS endpoint is returning 524 on every call
 * (~7 s, 0 credits) for both the primary and its registry fallback.
 *
 * Same model family, same prebuilt voices (Puck, Algieba, ...), same job: a Hinglish
 * line with delivery direction. The response is raw 24 kHz PCM in base64, so it is
 * wrapped in a WAV header here.
 *
 * What the app's own prompt does — and what we keep — is that delivery direction is a
 * separate instruction to the model, never a per-speaker style string.
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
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
const KEY = env.GEMINI_API_KEY || env.GOOGLE_GENERATIVE_AI_API_KEY;
if (!KEY) throw new Error('no GEMINI_API_KEY');
console.log('key:', KEY.slice(0, 6) + '…', KEY.length, 'chars');

const MODEL = 'gemini-2.5-flash-preview-tts';
const URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

function wrapWav(pcm, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function speak({ text, voice, direction }) {
  const body = {
    contents: [
      {
        role: 'user',
        parts: [
          {
            text:
              `Read the following line aloud exactly as written, word for word, with no extra words. ` +
              `Delivery: ${direction}\n\nLINE: ${text}`,
          },
        ],
      },
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } },
      },
    },
    model: MODEL,
  };
  const res = await fetch(URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': KEY },
    body: JSON.stringify(body),
  });
  const txt = await res.text();
  if (!res.ok) return { error: `HTTP ${res.status}: ${txt.slice(0, 500)}` };
  let j;
  try {
    j = JSON.parse(txt);
  } catch {
    return { error: `unparseable: ${txt.slice(0, 300)}` };
  }
  const part = j?.candidates?.[0]?.content?.parts?.find((p) => p.inlineData || p.inline_data);
  const inline = part?.inlineData || part?.inline_data;
  if (!inline?.data) return { error: `no audio part: ${txt.slice(0, 400)}` };
  const pcm = Buffer.from(inline.data, 'base64');
  return { wav: wrapWav(pcm), mime: inline.mimeType || inline.mime_type };
}

const OUT = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/prep/tts-test';
fs.mkdirSync(OUT, { recursive: true });

const tests = [
  {
    name: 'puck-test',
    voice: 'Puck',
    direction:
      'A warm, bright, quick-witted robot assistant speaking confident natural Hinglish in a quiet ' +
      'office in the evening. Calm, kind, not smug. Close microphone, no music, no reverb.',
    text: 'Purana nahi. Unsuni hai.',
  },
  {
    name: 'algieba-test',
    voice: 'Algieba',
    direction:
      'A tired middle-aged Indian real-estate broker speaking flat Hinglish in a small office in the ' +
      'evening. Weary, a little bitter, slow and weighted. Close microphone, no music, no reverb.',
    text: 'Yeh sab purana hai. Kisi ko yaad bhi nahi, kaun kaun hai.',
  },
];

for (const t of tests) {
  const r = await speak(t);
  if (r.error) {
    console.log(`${t.name}: FAILED ${r.error}`);
    continue;
  }
  const f = path.join(OUT, `${t.name}.wav`);
  fs.writeFileSync(f, r.wav);
  console.log(`${t.name}: ${r.wav.length} bytes (${(r.wav.length / 48000).toFixed(2)}s) mime=${r.mime}`);
}
