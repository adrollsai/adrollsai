/**
 * Master the render.
 *
 * HyperFrames' `check` reads the composition, not the file, so a render can pass with a mix
 * that is 15 dB too quiet and nobody notices until it plays on a phone. This measures the
 * delivered file, applies a LINEAR loudnorm pass (linear keeps the dynamic shape the
 * sidechain created instead of squashing it), copies the video stream untouched, then
 * re-measures the file on disk and fails if it did not land.
 *
 * Portable on purpose: spawnSync, no `sh -c`, because ffmpeg writes its loudness report to
 * stderr and on Windows there is no shell to merge the streams for us.
 *
 * Exit codes: 0 landed, 3 loudness missed, 4 video stream changed.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const IN = process.argv[2] || `${PROJ}/out/nobogent-400naam-raw.mp4`;
const OUT = process.argv[3] || `${PROJ}/out/nobogent-400naam-9x16.mp4`;

const TARGET_I = -16;
const TARGET_TP = -1.5;
const TARGET_LRA = 11;

function ff(args) {
  const r = spawnSync('ffmpeg', args, { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
  return {
    ok: r.status === 0,
    status: r.status,
    stdout: (r.stdout || Buffer.alloc(0)).toString('utf8'),
    stderr: (r.stderr || Buffer.alloc(0)).toString('utf8'),
  };
}

function probeJson(args) {
  const r = spawnSync('ffprobe', args, { encoding: 'utf8' });
  return JSON.parse(r.stdout);
}

function measureLoudness(file) {
  const r = ff([
    '-hide_banner', '-nostats', '-i', file,
    '-af', `loudnorm=I=${TARGET_I}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:print_format=json`,
    '-f', 'null', '-',
  ]);
  const m = r.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/s);
  if (!m) throw new Error(`no loudnorm report:\n${r.stderr.slice(-1500)}`);
  return JSON.parse(m[0]);
}

function ebur128(file) {
  const r = ff(['-hide_banner', '-nostats', '-i', file, '-af', 'ebur128=peak=true', '-f', 'null', '-']);
  const tail = r.stderr.slice(Math.max(0, r.stderr.lastIndexOf('Summary')));
  const I = Number((tail.match(/I:\s+(-?[\d.]+)\s+LUFS/) || [])[1]);
  const tp = Number((tail.match(/Peak:\s+(-?[\d.]+)\s+dBFS/) || [])[1]);
  return { I, tp };
}

function videoMd5(file) {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'md5', '-'], {
    encoding: 'utf8',
  });
  return r.stdout.trim();
}

const before = measureLoudness(IN);
console.log(`input  ${IN}`);
console.log(`  measured  I=${before.input_i} LUFS  TP=${before.input_tp} dBTP  LRA=${before.input_lra}`);

const vBefore = videoMd5(IN);

const m = ff([
  '-y', '-v', 'error',
  '-i', IN,
  '-af',
  `loudnorm=I=${TARGET_I}:TP=${TARGET_TP}:LRA=${TARGET_LRA}` +
    `:measured_I=${before.input_i}:measured_TP=${before.input_tp}` +
    `:measured_LRA=${before.input_lra}:measured_thresh=${before.input_thresh}` +
    `:offset=${before.target_offset}:linear=true`,
  '-c:v', 'copy',
  '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
  '-movflags', '+faststart',
  OUT,
]);
if (!m.ok) {
  console.error('ffmpeg failed:\n' + m.stderr.slice(-2000));
  process.exit(1);
}

const vAfter = videoMd5(OUT);
const after = ebur128(OUT);
const j = probeJson(['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', OUT]);
const v = j.streams.find((s) => s.codec_type === 'video') || {};
const a = j.streams.find((s) => s.codec_type === 'audio') || {};
const size = Number(j.format.size);

console.log(`\noutput ${OUT}`);
console.log(
  `  ${v.width}x${v.height}  ${v.r_frame_rate} fps  ${Number(j.format.duration).toFixed(2)}s  ` +
    `${(Number(j.format.bit_rate) / 1e6).toFixed(1)} Mbps  ${(size / 1024 / 1024).toFixed(1)} MB`,
);
console.log(`  video ${v.codec_name}  audio ${a.codec_name} ${a.channels}ch @${a.sample_rate}`);
console.log(`  loudness  I=${after.I} LUFS  TP=${after.tp} dBFS  (target ${TARGET_I} / ${TARGET_TP})`);
console.log(`  video stream md5 ${vBefore === vAfter ? 'UNCHANGED' : 'CHANGED'}`);

if (vBefore !== vAfter) {
  console.error('\nFAIL: the video stream changed in the master; it must be copied.');
  process.exit(4);
}
if (!Number.isFinite(after.I) || Math.abs(after.I - TARGET_I) > 1.0) {
  console.error(`\nFAIL: loudness is ${after.I} LUFS, more than 1 LU off target.`);
  process.exit(3);
}
console.log('\nOK: mastered and verified.');
