/**
 * Wire the pipeline policy into the two skills that need it.
 *
 * 1. `video/index.ts` — the dialogue-plate check. The run currently gates on `DIALOGUE_MIN_COVERAGE`
 *    (0.4) against a bag-of-words `dialogueCoverage`, which passes a clip that dropped its OPENING
 *    words: "The AI that runs your entire real estate business" scores 0.82 against the full line,
 *    and the words it lost were "Meet Nobo". `verifySpokenLine` checks the first and last word as
 *    ordered facts and names the fix, so a truncated line is a reported mismatch rather than noise.
 *
 * 2. `intake.ts` — add the resolution question, priced from the registry, 480p by default.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const results = [];

function patch(file, from, to, note) {
  const p = `${ROOT}/${file}`;
  const t = fs.readFileSync(p, 'utf8');
  if (!t.includes(from)) {
    results.push(`MISS ${file}: ${note}`);
    return;
  }
  fs.writeFileSync(p, t.replace(from, to), 'utf8');
  results.push(`ok   ${file}: ${note}`);
}

// ── 1. the video skill imports the ordered check ────────────────────────────────────────
patch(
  'lib/agent/tools/skills/video/index.ts',
  `import { consoleLogger, type AgentLogger } from '../../../sandbox/log';`,
  `import { consoleLogger, type AgentLogger } from '../../../sandbox/log';
import { verifySpokenLine } from '../../../video-plan';`,
  'import verifySpokenLine',
);

// ── 2. the verification block uses it ──────────────────────────────────────────────────
patch(
  'lib/agent/tools/skills/video/index.ts',
  `        const heard = await deps.transcribe({ sandbox, path: raw, plate: plate.id });
        const coverage = dialogueCoverage(plate.line, heard);
        spoken[plate.id] = coverage;
        log('video.dialogue.verify', { plate: plate.id, coverage, heard: heard.slice(0, 400) });
        if (coverage < DIALOGUE_MIN_COVERAGE) {
          log('video.dialogue.mismatch', {
            plate: plate.id,
            coverage,
            line: plate.line,
            heard: heard.slice(0, 400),
            next: 'regenerate this plate with --only, or rewrite the line shorter',
          });
        }`,
  `        const heard = await deps.transcribe({ sandbox, path: raw, plate: plate.id });

        // The ORDERED check, not the bag-of-words one.
        //
        // dialogueCoverage() compares unordered word sets against a 0.4 floor, so a clip that
        // dropped its opening still passes: "The AI that runs your entire real estate business"
        // scores 0.82 against "Meet Nobo. The AI that runs your entire real estate business." —
        // and the two words it lost were the product's name. verifySpokenLine checks the first and
        // last word as ordered facts, keeps the coverage figure, and explains what to do next.
        const lineCheck = verifySpokenLine(plate.line, heard);
        spoken[plate.id] = lineCheck.coverage;
        log('video.dialogue.verify', {
          plate: plate.id,
          coverage: lineCheck.coverage,
          firstWordPresent: lineCheck.firstWordPresent,
          lastWordPresent: lineCheck.lastWordPresent,
          missingWords: lineCheck.missingWords.slice(0, 12),
          heard: heard.slice(0, 400),
        });
        if (!lineCheck.ok) {
          log('video.dialogue.mismatch', {
            plate: plate.id,
            coverage: lineCheck.coverage,
            line: plate.line,
            reason: lineCheck.reason,
            heard: heard.slice(0, 400),
            next: 'regenerate this plate with --only, or rewrite the line shorter',
          });
        }`,
  'use verifySpokenLine for the dialogue-plate decision',
);

// ── 3. mark the old threshold as superseded, keeping its export for older callers ──────
patch(
  'lib/agent/tools/skills/video/index.ts',
  '/** A line under this share of its words is treated as "the model improvised". */\nexport const DIALOGUE_MIN_COVERAGE = 0.4;',
  `/**
 * A line under this share of its words is treated as "the model improvised".
 *
 * SUPERSEDED by \`verifySpokenLine\` in lib/agent/video-plan.ts, which additionally requires the
 * FIRST and LAST word to be present: 0.4 coverage is satisfied by a clip that dropped its opening
 * words entirely. Kept exported so older callers and gates still compile; do not add new uses.
 */
export const DIALOGUE_MIN_COVERAGE = 0.4;`,
  'mark the old threshold as superseded',
);

console.log(results.join('\n'));
console.log(`\n${results.filter((r) => r.startsWith('ok')).length}/${results.length} applied`);
