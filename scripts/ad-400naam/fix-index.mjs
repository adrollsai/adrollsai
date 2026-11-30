/**
 * Repair index.html after a PowerShell round-trip, and apply two review fixes.
 *
 * PowerShell re-encoded the file, so every character outside ASCII came back as cp1252
 * mojibake: the box-drawing rules in the section comments, and — more importantly — the
 * rupee sign inside the composition-variable defaults, which is real content, not a
 * comment. Both are repaired by reversing the exact cp1252 sequences, not by stripping
 * non-ASCII (that would delete the ₹).
 *
 * Then the two review fixes:
 *   1. the hook caption now starts at 0, because frame 0 is the thumbnail on Meta;
 *   2. the scrim beneath it starts at 0 for the same reason.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/index.html';
let t = fs.readFileSync(P, 'utf8');

// cp1252 mojibake -> the character it was
const map = [
  ['\u00e2\u20ac\u201d', '\u2014'], // em dash
  ['\u00e2\u20ac\u201c', '\u2013'], // en dash
  ['\u00e2\u20ac\u2122', '\u2019'], // right single quote
  ['\u00e2\u20ac\u0153', '\u201c'], // left double quote
  ['\u00e2\u20ac\u009d', '\u201d'], // right double quote
  ['\u00e2\u201d\u20ac', '\u2500'], // box drawings light horizontal
  ['\u00e2\u201a\u00b9', '\u20b9'], // rupee
];
let fixes = 0;
for (const [bad, good] of map) {
  const n = t.split(bad).length - 1;
  if (n) {
    t = t.split(bad).join(good);
    fixes += n;
  }
}

// The hook must be on the first frame: it is the thumbnail.
t = t.replace(
  'data-start="0.35" data-duration="6.75" data-track-index="7"',
  'data-start="0" data-duration="7.1" data-track-index="7"',
);
t = t.replace(
  'id="cap-hook" class="cap clip" data-start="0.95" data-duration="2.1"',
  'id="cap-hook" class="cap clip" data-start="0" data-duration="3.05"',
);

// The scrim is now present from frame 0, so its fade-in tween is dead code.
t = t.replace(
  "      tl.fromTo('#cap-band', { opacity: 0 }, { opacity: 1, duration: 0.4, ease: 'sine.out' }, 0.35);\n",
  '',
);

fs.writeFileSync(P, t, 'utf8');

const still = [...t.matchAll(/[\u00c0-\u00ff][\u0080-\u2122]{1,2}/g)].map((m) => JSON.stringify(m[0]));
console.log(`repaired ${fixes} mojibake sequence(s)`);
console.log('hook start :', t.match(/id="cap-hook"[^>]*data-start="([\d.]+)"/)?.[1]);
console.log('band start :', t.match(/id="cap-band"[^>]*data-start="([\d.]+)"/)?.[1]);
console.log('fade-in gone:', !t.includes("ease: 'sine.out' }, 0.35"));
console.log('rupee ok   :', t.includes('\u20b9'));
console.log('residual suspicious sequences:', still.length ? still.slice(0, 5) : 'none');
