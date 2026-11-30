/**
 * Keep asking kie for the seven voice lines until they land.
 *
 * Live finding (this session): every google/gemini-3-8-flash-tts call — including the
 * app's own known-good minimal payload — returns failCode 524 "generate task timeout"
 * in ~7 s with 0 credits consumed. Both the primary and the registry's
 * gemini-2-5-pro-tts fallback do it, so it is upstream, not payload. Nothing is billed
 * for a 524, which is what makes an aggressive retry loop safe here.
 *
 * So: resubmit on a backoff, one line at a time, and exit as soon as all seven exist.
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const AUDIO = path.join(PROJ, 'assets', 'audio');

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
const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';
const INFO = 'https://api.kie.ai/api/v1/jobs/recordInfo';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const NOBO_SCENE = (extra) =>
  'A warm, bright, quick-witted robot assistant in a small Indian real-estate office in the evening, ' +
  'speaking confident natural Hinglish close to the microphone. Quiet room, no music, no reverb. ' +
  extra;

const BROKER_SCENE = (extra) =>
  'A tired middle-aged Indian real-estate broker in a small office in the evening, speaking flat Hinglish ' +
  'close to the microphone. Quiet room, no music, no reverb. ' +
  extra;

const LINES = [
  {
    id: 'vo-01-realtor-old',
    voice: 'Algieba',
    pace: 'Slow',
    scene: BROKER_SCENE('Weary, a little bitter. Slow, weighted delivery.'),
    text: 'Yeh sab purana hai. Kisi ko yaad bhi nahi, kaun kaun hai.',
  },
  {
    id: 'vo-02-nobo-unsuni',
    voice: 'Puck',
    pace: 'Natural',
    scene: NOBO_SCENE('Calm, kind, not smug. Quiet certainty.'),
    text: 'Purana nahi. Unsuni hai.',
  },
  {
    id: 'vo-03-realtor-call',
    voice: 'Algieba',
    pace: 'Natural',
    scene: BROKER_SCENE('Half-scoffing, half-curious, a challenge.'),
    text: 'Achha? Toh tu inko call karega?',
  },
  {
    id: 'vo-04-nobo-weeks',
    voice: 'Puck',
    pace: 'Natural',
    scene: NOBO_SCENE('Answering plainly, no boasting, matter of fact.'),
    text: 'Chhe hafte se. Roz. Har ek ki apni bhaasha mein.',
  },
  {
    id: 'vo-05-realtor-when',
    voice: 'Algieba',
    pace: 'Slow',
    scene: BROKER_SCENE('Quieter now, genuinely taken aback.'),
    text: 'Yeh kab hua?',
  },
  {
    id: 'vo-06-nobo-site',
    voice: 'Puck',
    pace: 'Natural',
    scene: NOBO_SCENE('Gentle and matter-of-fact, with warmth.'),
    text: 'Jab aap site pe the.',
  },
  {
    id: 'vo-07-nobo-close',
    voice: 'Puck',
    pace: 'Natural',
    scene: NOBO_SCENE('Closing the film with quiet confidence, a small smile in the voice.'),
    text: 'Aapka purana data. Naya pipeline.',
  },
];

const MODELS = ['google/gemini-3-8-flash-tts', 'google/gemini-2-5-pro-tts'];
const have = (id) => fs.existsSync(path.join(AUDIO, `${id}.wav`));
const missing = () => LINES.filter((l) => !have(l.id));

const submit = async (line, model) => {
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({
      model,
      input: {
        speakers: [
          {
            speaker_id: 'Speaker 1',
            voice_name: line.voice,
            audio_profile: '',
            style: '',
            pace: line.pace,
            accent: 'Neutral',
          },
        ],
        dialogue_turns: [{ speaker_id: 'Speaker 1', text: line.text }],
        temperature: 1,
        scene: line.scene,
        sample_context: 'Natural Hinglish advertising dialogue recorded close-mic in a quiet room',
      },
    }),
  });
  const j = JSON.parse(await res.text());
  return j?.data?.taskId ?? null;
};

const waitFor = async (taskId, tries = 30) => {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${INFO}?taskId=${taskId}`, { headers: { Authorization: `Bearer ${KEY}` } });
    const d = (await res.json())?.data || {};
    const state = String(d.state || '').toLowerCase();
    if (state === 'success') {
      const rj = JSON.parse(d.resultJson || '{}');
      const url = (rj.resultUrls || rj.result_urls || [])[0];
      return url || null;
    }
    if (state === 'fail') return { failed: `${d.failCode} ${d.failMsg}` };
    await new Promise((r) => setTimeout(r, 4000));
  }
  return null;
};

const ROUNDS = 40;
for (let round = 1; round <= ROUNDS; round++) {
  const todo = missing();
  if (!todo.length) break;
  log(`round ${round}: ${todo.length} line(s) still missing — ${todo.map((t) => t.id).join(', ')}`);
  // Try every missing line this round; whichever lands, lands.
  await Promise.all(
    todo.map(async (line) => {
      const model = MODELS[(round - 1) % MODELS.length];
      const id = await submit(line, model);
      if (!id) {
        log(`  ${line.id}: refused on ${model}`);
        return;
      }
      const out = await waitFor(id);
      if (typeof out === 'string' && out) {
        const buf = Buffer.from(await (await fetch(out)).arrayBuffer());
        fs.writeFileSync(path.join(AUDIO, `${line.id}.wav`), buf);
        log(`  ${line.id}: SAVED ${(buf.length / 1024).toFixed(0)} KB via ${model}`);
        return;
      }
      log(`  ${line.id}: ${out?.failed || 'no url'} on ${model}`);
    }),
  );
  if (missing().length) {
    log('  waiting 25 s before the next round');
    await new Promise((r) => setTimeout(r, 25000));
  }
}

log(`final: ${7 - missing().length}/7 voice lines on disk`);
if (missing().length) log('STILL MISSING: ' + missing().map((m) => m.id).join(', '));
