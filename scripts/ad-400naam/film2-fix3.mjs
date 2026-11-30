/**
 * Fix the lint findings that are real, and report what is left.
 *
 * `check` passed with 0 warnings but `lint` reports 19. The bulk are the eight chaos cards:
 * they carry data-start/data-duration but not class="clip", so the runtime hides them
 * correctly while Studio and the linter cannot recognise them as clips. That is a genuine
 * editability defect, not a style preference.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film/compositions/chaos.html';
let t = fs.readFileSync(P, 'utf8');

let fixed = 0;
// "card dX" -> "card dX clip"
t = t.replace(/class="card (d[1-4])"/g, (m, d) => {
  fixed += 1;
  return `class="card ${d} clip"`;
});

fs.writeFileSync(P, t, 'utf8');
console.log(`chaos.html: added class="clip" to ${fixed} cards`);
