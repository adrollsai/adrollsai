/**
 * Propagate the 4:5 + "auto with the ratio in the prompt" decision to every place that names an
 * image ratio, and re-pin the gate that asserts it.
 *
 * Touching all of these at once is the point: the reason the old 3:4 workaround never worked is
 * that it lived in three files and each one assumed another would finish the job. A ratio
 * constant that exists in five places is five chances to drift, which is exactly what
 * lib/agent/media-models.ts's own header warns about.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const edits = [];
const miss = [];

function edit(file, from, to, note) {
  const p = `${ROOT}/${file}`;
  const t = fs.readFileSync(p, 'utf8');
  if (!t.includes(from)) {
    miss.push(`${file}: ${note}`);
    return;
  }
  fs.writeFileSync(p, t.replace(from, to), 'utf8');
  edits.push(`${file}: ${note}`);
}

// ── A. the image skill's prompt builder now OWNS NOTHING; it re-exports one owner ──────────
edit(
  'lib/agent/tools/skills/image/prompt.ts',
  `/** The aspect ratios this app actually offers for an image (see \`components/agent/CreatePanel.tsx\`). */
export const IMAGE_ASPECT_RATIOS = ['3:4', '1:1', '9:16', '16:9'] as const;

export type ImageAspectRatio = (typeof IMAGE_ASPECT_RATIOS)[number];

/** How each offered ratio is described to the model. Pixels are what the provider returns. */
export const FRAME_BY_RATIO: Readonly<Record<ImageAspectRatio, string>> = {
  '3:4': 'a 3:4 portrait frame, 1024x1365 — the feed poster',
  '1:1': 'a 1:1 square frame, 1024x1024 — the grid tile',
  '9:16': 'a 9:16 vertical frame, 1024x1820 — the story and reel cover',
  '16:9': 'a 16:9 landscape frame, 1456x816 — the link-ad banner',
};`,
  `import {
  FRAME_BY_RATIO as FRAME_SPECS,
  OFFERED_IMAGE_RATIOS,
  normaliseImageRatio,
  type OfferedImageRatio,
} from '../../../media-ratios';

/**
 * The aspect ratios this app offers for an image.
 *
 * Sourced from lib/agent/media-ratios.ts, which is the single owner: the ratio an operator picks
 * is a social requirement (4:5 is the feed unit) and the ratio the provider accepts is a
 * different thing, so the two must not be described in two files.
 */
export const IMAGE_ASPECT_RATIOS = OFFERED_IMAGE_RATIOS;

export type ImageAspectRatio = OfferedImageRatio;

/** How each offered ratio is described to the model. The sentence names the ratio in words. */
export const FRAME_BY_RATIO: Readonly<Record<ImageAspectRatio, string>> = {
  '4:5': FRAME_SPECS['4:5'].sentence,
  '1:1': FRAME_SPECS['1:1'].sentence,
  '9:16': FRAME_SPECS['9:16'].sentence,
  '16:9': FRAME_SPECS['16:9'].sentence,
};`,
  'import the ratio owner instead of redefining the list',
);

// ── B. the error message no longer describes the 3:4 workaround ───────────────────────────
edit(
  'lib/agent/tools/skills/image/prompt.ts',
  `      \`Aspect ratio \${JSON.stringify(value)} is not one this app offers. \` +
        \`Use one of: \${offered}. (4:5 is not a provider enum — ask for 3:4 and crop.)\`,`,
  `      \`Aspect ratio \${JSON.stringify(value)} is not one this app offers. \` +
        \`Use one of: \${offered}. (Every ratio is sent to the provider as "auto" with the ratio \` +
        \`stated in the prompt — see lib/agent/media-ratios.ts.)\`,`,
  'error text describes the new rule',
);

// ── C. frameFor must tolerate a legacy stored 3:4 rather than throw ───────────────────────
edit(
  'lib/agent/tools/skills/image/prompt.ts',
  `/** The frame sentence for one ratio. Throws for anything the app does not offer. */
export function frameFor(ratio: string): string {
  return FRAME_BY_RATIO[assertImageAspectRatio(ratio)];
}`,
  `/**
 * The frame sentence for one ratio.
 *
 * Coerces rather than throws: a saved row carrying the old \`3:4\` is a feed portrait and must
 * keep rendering, so it resolves to 4:5. Validation for NEW input still happens in
 * \`assertImageAspectRatio\`.
 */
export function frameFor(ratio: string): string {
  return FRAME_BY_RATIO[normaliseImageRatio(ratio)];
}`,
  'frameFor coerces legacy ratios',
);

// ── D. the image skill's default ─────────────────────────────────────────────────────────
edit(
  'lib/agent/tools/skills/image/index.ts',
  `export const DEFAULT_ASPECT: ImageAspectRatio = '3:4';`,
  `export const DEFAULT_ASPECT: ImageAspectRatio = '4:5';`,
  'default aspect is 4:5',
);

