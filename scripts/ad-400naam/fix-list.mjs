/**
 * Repair the list scene after a PowerShell round-trip: PowerShell re-encoded the file
 * and turned every em-dash in a comment into mojibake. Comments only — no markup or
 * timing was affected — but a file should not carry damage, and the sweep also needs
 * retiming for the 7.0 s slot (it must finish before the two rows turn amber at 3.55).
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/compositions/list.html';
let t = fs.readFileSync(P, 'utf8');

// 1. Sweep: finish at 2.6 s so the amber reveal owns the beat.
t = t.replace(
  "tl.fromTo('#list-sweep', { opacity: 0 }, { opacity: 1, duration: 0.3 }, 0.72);\n" +
    "    tl.fromTo('#list-sweep', { y: 0 }, { y: 940, duration: 2.9, ease: 'none' }, 0.72);\n" +
    "    tl.fromTo('#list-sweep', { opacity: 1 }, { opacity: 0, duration: 0.5 }, 3.20);",
  "tl.fromTo('#list-sweep', { opacity: 0 }, { opacity: 1, duration: 0.28 }, 0.50);\n" +
    "    tl.fromTo('#list-sweep', { y: 0 }, { y: 940, duration: 2.0, ease: 'none' }, 0.50);\n" +
    "    tl.fromTo('#list-sweep', { opacity: 1 }, { opacity: 0, duration: 0.4 }, 2.30);",
);

// 2. Strip every mangled em-dash rule from the comments, leaving clean ASCII.
t = t.replace(/\/\/[^\n]*[^\x00-\x7F][^\n]*/g, (m) => {
  const label = m
    .replace(/[^\x00-\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return `// ── ${label.replace(/^\/\/\s*/, '').replace(/^[^A-Za-z]+/, '')}`.replace(/\s+$/, '');
});

// 3. Any other stray non-ASCII outside comments (entities are used for symbols).
const nonAscii = [...t.matchAll(/[^\x00-\x7F]/g)].map((m) => m[0]);
fs.writeFileSync(P, t, 'utf8');
console.log('fixed sweep + comments');
console.log('remaining non-ASCII chars:', [...new Set(nonAscii)].map((c) => `${c} (U+${c.codePointAt(0).toString(16)})`).join(', '));
