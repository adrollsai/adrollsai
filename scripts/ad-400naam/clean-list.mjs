/**
 * Final pass on the list scene: strip every non-ASCII byte.
 *
 * A PowerShell round-trip re-encoded this file and left mojibake in two comments, and a
 * naive fix added more. Nothing in the file needs non-ASCII — the middots and bullets are
 * HTML entities — so the safe repair is to remove the whole class of problem rather than
 * patch individual characters.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/compositions/list.html';
let t = fs.readFileSync(P, 'utf8');

t = t.replace(/^\uFEFF/, '');
// Comment rules made only of box-drawing characters collapse to a plain marker.
t = t.replace(/^(\s*\/\/\s*)[^\x00-\x7F]+\s*$/gm, '$1---');
// Everywhere else, drop the character (there is no functional non-ASCII in this file).
t = t.replace(/[^\x00-\x7F]/g, '');

fs.writeFileSync(P, t, 'utf8');

const bad = [...t.matchAll(/[^\x00-\x7F]/g)];
const need = [
  'data-composition-id="list"',
  '#list-sweep',
  "window.__timelines['list']",
  'data-start="0.35"',
  'data-start="3.55"',
];
console.log('remaining non-ASCII:', bad.length);
console.log('bytes:', Buffer.byteLength(t));
for (const s of need) console.log(t.includes(s) ? 'ok   ' : 'MISS ', s);
