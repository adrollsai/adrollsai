/**
 * Finish the video-skill wiring using SINGLE-LINE replacements.
 *
 * The multi-line needles missed because the files are CRLF and the needles were LF. One-line
 * needles sidestep the whole problem and are also easier to review in a diff.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent/lib/agent/tools/skills/video/index.ts';
let t = fs.readFileSync(P, 'utf8');
const done = [];
const miss = [];

function line(from, to, note) {
  if (!t.includes(from)) {
    miss.push(note);
    return;
  }
  t = t.replace(from, to);
  done.push(note);
}

// a) use the ordered check
line(
  '        const coverage = dialogueCoverage(plate.line, heard);',
  [
    '        // The ORDERED check, not the bag-of-words one. dialogueCoverage() compares unordered',
    '        // word sets against a 0.4 floor, so a clip that dropped its OPENING still passes:',
    '        // "The AI that runs your entire real estate business" scores 0.82 against',
    '        // "Meet Nobo. The AI that runs your entire real estate business." — and the words it',
    '        // lost were the product name. verifySpokenLine checks the first and last word as',
    '        // ordered facts and says what to do next.',
    '        const lineCheck = verifySpokenLine(plate.line, heard);',
    '        const coverage = lineCheck.coverage;',
  ].join('\n'),
  'use verifySpokenLine',
);

// b) richer verify log
line(
  "        log('video.dialogue.verify', { plate: plate.id, coverage, heard: heard.slice(0, 400) });",
  [
    "        log('video.dialogue.verify', {",
    '          plate: plate.id,',
    '          coverage,',
    '          firstWordPresent: lineCheck.firstWordPresent,',
    '          lastWordPresent: lineCheck.lastWordPresent,',
    '          missingWords: lineCheck.missingWords.slice(0, 12),',
    '          heard: heard.slice(0, 400),',
    '        });',
  ].join('\n'),
  'log the first/last word flags',
);

// c) the decision is ok/fail, not coverage-vs-threshold
line('        if (coverage < DIALOGUE_MIN_COVERAGE) {', '        if (!lineCheck.ok) {', 'gate on lineCheck.ok');

// d) carry the reason into the mismatch record
line(
  '            line: plate.line,',
  '            line: plate.line,\n            reason: lineCheck.reason,',
  'record the reason',
);

// e) mark the superseded constant
line(
  'export const DIALOGUE_MIN_COVERAGE = 0.4;',
  [
    '// SUPERSEDED by verifySpokenLine (lib/agent/video-plan.ts): a 0.4 coverage floor is satisfied',
    '// by a clip that dropped its opening words entirely. Kept exported for older callers and',
    '// gates; do not add new uses.',
    'export const DIALOGUE_MIN_COVERAGE = 0.4;',
  ].join('\n'),
  'mark the constant superseded',
);

fs.writeFileSync(P, t, 'utf8');
console.log(done.map((d) => `ok   ${d}`).join('\n'));
if (miss.length) console.log(miss.map((m) => `MISS ${m}`).join('\n'));
console.log(`\n${done.length} applied, ${miss.length} missed`);
