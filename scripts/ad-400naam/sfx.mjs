/**
 * Nobogent "400 naam" — soundtrack effects, synthesised, not sampled.
 *
 * Why synthesise: every sound here has to sit under a Hinglish dialogue bed at -16 LUFS,
 * and a licence-free sample pack gives you a room and a reverb tail you then have to
 * fight. These are generated from ffmpeg expressions, so they are mono, dry, tuned to the
 * film, and reproducibly identical on every machine.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const OUT = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/assets/sfx';
fs.mkdirSync(OUT, { recursive: true });

const FF = 'ffmpeg';
const run = (args) => execFileSync(FF, args, { stdio: 'pipe' });

/** Write one expression-based tone to a 48 kHz mono wav. */
function tone(name, expr, dur, extraFilters = '') {
  const out = path.join(OUT, name);
  if (fs.existsSync(out)) {
    console.log(`${name}: exists`);
    return;
  }
  run([
    '-y', '-v', 'error',
    '-f', 'lavfi',
    '-i', `aevalsrc=${expr}:d=${dur}:s=48000`,
    '-af', `aformat=channel_layouts=mono${extraFilters ? ',' + extraFilters : ''}`,
    '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le',
    out,
  ]);
  console.log(`${name}: ${fs.statSync(out).size} bytes`);
}

/** Write one filtered-noise event to a 48 kHz mono wav. */
function noise(name, dur, filters) {
  const out = path.join(OUT, name);
  if (fs.existsSync(out)) {
    console.log(`${name}: exists`);
    return;
  }
  run([
    '-y', '-v', 'error',
    '-f', 'lavfi',
    '-i', `anoisesrc=d=${dur}:c=pink:r=48000:a=0.8`,
    '-af', `${filters},aformat=channel_layouts=mono`,
    '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le',
    out,
  ]);
  console.log(`${name}: ${fs.statSync(out).size} bytes`);
}

// 1. A single page turning: one soft mid-noise burst with a papery band.
noise('sfx-paper.wav', 0.55,
  'highpass=f=900,lowpass=f=6800,afade=t=in:st=0:d=0.06:curve=exp,afade=t=out:st=0.18:d=0.34:curve=exp,volume=-14dB');

// 2. A laptop set down on a laminate desk: a low wooden thump, no click.
tone('sfx-tap.wav', '0.85*sin(2*PI*132*t)*exp(-t*26)+0.22*sin(2*PI*264*t)*exp(-t*44)', 0.45,
  'highpass=f=70,volume=-3dB');

// 3. One contact row arriving: a tiny dry tick, almost subliminal under dialogue.
tone('sfx-tick.wav', '0.5*sin(2*PI*2100*t)*exp(-t*150)', 0.10, 'highpass=f=800,volume=-19dB');

// 4. Two rows turning amber: a warm sub drop, the only "good news" sound in the film.
tone('sfx-drop.wav', '0.9*sin(2*PI*(168*exp(-t*2.1))*t)*exp(-t*1.5)', 1.5,
  'lowpass=f=380,volume=-4dB');

// 5. Into the end card: a short airy riser, no shimmer, no bell.
noise('sfx-riser.wav', 1.6,
  'highpass=f=1100,lowpass=f=5200,afade=t=in:st=0:d=1.5:curve=exp,afade=t=out:st=1.5:d=0.1,volume=-17dB');

// 6. The list surface opening: one low air tone, so the cut to the UI is not silent.
tone('sfx-open.wav', '0.5*sin(2*PI*96*t)*exp(-t*3.2)+0.16*sin(2*PI*192*t)*exp(-t*6)', 1.0,
  'lowpass=f=900,volume=-9dB');

console.log('done');
