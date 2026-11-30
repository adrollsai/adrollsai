/**
 * Build the logo resolve for the launch film.
 *
 * The approved sting (`nobogent-logo-sting/renders/nobogent-sting-16x9.mp4`) is a WHITE card.
 * Dropped into a near-black navy film it would be a flash grenade, and the reference film ends
 * on a glowing mark in the dark. But the sting's animation is the approved one and its dots sit
 * at their real positions in the shipped PNG, so rather than redraw it this keys the white card
 * out, keeps the animation frame for frame, and composites it onto the film's ground with a
 * bloom underneath.
 *
 * The wordmark is deliberately NOT taken from the sting: its wordmark is dark, and dark type is
 * invisible here. It is set separately from the transparent white wordmark already derived from
 * the real logo, so the type still matches the brand.
 *
 * Output: assets/brand/mark-reveal-dark.mp4 — 1920x1080, 2.10 s, silent (sound is composed in).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';
const STING = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-logo-sting/renders/nobogent-sting-16x9.mp4';
const OUT = path.join(PROJ, 'assets', 'brand', 'mark-reveal-dark.mp4');

const CUT = 2.10; // the wordmark starts typing at 2.15 s in the sting; stop before it
const GROUND = '0x05070F';
const SS = 0.0355; // #05070F

const filter = [
  // 1. the approved animation up to the point the mark is fully formed
  `[0:v]trim=0:${CUT},setpts=PTS-STARTPTS,fps=30[src]`,
  // 2. key the white card away, leaving the dots with alpha
  `[src]colorkey=0xFFFFFF:0.16:0.05,format=rgba,split[mark][forglow]`,
  // 3. a bloom made from the mark itself, so the glow is the brand's own colour
  `[forglow]gblur=sigma=16,colorchannelmixer=aa=0.75,split[g1][g1b]`,
  `[g1]gblur=sigma=34,colorchannelmixer=aa=0.55[g2]`,
  // 4. ground + bloom + mark
  `color=c=${GROUND}:s=1920x1080:d=${CUT}:r=30[bg]`,
  `[bg][g2]overlay=0:0[tmp1]`,
  `[tmp1][g1b]overlay=0:0[tmp2]`,
  `[tmp2][mark]overlay=0:0,format=yuv420p[v]`,
].join(';');

const r = spawnSync(
  'ffmpeg',
  ['-y', '-v', 'error', '-i', STING, '-filter_complex', filter, '-map', '[v]', '-an',
   '-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', '30', OUT],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
);
if (r.status !== 0) {
  console.error('ffmpeg failed:\n' + (r.stderr || '').slice(-2500));
  process.exit(1);
}
const p = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', OUT], {
  encoding: 'utf8',
});
console.log('mark-reveal-dark.mp4:', Number(p.stdout.trim()).toFixed(2), 's', fs.statSync(OUT).size, 'bytes');
