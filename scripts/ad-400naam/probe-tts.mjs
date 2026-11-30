/**
 * TTS bisect. The primary `google/gemini-3-8-flash-tts` returned failCode 524
 * ("generate task timeout", costTime 7 s, 0 credits) on 12 of 12 attempts, so this is
 * platform-side, not payload-side. lib/agent/media-models.ts already names the fallback
 * as "the safety net for 524s": google/gemini-2-5-pro-tts.
 *
 * Three probes, run side by side:
 *   A  the app's own known-good minimal call (control — is the service up at all?)
 *   B  my payload, unchanged, on the primary
 *   C  my payload on the pro fallback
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
const KEY = readEnv().KIE_API_KEY;

const TEXT = 'Yeh sab purana hai. Kisi ko yaad bhi nahi, kaun kaun hai.';
const SCENE =
  'A tired middle-aged Indian real-estate broker in a small office in the evening, speaking slowly ' +
  'and flatly in Hinglish, close to the microphone, quiet room, no music, no reverb. Weary, a little bitter.';

const probes = [
  {
    name: 'A control: Aoede + app default scene, primary',
    payload: {
      model: 'google/gemini-3-8-flash-tts',
      input: {
        speakers: [
          {
            speaker_id: 'Speaker 1',
            voice_name: 'Aoede',
            audio_profile: '',
            style: '',
            pace: 'Natural',
            accent: 'Neutral',
          },
        ],
        dialogue_turns: [{ speaker_id: 'Speaker 1', text: TEXT }],
        temperature: 1,
        scene:
          'A confident, polished Indian voiceover artist speaking fluent Indian English in a professional recording studio.',
        sample_context: 'High converting marketing video commercial',
      },
    },
  },
  {
    name: 'B my payload on primary (3.8 flash)',
    payload: {
      model: 'google/gemini-3-8-flash-tts',
      input: {
        speakers: [
          {
            speaker_id: 'Speaker 1',
            voice_name: 'Algieba',
            audio_profile: '',
            style: '',
            pace: 'Natural',
            accent: 'Neutral',
          },
        ],
        dialogue_turns: [{ speaker_id: 'Speaker 1', text: TEXT }],
        temperature: 1,
        scene: SCENE,
        sample_context: 'Natural Hinglish advertising dialogue recorded close-mic in a quiet room',
      },
    },
  },
  {
    name: 'C my payload on the pro fallback (2.5 pro)',
    payload: {
      model: 'google/gemini-2-5-pro-tts',
      input: {
        speakers: [
          {
            speaker_id: 'Speaker 1',
            voice_name: 'Algieba',
            audio_profile: '',
            style: '',
            pace: 'Natural',
            accent: 'Neutral',
          },
        ],
        dialogue_turns: [{ speaker_id: 'Speaker 1', text: TEXT }],
        temperature: 1,
        scene: SCENE,
        sample_context: 'Natural Hinglish advertising dialogue recorded close-mic in a quiet room',
      },
    },
  },
];

const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';
const INFO = 'https://api.kie.ai/api/v1/jobs/recordInfo';

const ids = [];
for (const p of probes) {
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(p.payload),
  });
  const j = JSON.parse(await res.text());
  const id = j?.data?.taskId ?? null;
  ids.push({ name: p.name, id, model: p.payload.model });
  console.log(`${p.name} -> ${id ?? 'REFUSED ' + JSON.stringify(j).slice(0, 200)}`);
}

await new Promise((r) => setTimeout(r, 12000));

for (let round = 0; round < 20; round++) {
  let done = true;
  for (const t of ids) {
    if (!t.id || t.final) continue;
    const res = await fetch(`${INFO}?taskId=${t.id}`, { headers: { Authorization: `Bearer ${KEY}` } });
    const j = await res.json();
    const d = j?.data || {};
    const state = String(d.state || '').toLowerCase();
    if (state === 'success') {
      const rj = JSON.parse(d.resultJson || '{}');
      const urls = rj.resultUrls || rj.result_urls || [];
      t.final = `SUCCESS ${urls[0] || JSON.stringify(rj).slice(0, 200)}`;
    } else if (state === 'fail') {
      t.final = `FAIL ${d.failCode} ${d.failMsg} (cost ${d.costTime}s, ${d.creditsConsumed} cr)`;
    } else {
      done = false;
    }
  }
  if (done) break;
  await new Promise((r) => setTimeout(r, 5000));
}

console.log('\n=== RESULTS ===');
for (const t of ids) console.log(`${t.name}\n   ${t.final || 'still running'}`);
