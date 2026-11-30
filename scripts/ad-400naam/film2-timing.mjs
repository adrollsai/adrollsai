/**
 * Pace the voice and pack the timeline.
 *
 * Measured problem: the nine lines total 66.1 s of speech for 108 words — 1.63 words/second,
 * where the reference narrator runs at ~2.8. The cause is mine: asking for generous clip
 * durations (to stop the model truncating the opening) also made it read slowly, and then
 * asking it to "take his time" made it slower still.
 *
 * Redoing the voice a third time would risk the truncation coming back, and the performance
 * itself is good. So this corrects only the speed, with `atempo` — pitch is preserved, and on
 * a read this deliberate, 1.28× sounds like a confident narrator rather than a fast one.
 *
 * Then it packs the nine lines into the film's spine with fixed gaps and writes timing.json,
 * which the composition and the audio bed both read. Nothing downstream is hand-typed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';
const VO = path.join(PROJ, 'assets', 'vo');
const PREP = path.join(PROJ, 'prep');

const TEMPO = 1.28;
const INTRO = 2.0; // mark flicker, before the first word
const GAP = 0.40; // between lines
const TAIL = 2.70; // logo resolve after the last word

const lines = JSON.parse(fs.readFileSync(path.join(PREP, 'lines.json'), 'utf8'));

const dur = (f) =>
  Number(
    spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], {
      encoding: 'utf8',
    }).stdout.trim(),
  );

for (const l of lines) {
  const src = path.join(VO, `${l.id}-t.wav`);
  const out = path.join(VO, `${l.id}-p.wav`);
  spawnSync('ffmpeg', [
    '-y', '-v', 'error', '-i', src,
    '-af', `atempo=${TEMPO},loudnorm=I=-17:TP=-2:LRA=8`,
    '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', out,
  ]);
  l.dur = Number(dur(out).toFixed(3));
  l.file = `assets/vo/${l.id}-p.wav`;
}

let t = INTRO;
for (const l of lines) {
  l.start = Number(t.toFixed(3));
  l.end = Number((t + l.dur).toFixed(3));
  t += l.dur + GAP;
}
const total = Number((lines[lines.length - 1].end + TAIL).toFixed(2));

const wps = lines.reduce((s, l) => s + l.text.split(/\s+/).length, 0) / lines.reduce((s, l) => s + l.dur, 0);

console.log('line   start    end    dur   words/s');
for (const l of lines) {
  console.log(
    `${l.id}  ${String(l.start).padStart(6)} ${String(l.end).padStart(6)} ${String(l.dur).padStart(6)}   ${(l.text.split(/\s+/).length / l.dur).toFixed(2)}`,
  );
}
console.log(`\nfilm length ${total}s   speech ${lines.reduce((s, l) => s + l.dur, 0).toFixed(2)}s   ${wps.toFixed(2)} words/s`);
console.log(`reference: 53.0s at ~2.8 words/s`);

// The beat sheet the composition is built from.
const beats = {
  intro: { start: 0, end: INTRO },
  chaos: { start: 0.0, end: lines[1].start },            // cards over L1
  reveal: { start: lines[1].start, end: lines[2].start }, // Nobo on camera, L2
  montage: { start: lines[2].start, end: lines[3].start },// L3
  caps: { start: lines[3].start, end: lines[4].start },   // L4 — five cards
  verbs: { start: lines[4].start, end: lines[5].start },  // L5 — ASK/APPROVE/WATCH
  ceo: { start: lines[5].start, end: lines[6].start },    // L6 — the page
  sell: { start: lines[6].start, end: lines[7].start },   // L7 — Nobo on camera
  close: { start: lines[7].start, end: lines[8].start },  // L8 — the question
  mark: { start: lines[8].start + lines[8].dur, end: total },
};

fs.writeFileSync(path.join(PREP, 'timing.json'), JSON.stringify({ total, tempo: TEMPO, lines, beats }, null, 2));
console.log('\nbeats:');
for (const [k, v] of Object.entries(beats)) {
  console.log(`  ${k.padEnd(8)} ${String(v.start.toFixed(2)).padStart(6)} → ${String(v.end.toFixed(2)).padStart(6)}  (${(v.end - v.start).toFixed(2)}s)`);
}
console.log('\nwrote prep/timing.json');
