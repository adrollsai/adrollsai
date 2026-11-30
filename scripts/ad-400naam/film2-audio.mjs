/**
 * Sound: synthesise the six effects the reference film's soundtrack implies, then duck the
 * score under the nine voice lines.
 *
 * The effects are generated rather than sampled so they are dry, mono-to-stereo, tuned to this
 * film, and identical on every machine. The duck is computed against a voice bed built at the
 * film's own line offsets, so it breathes with the dialogue instead of sitting at a fixed level
 * under it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';
const A = path.join(PROJ, 'assets');
const SFX = path.join(A, 'sfx');
const VO = path.join(A, 'vo');
fs.mkdirSync(SFX, { recursive: true });

const ff = (args) => {
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error('ffmpeg: ' + (r.stderr || '').slice(-1200));
};

const timing = JSON.parse(fs.readFileSync(path.join(PROJ, 'prep', 'timing.json'), 'utf8'));

function tone(name, expr, dur, filters = '') {
  const out = path.join(SFX, name);
  if (fs.existsSync(out)) return;
  ff([
    '-y', '-v', 'error', '-f', 'lavfi', '-i', `aevalsrc=${expr}:d=${dur}:s=48000`,
    '-af', `aformat=channel_layouts=mono${filters ? ',' + filters : ''}`,
    '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', out,
  ]);
  console.log(name, fs.statSync(out).size, 'bytes');
}

function noise(name, dur, filters) {
  const out = path.join(SFX, name);
  if (fs.existsSync(out)) return;
  ff([
    '-y', '-v', 'error', '-f', 'lavfi', '-i', `anoisesrc=d=${dur}:c=white:r=48000:a=0.8`,
    '-af', `${filters},aformat=channel_layouts=mono`,
    '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', out,
  ]);
  console.log(name, fs.statSync(out).size, 'bytes');
}

// 1. the opening glitch: gated static, two bursts, gone
noise('glitch.wav', 0.7,
  'highpass=f=1400,lowpass=f=7200,tremolo=f=34:d=0.95,afade=t=in:st=0:d=0.02,afade=t=out:st=0.34:d=0.34:curve=exp,volume=-13dB');

// 2. an ethereal ascending chime, the reference's sparkle
tone('chime.wav',
  '0.42*sin(2*PI*(880+620*t)*t)*exp(-t*1.5)+0.24*sin(2*PI*(1760+700*t)*t)*exp(-t*2.2)+0.12*sin(2*PI*3520*t)*exp(-t*3.4)',
  1.6, 'highpass=f=420,volume=-8dB');

// 3. a short bright ping
tone('ping.wav', '0.5*sin(2*PI*2350*t)*exp(-t*22)+0.2*sin(2*PI*4700*t)*exp(-t*30)', 0.6,
  'highpass=f=700,volume=-12dB');

// 4. a UI click: a click, not a beep
noise('click.wav', 0.06, 'highpass=f=2200,lowpass=f=9000,afade=t=out:st=0.012:d=0.045:curve=exp,volume=-8dB');

// 5. a whoosh for scene changes
noise('whoosh.wav', 0.7,
  'highpass=f=500,lowpass=f=5200,afade=t=in:st=0:d=0.30:curve=exp,afade=t=out:st=0.34:d=0.34:curve=exp,volume=-12dB');

// 6. the riser into the logo resolve
noise('riser.wav', 1.6,
  'highpass=f=900,lowpass=f=4800,afade=t=in:st=0:d=1.45:curve=exp,afade=t=out:st=1.5:d=0.1,volume=-14dB');

// ── the voice bed, at the film's own offsets ─────────────────────────────────────
const inputs = [];
const filters = [];
timing.lines.forEach((l, i) => {
  inputs.push('-i', path.join(VO, `${l.id}-p.wav`));
  filters.push(`[${i}:a]aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(l.start * 1000)}:all=1[v${i}]`);
});
const mixIns = timing.lines.map((_, i) => `[v${i}]`).join('');
filters.push(`${mixIns}amix=inputs=${timing.lines.length}:normalize=0:dropout_transition=0,apad=whole_dur=${timing.total}[vo]`);
const bed = path.join(A, 'audio', 'vo-bed.wav');
ff(['-y', '-v', 'error', ...inputs, '-filter_complex', filters.join(';'), '-map', '[vo]',
  '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', bed]);
console.log('voice bed built');

// ── duck the score under it ──────────────────────────────────────────────────────
const ducked = path.join(A, 'audio', 'score-ducked.mp3');
ff([
  '-y', '-v', 'error',
  '-i', path.join(A, 'audio', 'score.mp3'),
  '-i', bed,
  '-filter_complex',
  [
    `[0:a]atrim=0:${timing.total},asetpts=N/SR/TB,aresample=48000,aformat=channel_layouts=stereo[mus]`,
    `[1:a]aresample=48000,aformat=channel_layouts=stereo[sc]`,
    '[mus][sc]sidechaincompress=threshold=0.030:ratio=14:attack=8:release=420:makeup=1[out]',
  ].join(';'),
  '-map', '[out]', '-t', String(timing.total), '-ar', '48000', '-ac', '2', '-b:a', '192k', ducked,
]);
console.log('score ducked:', (fs.statSync(ducked).size / 1024 / 1024).toFixed(1), 'MB');
