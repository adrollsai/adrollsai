/**
 * What did this actually cost?
 *
 * Reads every task id this session created (both projects' state files plus the probes that
 * were never checkpointed), asks kie's recordInfo endpoint what each one consumed, and totals
 * by model. Then splits the spend into what reached the delivered films and what did not.
 *
 * kie reports `creditsConsumed` per task, so this is the vendor's own number, not my estimate.
 * Failed tasks (the 524 TTS outage) report 0 — those cost time, not credits.
 */
import fs from 'node:fs';
import path from 'node:path';

const APP = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const NP = 'C:/Users/Adrolls/Desktop/Nobo Native App';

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

// task id -> { project, label, purpose }
const tasks = new Map();

function addFromState(statePath, project, kindOf) {
  if (!fs.existsSync(statePath)) return;
  const s = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  for (const [id, v] of Object.entries(s)) {
    if (!v?.taskId) continue;
    tasks.set(v.taskId, { project, label: id, purpose: kindOf(id) });
  }
}

// --- project 1: the 16:9 "400 naam" ad
addFromState(`${NP}/nobogent-400naam/prep/state.json`, '400naam', (id) => {
  if (id.startsWith('img-')) return 'still';
  if (id.startsWith('v-')) return 'clip';
  if (id.startsWith('vo-')) return 'voice (TTS attempt)';
  if (id === 'music-bed') return 'score';
  return 'other';
});

// --- project 2: the launch film
addFromState(`${NP}/nobogent-launch-film/prep/state.json`, 'launch', (id) => {
  if (id.startsWith('still-')) return 'still';
  if (/^L\d+v2$/.test(id)) return 'clip (RE-DO, truncated line)';
  if (/^L\d$/.test(id)) return 'clip (speaking plate)';
  if (id.startsWith('b-')) return 'clip (b-roll)';
  if (id === 'score') return 'score';
  return 'other';
});

// --- probes and tests that were never checkpointed
const EXTRA = [
  ['fa4c4dd231a614bcf6ca2103c66168a4', '400naam', 'probe: flare t2i A', 'still (probe)'],
  ['ffbe31d59ed76070e3544eb1829007e5', '400naam', 'probe: flare t2i B', 'still (probe)'],
  ['b2106e07d3dfea0c75c9ec1c4b63dd98', '400naam', 'probe-tts A (control)', 'voice (TTS 524)'],
  ['28c70fbc65dbb059960f5f513643b314', '400naam', 'probe-tts B', 'voice (TTS 524)'],
  ['76bf0293851d40247e754302287400ea', '400naam', 'probe-tts C (fallback model)', 'voice (TTS 524)'],
  ['f5b7e15d959b37c5b2a11ca8f6e071e8', 'launch', 'voice-test still', 'still'],
  ['422ccceb44ffb9e9fcfad87444e95045', 'launch', 'dialogue-a (voice direction A)', 'clip (probe)'],
  ['8a72bbf2c58653feeae945d95fdcbef4', 'launch', 'dialogue-b (voice direction B)', 'clip (probe)'],
  ['cf9009bde9b35f3e4f868a65bd92eb6a', 'launch', 'dialogue-c (voice direction C)', 'clip (probe)'],
];
for (const [tid, project, label, purpose] of EXTRA) tasks.set(tid, { project, label, purpose });

const ids = [...tasks.keys()];
console.log(`querying ${ids.length} task records…`);

const rows = [];
const batches = [];
for (let i = 0; i < ids.length; i += 8) batches.push(ids.slice(i, i + 8));

for (const batch of batches) {
  const done = await Promise.all(
    batch.map(async (tid) => {
      try {
        const r = await fetch(`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${tid}`, {
          headers: { Authorization: `Bearer ${KIE}` },
        });
        const d = (await r.json())?.data || {};
        return {
          tid,
          ...tasks.get(tid),
          model: d.model || '(unknown)',
          state: String(d.state || '?').toLowerCase(),
          credits: Number(d.creditsConsumed ?? 0),
        };
      } catch (e) {
        return { tid, ...tasks.get(tid), model: '(query failed)', state: 'error', credits: 0 };
      }
    }),
  );
  rows.push(...done);
}

// ---- report ---------------------------------------------------------------------
const byModel = {};
for (const r of rows) {
  byModel[r.model] ??= { n: 0, credits: 0 };
  byModel[r.model].n += 1;
  byModel[r.model].credits += r.credits;
}

console.log('\n=== credits consumed, by model (kie\'s own number) ===');
for (const [m, v] of Object.entries(byModel).sort((a, b) => b[1].credits - a[1].credits)) {
  console.log(`  ${m.padEnd(36)} ${String(v.n).padStart(3)} task(s)  ${String(v.credits).padStart(8)} credits`);
}
const total = rows.reduce((s, r) => s + r.credits, 0);
console.log(`  ${'TOTAL'.padEnd(36)} ${String(rows.length).padStart(3)} task(s)  ${String(total).padStart(8)} credits`);

console.log('\n=== split by project ===');
for (const p of ['400naam', 'launch']) {
  const sub = rows.filter((r) => r.project === p);
  console.log(`  ${p.padEnd(10)} ${String(sub.length).padStart(3)} task(s)  ${String(sub.reduce((s, r) => s + r.credits, 0)).padStart(8)} credits`);
}

console.log('\n=== spend that produced nothing in a delivered film ===');
const WASTE = [
  'still (probe)',
  'voice (TTS 524)',
  'clip (probe)',
  'clip (RE-DO, truncated line)',
];
let wasted = 0;
for (const p of WASTE) {
  const sub = rows.filter((r) => r.purpose === p);
  if (!sub.length) continue;
  const c = sub.reduce((s, r) => s + r.credits, 0);
  wasted += c;
  console.log(`  ${p.padEnd(34)} ${String(sub.length).padStart(3)} task(s)  ${String(c).padStart(8)} credits`);
  for (const r of sub) console.log(`      ${r.label.padEnd(26)} ${r.state.padEnd(8)} ${String(r.credits).padStart(7)}`);
}

// the one b-roll clip that was generated and then dropped from the cut
const onePage = rows.find((r) => r.label === 'b-one-page');
if (onePage) {
  wasted += onePage.credits;
  console.log(`  ${'clip generated then dropped'.padEnd(34)}   1 task(s)  ${String(onePage.credits).padStart(8)} credits`);
  console.log(`      ${'b-one-page (replaced by b-glow)'.padEnd(26)} ${onePage.state.padEnd(8)} ${String(onePage.credits).padStart(7)}`);
}

console.log(`\n  ${'WASTED TOTAL'.padEnd(34)} ${' '.padStart(8)}  ${String(wasted).padStart(8)} credits`);
console.log(`\n  whole of project 1 (film rejected)  ${String(rows.filter((r) => r.project === '400naam').reduce((s, r) => s + r.credits, 0)).padStart(8)} credits`);
console.log(`  whole of project 2 (film rejected)  ${String(rows.filter((r) => r.project === 'launch').reduce((s, r) => s + r.credits, 0)).padStart(8)} credits`);

fs.writeFileSync(`${NP}/nobogent-launch-film/prep/credits.json`, JSON.stringify(rows, null, 2));
console.log('\nwrote prep/credits.json');
