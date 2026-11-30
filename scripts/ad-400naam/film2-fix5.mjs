/**
 * Give the six repeated fromTo() calls a stable baseline — exact-string version.
 *
 * The regex pass before this matched nothing because the authored formatting is multiline and
 * prettier-shaped; matching the literal text is the reliable way. Each of these is the SECOND
 * fromTo on an element that already has an earlier one, and GSAP lets the last-authored
 * from-values become the element's resting state, which is the bug class that flashed a band
 * across the previous film. `immediateRender:false` hands the baseline back to the first tween.
 * Every affected element also sits inside a timed clip, so the render does not change.
 */
import fs from 'node:fs';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';

const EDITS = [
  [
    'index.html',
    "tl.fromTo('#flash-mark', { opacity: 0.85 }, { opacity: 0, duration: 0.42, ease: 'power2.in' }, 1.12);",
    "tl.fromTo('#flash-mark', { opacity: 0.85 }, { opacity: 0, duration: 0.42, ease: 'power2.in', immediateRender: false }, 1.12);",
  ],
  [
    'index.html',
    "tl.fromTo('#tagline', { opacity: 1 }, { opacity: 0, duration: 0.5, ease: 'power2.in' }, 11.95);",
    "tl.fromTo('#tagline', { opacity: 1 }, { opacity: 0, duration: 0.5, ease: 'power2.in', immediateRender: false }, 11.95);",
  ],
  [
    'index.html',
    "tl.fromTo('#nobo-name', { opacity: 1 }, { opacity: 0, duration: 0.5, ease: 'power2.in' }, 11.95);",
    "tl.fromTo('#nobo-name', { opacity: 1 }, { opacity: 0, duration: 0.5, ease: 'power2.in', immediateRender: false }, 11.95);",
  ],
  [
    'index.html',
    "tl.fromTo('#question', { opacity: 1 }, { opacity: 0, duration: 0.45, ease: 'power2.in' }, 50.55);",
    "tl.fromTo('#question', { opacity: 1 }, { opacity: 0, duration: 0.45, ease: 'power2.in', immediateRender: false }, 50.55);",
  ],
  [
    'compositions/caps.html',
    "tl.fromTo('#merged', { scale: 1 }, { scale: 1.035, duration: 2.3, ease: 'sine.inOut' }, 5.7);",
    "tl.fromTo('#merged', { scale: 1 }, { scale: 1.035, duration: 2.3, ease: 'sine.inOut', immediateRender: false }, 5.7);",
  ],
  [
    'compositions/ceo.html',
    "tl.fromTo('#ceo-panel', { scale: 1 }, { scale: 1.028, duration: 5.0, ease: 'sine.inOut' }, 3.5);",
    "tl.fromTo('#ceo-panel', { scale: 1 }, { scale: 1.028, duration: 5.0, ease: 'sine.inOut', immediateRender: false }, 3.5);",
  ],
];

const cache = new Map();
let ok = 0;
for (const [file, from, to] of EDITS) {
  const p = `${PROJ}/${file}`;
  if (!cache.has(p)) cache.set(p, fs.readFileSync(p, 'utf8'));
  let t = cache.get(p);
  if (!t.includes(from)) {
    console.error(`MISS in ${file}: ${from.slice(0, 70)}`);
    continue;
  }
  t = t.replace(from, to);
  cache.set(p, t);
  ok += 1;
}
for (const [p, t] of cache) fs.writeFileSync(p, t, 'utf8');
console.log(`${ok}/${EDITS.length} edits applied`);
