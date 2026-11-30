/**
 * Finish the index.html repair: cp1252 double-encoding left `Â·` where a middot belongs.
 * Standalone script on purpose — inline `node -e` through PowerShell mangles `$`, backticks
 * and `||` in the expression, which is the documented hazard in this repo.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/index.html';
let t = fs.readFileSync(P, 'utf8');

const middots = t.split('\u00c2\u00b7').length - 1;
t = t.split('\u00c2\u00b7').join('\u00b7');

fs.writeFileSync(P, t, 'utf8');

const residual = [...t.matchAll(/[\u00c0-\u00ff][\u0080-\u2122]/g)].map((m) => m[0]);
const checks = {
  'middots repaired': middots,
  'residual cp1252 sequences': residual.length ? residual : 'none',
  'hook starts at 0': /id="cap-hook"[^>]*data-start="0"/.test(t),
  'band starts at 0': /id="cap-band"[^>]*data-start="0"/.test(t),
  'no fade-in tween left': !t.includes("ease: 'sine.out' }, 0.35"),
  'vo06 duration 1.61': t.includes('data-duration="1.61"'),
  'root duration 30': t.includes('data-duration="30"'),
};
for (const [k, v] of Object.entries(checks)) console.log(`${k.padEnd(28)} ${v}`);
