/**
 * Finish the ratio propagation.
 *
 * The first pass missed five edits because this repo's files use CRLF and my literals used LF, so
 * `includes()` was false for every multi-line needle. Match on lines joined by `\r?\n` instead of
 * on a hard-coded newline: the same script then works whichever ending the file happens to carry,
 * and it does not rewrite the file's endings as a side effect.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';

/** Build a CRLF/LF-agnostic regex from lines. */
function lines(...ls) {
  const escaped = ls.map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(escaped.join('\\r?\\n'));
}

const EDITS = [
  // ── prompt.ts: stop owning the list, import the owner ────────────────────────────────
  {
    file: 'lib/agent/tools/skills/image/prompt.ts',
    note: 'import the ratio owner instead of redefining the list',
    from: lines(
      '/** The aspect ratios this app actually offers for an image (see `components/agent/CreatePanel.tsx`). */',
      "export const IMAGE_ASPECT_RATIOS = ['3:4', '1:1', '9:16', '16:9'] as const;",
      '',
      'export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];',
      '',
      '/** How each offered ratio is described to the model. Pixels are what the provider returns. */',
      'export const FRAME_BY_RATIO: Readonly<Record<ImageAspectRatio, string>> = {',
      "  '3:4': 'a 3:4 portrait frame, 1024x1365 \u2014 the feed poster',",
      "  '1:1': 'a 1:1 square frame, 1024x1024 \u2014 the grid tile',",
      "  '9:16': 'a 9:16 vertical frame, 1024x1820 \u2014 the story and reel cover',",
      "  '16:9': 'a 16:9 landscape frame, 1456x816 \u2014 the link-ad banner',",
      '};',
    ),
    to: [
      'import {',
      '  FRAME_BY_RATIO as FRAME_SPECS,',
      '  OFFERED_IMAGE_RATIOS,',
      '  normaliseImageRatio,',
      '  type OfferedImageRatio,',
      "} from '../../../media-ratios';",
      '',
      '/**',
      ' * The aspect ratios this app offers for an image.',
      ' *',
      ' * Sourced from lib/agent/media-ratios.ts, which is the single owner. The ratio an operator',
      ' * picks is a SOCIAL requirement (4:5 is the feed unit) and the ratio the provider accepts is a',
      ' * different thing, so the two must not be described in two files.',
      ' */',
      'export const IMAGE_ASPECT_RATIOS = OFFERED_IMAGE_RATIOS;',
      '',
      'export type ImageAspectRatio = OfferedImageRatio;',
      '',
      '/** How each offered ratio is described to the model. The sentence names the ratio in words. */',
      'export const FRAME_BY_RATIO: Readonly<Record<ImageAspectRatio, string>> = {',
      "  '4:5': FRAME_SPECS['4:5'].sentence,",
      "  '1:1': FRAME_SPECS['1:1'].sentence,",
      "  '9:16': FRAME_SPECS['9:16'].sentence,",
      "  '16:9': FRAME_SPECS['16:9'].sentence,",
      '};',
    ].join('\n'),
  },

  // ── prompt.ts: the error text no longer describes the 3:4 workaround ─────────────────
  {
    file: 'lib/agent/tools/skills/image/prompt.ts',
    note: 'error text describes the new rule',
    from: lines(
      '        `Use one of: ${offered}. (4:5 is not a provider enum \u2014 ask for 3:4 and crop.)`,',
    ),
    to:
      '        `Use one of: ${offered}. (Every ratio is sent to the provider as "auto" with the ratio ` +\n' +
      '        `stated in the prompt \u2014 see lib/agent/media-ratios.ts.)`,',
  },

  // ── prompt.ts: frameFor coerces a legacy 3:4 instead of throwing ─────────────────────
  {
    file: 'lib/agent/tools/skills/image/prompt.ts',
    note: 'frameFor coerces legacy ratios',
    from: lines(
      '/** The frame sentence for one ratio. Throws for anything the app does not offer. */',
      'export function frameFor(ratio: string): string {',
      '  return FRAME_BY_RATIO[assertImageAspectRatio(ratio)];',
      '}',
    ),
    to: [
      '/**',
      ' * The frame sentence for one ratio.',
      ' *',
      ' * Coerces rather than throws: a saved row carrying the old `3:4` is a feed portrait and must',
      ' * keep rendering, so it resolves to 4:5. Validation of NEW input still happens in',
      ' * `assertImageAspectRatio`.',
      ' */',
      'export function frameFor(ratio: string): string {',
      '  return FRAME_BY_RATIO[normaliseImageRatio(ratio)];',
      '}',
    ].join('\n'),
  },

  // ── image/index.ts: the 3:4 note ────────────────────────────────────────────────────
  {
    file: 'lib/agent/tools/skills/image/index.ts',
    note: 'note describes the new behaviour',
    from: lines(
      "  if (aspectRatio === '3:4') {",
      "    notes.push('3:4 is the poster ratio; 4:5 is not a provider enum, so a 4:5 placement uses 3:4 and crops');",
    ),
    to: [
      "  if (aspectRatio === '4:5') {",
      "    notes.push('4:5 is the feed unit; it is sent to the provider as \"auto\" with the ratio stated in the prompt');",
    ].join('\n'),
  },

  // ── the gate that pins the offered set ──────────────────────────────────────────────
  {
    file: 'scripts/verify-image-skill.ts',
    note: 'gate pins the new offered set',
    from: lines(
      "    'the offered set is exactly 3:4, 1:1, 9:16, 16:9',",
      "    JSON.stringify([...IMAGE_ASPECT_RATIOS]) === JSON.stringify(['3:4', '1:1', '9:16', '16:9']),",
    ),
    to: [
      "    'the offered set is exactly 4:5, 1:1, 9:16, 16:9',",
      "    JSON.stringify([...IMAGE_ASPECT_RATIOS]) === JSON.stringify(['4:5', '1:1', '9:16', '16:9']),",
    ].join('\n'),
  },
];

let ok = 0;
for (const e of EDITS) {
  const p = `${ROOT}/${e.file}`;
  const t = fs.readFileSync(p, 'utf8');
  if (!e.from.test(t)) {
    console.log(`MISS ${e.file}: ${e.note}`);
    continue;
  }
  fs.writeFileSync(p, t.replace(e.from, e.to.replace(/\n/g, '\n')), 'utf8');
  console.log(`ok   ${e.file}: ${e.note}`);
  ok += 1;
}
console.log(`\n${ok}/${EDITS.length} applied`);
