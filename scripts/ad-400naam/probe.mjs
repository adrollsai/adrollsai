/**
 * Probe: what payload does gpt-image-2-5-flare actually accept on kie.ai?
 *
 * We have the model ids in lib/agent/media-models.ts but no in-repo example of the
 * input shape for the Flare image models (the image skill builds it in a route we
 * are not running here). So probe one variant at a time and print kie's own message,
 * which names the parameter it wanted.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';

function readEnv() {
  const txt = fs.readFileSync(path.join(ROOT, '.env.local'), 'utf8');
  const out = {};
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^['"]/.test(v)) {
      // quoted values: strip the outer quotes, keep the inside as-is
      const q = v[0];
      if (v.endsWith(q) && v.length > 1) v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

const env = readEnv();
const KEY = env.KIE_API_KEY;
if (!KEY) throw new Error('no KIE_API_KEY');
console.log('KIE_API_KEY set:', KEY.length, 'chars');

const CREATE = 'https://api.kie.ai/api/v1/jobs/createTask';

async function tryTask(label, payload) {
  const res = await fetch(CREATE, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  console.log(`\n=== ${label} ===`);
  console.log('model:', payload.model);
  console.log('HTTP', res.status);
  console.log(text.slice(0, 900));
  try {
    const j = JSON.parse(text);
    return j?.data?.taskId ?? null;
  } catch {
    return null;
  }
}

const prompt = 'A thick stack of worn ruled notebooks on a laminate office desk in a small Indian real estate office, warm evening light, shallow depth of field, photorealistic, 9:16 vertical';

const a = await tryTask('flare t2i — aspect_ratio', {
  model: 'gpt-image-2-5-flare-text-to-image',
  input: { prompt, aspect_ratio: '9:16' },
});

const b = await tryTask('flare t2i — no ratio', {
  model: 'gpt-image-2-5-flare-text-to-image',
  input: { prompt },
});

console.log('\ntaskIds:', { a, b });
fs.writeFileSync(
  path.join(ROOT, 'scripts', 'ad-400naam', 'probe-result.json'),
  JSON.stringify({ a, b }, null, 2),
);
