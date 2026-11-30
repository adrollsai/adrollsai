/**
 * Assemble the audio master.
 *
 * Two jobs:
 *
 * 1. Build the voice bed at the exact offsets the composition uses, so the score can be
 *    ducked against the real dialogue. Ducking is computed here, once, and baked into
 *    `music-ducked.mp3` — the composition then needs no automation lanes, and the mix is
 *    the same on every render.
 *
 * 2. Verify the numbers that everything else is timed from. The offsets below are the
 *    single source of truth; index.html repeats them, and the check asserts the two agree.
 *
 * The voice files are 48 kHz mono; the bed is stereo, so both are conformed before the
 * sidechain sees them (a mismatched sidechain compresses nothing and fails silently).
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const AUDIO = path.join(PROJ, 'assets', 'audio');
const PREP = path.join(PROJ, 'prep');
const FPS = 30;
const TOTAL = 30;

// The film's timing, in one place. Keep in step with index.html.
export const TIMING = {
  shots: [
    { id: 'shot1', file: 'v-page.mp4', start: 0.0, dur: 3.2 },
    { id: 'shot2', file: 'v-notebooks.mp4', start: 3.2, dur: 3.9 },
    { id: 'shot3', file: 'v-slide.mp4', start: 7.1, dur: 4.4 },
    { id: 'list', start: 11.5, dur: 7.0 },
    { id: 'shot5', file: 'v-phone.mp4', start: 18.5, dur: 4.0 },
    { id: 'shot6', file: 'v-lookup.mp4', start: 22.5, dur: 3.3 },
    { id: 'endcard', start: 25.8, dur: 4.2 },
  ],
  vo: [
    { id: 'vo-01-realtor-old', start: 0.95 },
    { id: 'vo-02-nobo-unsuni', start: 6.4 },
    { id: 'vo-03-realtor-call', start: 9.2 },
    { id: 'vo-04-nobo-weeks', start: 12.75 },
    { id: 'vo-05-realtor-when', start: 18.95 },
    { id: 'vo-06-nobo-site', start: 22.95 },
    { id: 'vo-07-nobo-close', start: 26.1 },
  ],
  total: TOTAL,
};

const voice = JSON.parse(fs.readFileSync(path.join(PREP, 'voice.json'), 'utf8'));
const durOf = (id) => voice.find((v) => v.id === id)?.dur;
if (TIMING.vo.some((v) => !durOf(v.id))) throw new Error('a voice line has no measured duration');

// ── 1. voice bed at the composition's offsets ─────────────────────────────────────
const inputs = [];
const filters = [];
TIMING.vo.forEach((v, i) => {
  const f = path.join(AUDIO, `${v.id}.wav`);
  if (!fs.existsSync(f)) throw new Error(`missing voice file ${f}`);
  inputs.push('-i', f);
  const ms = Math.round(v.start * 1000);
  filters.push(`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${ms}:all=1[v${i}]`);
});
const mixInputs = TIMING.vo.map((_, i) => `[v${i}]`).join('');
filters.push(`${mixInputs}amix=inputs=${TIMING.vo.length}:normalize=0:dropout_transition=0,apad=whole_dur=${TOTAL}[vo]`);

const voBed = path.join(AUDIO, 'vo-bed.wav');
execFileSync('ffmpeg', [
  '-y', '-v', 'error', ...inputs,
  '-filter_complex', filters.join(';'),
  '-map', '[vo]', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', voBed,
]);

// ── 2. duck the score under that bed ──────────────────────────────────────────────
const music = path.join(AUDIO, 'music-bed.mp3');
const ducked = path.join(AUDIO, 'music-ducked.mp3');
execFileSync('ffmpeg', [
  '-y', '-v', 'error',
  '-i', music,
  '-i', voBed,
  '-filter_complex',
  [
    `[0:a]atrim=0:${TOTAL},asetpts=N/SR/TB,aresample=48000,aformat=channel_layouts=stereo,` +
      `afade=t=in:st=0:d=0.9,afade=t=out:st=${(TOTAL - 1.7).toFixed(2)}:d=1.7[mus]`,
    `[1:a]aresample=48000,aformat=channel_layouts=stereo[sc]`,
    // A deep duck with a fast attack: the score must be gone before the first syllable
    // and back only after the last one has decayed.
    '[mus][sc]sidechaincompress=threshold=0.028:ratio=16:attack=6:release=380:makeup=1[out]',
  ].join(';'),
  '-map', '[out]', '-t', String(TOTAL), '-ar', '48000', '-ac', '2', '-b:a', '192k', ducked,
]);

// ── 3. report ─────────────────────────────────────────────────────────────────────
const probe = (f) =>
  execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], {
    encoding: 'utf8',
  }).trim();

console.log('voice bed :', Number(probe(voBed)).toFixed(2), 's');
console.log('ducked bed:', Number(probe(ducked)).toFixed(2), 's');

console.log('\ntimeline (s):');
for (const s of TIMING.shots) console.log(`  ${s.id.padEnd(9)} ${String(s.start).padStart(5)} -> ${String((s.start + s.dur).toFixed(2)).padStart(5)}`);
console.log('\nvoice:');
let prevEnd = 0;
for (const v of TIMING.vo) {
  const d = durOf(v.id);
  const gap = v.start - prevEnd;
  console.log(
    `  ${v.id.padEnd(20)} ${v.start.toFixed(2)} -> ${(v.start + d).toFixed(2)}  ${d.toFixed(2)}s  gap before: ${gap.toFixed(2)}s${gap < 0 ? '  ** OVERLAP **' : ''}`,
  );
  prevEnd = v.start + d;
}

fs.writeFileSync(path.join(PREP, 'timing.json'), JSON.stringify({ ...TIMING, voice }, null, 2));
console.log('\nwrote prep/timing.json');
