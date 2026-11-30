/**
 * Add the RESOLUTION question to the video intake — asked every time, priced, 480p by default.
 *
 * WHY IT BELONGS HERE
 * `intake.ts` already exists to ask the questions whose wrong answer costs money and cannot be
 * guessed ("does anyone speak on camera?"). Resolution is exactly that class of question and it was
 * missing: a film was generated end to end at 1080p because nobody asked, at 3.33× the price of the
 * same seconds at 480p.
 *
 * The prices are read from `lib/agent/video-plan.ts`, which reads them from the registry, so the
 * question cannot quote a figure the credit estimate does not charge.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent/lib/agent/tools/skills/video/intake.ts';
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

// ── import the priced choices ──────────────────────────────────────────────────────────
line(
  "export type SpeechMode =",
  [
    "import {",
    "  DEFAULT_VIDEO_RESOLUTION,",
    "  resolutionChoices,",
    "  resolutionQuestion,",
    "  type VideoResolution,",
    "} from '../../../video-plan';",
    '',
    'export type SpeechMode =',
  ].join('\n'),
  'import the priced resolution choices',
);

// ── the evidence carries the answer (or its absence) ───────────────────────────────────
line(
  '  aspect?: string;',
  [
    '  aspect?: string;',
    '  /**',
    '   * The resolution the owner chose. Absent means NOT YET ASKED — which is why the intake asks',
    '   * rather than defaulting silently: 1080p costs 3.33x the same seconds at 480p.',
    '   */',
    '  resolution?: VideoResolution;',
  ].join('\n'),
  'add resolution to the evidence',
);

// ── the result states the resolved default ─────────────────────────────────────────────
line(
  'export interface IntakeResult {',
  [
    'export interface IntakeResult {',
    '  /** What the film will render at if the owner says "you decide". 480p unless they chose. */',
    '  resolution: VideoResolution;',
  ].join('\n'),
  'add resolution to the result',
);

// ── ask it, with prices, right after the speech mode ──────────────────────────────────
line(
  '  if (mode === \'dialogue-clips\') {\n    questions.push({\n      id: \'speakers\',',
  [
    "  // Resolution is asked every time and priced inline. It is the single biggest cost lever in",
    "  // a video job (1080p is 3.33x 480p for the same seconds), so it cannot be defaulted in",
    "  // silence — but it also must not become an interrogation, hence one question with numbers.",
    "  if (!evidence.resolution) {",
    "    const estimateSeconds = evidence.targetSeconds ?? 60;",
    "    const options = resolutionChoices(estimateSeconds);",
    "    questions.push({",
    "      id: 'resolution',",
    "      question: resolutionQuestion(estimateSeconds),",
    "      why:",
    "        `A draft usually gets revised. ${DEFAULT_VIDEO_RESOLUTION} costs ` +",
    "        `${options[0]?.credits ?? 0} credits for ~${estimateSeconds}s of footage, 1080p costs ` +",
    "        `${options[options.length - 1]?.credits ?? 0}. Drafting at ${DEFAULT_VIDEO_RESOLUTION} and ` +",
    "        're-generating only the shots you keep is cheaper than generating every shot final and ' +",
    "        're-doing most of them.',",
    "      options: options.map((o) => `${o.label} — ${o.credits} credits (${o.useWhen})`),",
    "      fallback: `${DEFAULT_VIDEO_RESOLUTION} for a draft, 1080p for a film that ships as-is`,",
    "      mattersForCost: true,",
    "    });",
    "  }",
    '',
    "  if (mode === 'dialogue-clips') {",
    '    questions.push({',
    "      id: 'speakers',",
  ].join('\n'),
  'ask the resolution with prices',
);

// ── the skeleton already pins 480p per plate; state it once at the top too ────────────
line(
  "  const skeleton: Record<string, unknown> = {\n    version: 1,",
  [
    '  const resolution = evidence.resolution ?? DEFAULT_VIDEO_RESOLUTION;',
    '',
    '  const skeleton: Record<string, unknown> = {',
    '    version: 1,',
    '    resolution,',
  ].join('\n'),
  'the skeleton records the chosen resolution',
);

// ── return it ─────────────────────────────────────────────────────────────────────────
line(
  '  const { mode, reasoning } = decideSpeechMode(evidence);',
  [
    '  const { mode, reasoning } = decideSpeechMode(evidence);',
    '  const resolution = evidence.resolution ?? DEFAULT_VIDEO_RESOLUTION;',
  ].join('\n'),
  'resolve the default once',
);

fs.writeFileSync(P, t, 'utf8');
console.log(done.map((d) => `ok   ${d}`).join('\n'));
if (miss.length) console.log(miss.map((m) => `MISS ${m}`).join('\n'));
console.log(`\n${done.length} applied, ${miss.length} missed`);
