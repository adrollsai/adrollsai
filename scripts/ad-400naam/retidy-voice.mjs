/**
 * Re-tidy the voice files with a trim that cannot eat a word.
 *
 * What went wrong: the first tidy used a two-stage `silenceremove` with a -45 dB
 * threshold and kept only 100 ms of tail. vo-06 ("जब आप साइट पे थे") lost 266 ms and
 * came back as "जब आप साइट पे" — Hindi with the past tense removed. The measurement
 * caught it only because every line is transcribed back before it is used.
 *
 * Hindi and Hinglish end on short, quiet particles (में, थे, है) that sit close to the
 * noise floor, so:
 *   - only the LEADING air is removed;
 *   - the threshold drops to -55 dB and 220 ms of tail is kept;
 *   - loudness is normalised to -18 LUFS so the lines sit together in the mix.
 *
 * Durations are re-measured, and prep/voice.json is rewritten — the composition and the
 * mix both read their timings from it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam';
const RAW = path.join(PROJ, 'prep', 'tts');
const AUDIO = path.join(PROJ, 'assets', 'audio');

const probe = (f) =>
  Number(
    execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f], {
      encoding: 'utf8',
    }).trim(),
  );

const voice = JSON.parse(fs.readFileSync(path.join(PROJ, 'prep', 'voice.json'), 'utf8'));

for (const v of voice) {
  const raw = path.join(RAW, `${v.id}.raw.wav`);
  const out = path.join(AUDIO, `${v.id}.wav`);
  if (!fs.existsSync(raw)) {
    console.log(`${v.id}: no raw file, leaving as is`);
    continue;
  }
  const before = probe(out);
  execFileSync('ffmpeg', [
    '-y', '-v', 'error', '-i', raw,
    '-af',
    // Leading air only. No trailing silenceremove at all: that is what removed "थे".
    'silenceremove=start_periods=1:start_silence=0.09:start_threshold=-55dB,' +
      'loudnorm=I=-18:TP=-2:LRA=9',
    '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', out,
  ]);
  const after = probe(out);
  v.dur = Number(after.toFixed(6));
  console.log(`${v.id}: ${before.toFixed(2)}s -> ${after.toFixed(2)}s`);
}

fs.writeFileSync(path.join(PROJ, 'prep', 'voice.json'), JSON.stringify(voice, null, 2));
console.log('\nrewrote prep/voice.json');
console.log('total speech:', voice.reduce((s, v) => s + v.dur, 0).toFixed(2), 's');