edit(
  'lib/agent/tools/skills/image/index.ts',
  `  if (aspectRatio === '3:4') {
    notes.push('3:4 is the poster ratio; 4:5 is not a provider enum, so a 4:5 placement uses 3:4 and crops');`,
  `  if (aspectRatio === '4:5') {
    notes.push('4:5 is the feed unit; it is sent to the provider as "auto" with the ratio stated in the prompt');`,
  'note describes the new behaviour',
);

// ── E. the two pickers ───────────────────────────────────────────────────────────────────
edit(
  'components/agent/CreatePanel.tsx',
  `  image: ['9:16', '1:1', '16:9', '3:4'],`,
  `  image: ['4:5', '9:16', '1:1', '16:9'],`,
  'CreatePanel offers 4:5',
);

edit(
  'app/dashboard/creation/page.tsx',
  `  { label: '3:4', value: '3:4', icon: RectangleVertical },`,
  `  { label: '4:5', value: '4:5', icon: RectangleVertical },`,
  'creation picker offers 4:5',
);

edit(
  'app/dashboard/creation/page.tsx',
  `  const [selectedRatio, setSelectedRatio] = useState('3:4')`,
  `  const [selectedRatio, setSelectedRatio] = useState('4:5')`,
  'creation default is 4:5',
);

edit(
  'app/dashboard/creation/page.tsx',
  `                aspectRatio: "3:4",`,
  `                aspectRatio: "4:5",`,
  'creation request sends 4:5',
);

edit(
  'app/dashboard/creation/page.tsx',
  `                  Generating {creativeFlow.selectedAngles.length} variations in high-fidelity 3:4 aspect ratio. This may take up to 60 seconds...`,
  `                  Generating {creativeFlow.selectedAngles.length} variations in high-fidelity 4:5 aspect ratio. This may take up to 60 seconds...`,
  'creation progress copy says 4:5',
);

edit(
  'app/dashboard/creation/page.tsx',
  "`Generate ${creativeFlow.selectedAngles.length} Creatives (3:4)`",
  "`Generate ${creativeFlow.selectedAngles.length} Creatives (4:5)`",
  'creation step label says 4:5',
);

// ── F. the media studio tool's enum ──────────────────────────────────────────────────────
edit(
  'lib/agent/tools/media_studio.ts',
  `aspectRatio: z.enum(['9:16', '16:9', '1:1', '3:4']).default('9:16').describe('Output aspect ratio'),`,
  `aspectRatio: z.enum(['4:5', '9:16', '16:9', '1:1']).default('9:16').describe('Output aspect ratio'),`,
  'media studio offers 4:5',
);

// ── G. the registry note that documented the crop workaround ─────────────────────────────
edit(
  'lib/agent/media-models.ts',
  `      'GPT 2.5 Flare t2i. Does not expose 4:5 as an explicit ratio — request 3:4 and crop in ffmpeg.',`,
  `      'GPT 2.5 Flare t2i. Does not expose 4:5 as an explicit ratio. Every ratio is therefore sent ' +
      'as "auto" with the ratio stated in words inside the prompt — see lib/agent/media-ratios.ts. ' +
      'Do not reintroduce "ask for 3:4 and crop": nothing ever cropped.',`,
  'registry note points at the owner',
);

// ── H. re-pin the gate that asserts the offered set ──────────────────────────────────────
edit(
  'scripts/verify-image-skill.ts',
  `    'the offered set is exactly 3:4, 1:1, 9:16, 16:9',
    JSON.stringify([...IMAGE_ASPECT_RATIOS]) === JSON.stringify(['3:4', '1:1', '9:16', '16:9']),`,
  `    'the offered set is exactly 4:5, 1:1, 9:16, 16:9',
    JSON.stringify([...IMAGE_ASPECT_RATIOS]) === JSON.stringify(['4:5', '1:1', '9:16', '16:9']),`,
  'gate pins the new offered set',
);

edit(
  'scripts/verify-image-skill.ts',
  `    /\\b3:4, 1:1, 9:16, 16:9\\b/.test(String(error?.message)) && /4:5 is not a provider enum/.test(String(error?.message)),`,
  `    /\\b4:5, 1:1, 9:16, 16:9\\b/.test(String(error?.message)) &&
      /sent to the provider as "auto"/.test(String(error?.message)),`,
  'gate pins the new error text',
);

console.log(`${edits.length} edit(s) applied`);
for (const e of edits) console.log('  ok   ' + e);
if (miss.length) {
  console.log(`\n${miss.length} MISS(es):`);
  for (const m of miss) console.log('  MISS ' + m);
}
