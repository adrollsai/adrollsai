/**
 * The single owner of image aspect ratios, and of the one provider rule that goes with them.
 *
 * WHY THIS FILE EXISTS
 * The ratio an operator picks is a SOCIAL requirement: 4:5 is what Instagram and Facebook
 * actually fill the feed with, so that is what the app offers by default. The ratio the image
 * provider accepts is a different thing: the Flare image models do not carry a 4:5 enum at all.
 *
 * WHAT WENT WRONG TWICE
 * First the code quietly asked for 3:4 and never cropped, so a 4:5 creative shipped narrower than
 * the placement it was bought for. Then it swung the other way: every ratio was sent to the
 * provider as `auto` and the ratio was only *described in words* in the prompt. Words are not a
 * contract. `auto` resolves to the model's own default — 1:1 — so on 2026-12-01 an admin in the
 * Creation tab asked for 4:5, kie.ai's log showed a 1:1 task, and the finished square was then
 * cropped to 4:5 by trimming ~20% of the WIDTH, which is why the design came back cut off at the
 * sides. The prompt sentence had asked it not to.
 *
 * THE DECISION THIS FILE ENCODES (and why it can be a decision and not a hope)
 *   - the provider's accepted ratios are KNOWN, not guessed: `PROVIDER_ASPECT_RATIOS` below is the
 *     `aspect_ratio` enum from kie.ai's own docs for `gpt-image-2-5-flare-text-to-image`
 *     (auto, 1:1, 3:2, 2:3, 4:3, 3:4, 16:9, 9:16, 21:9, 27:16, 16:27, 9:8, 8:9);
 *   - `auto` is NEVER sent, because `auto` is the bug: it means "you choose", and it chooses square;
 *   - every offered ratio is mapped to the supported ratio that survives the mandatory crop best,
 *     so 4:5 is generated on a 3:4 canvas and only ~6% of the height is trimmed, not 20% of the
 *     width;
 *   - the ratio is also stated in words in the prompt, inside the safe area of that canvas, so the
 *     model composes for the delivered frame rather than for its own default;
 *   - one function does all of it, so a new call site cannot implement it differently.
 *
 * PURE: no I/O, no env, no clock, no random — so a gate can pin it without a vendor call.
 */

/**
 * Every `aspect_ratio` value `gpt-image-2-5-flare-text-to-image` accepts.
 *
 * Verified against kie.ai's API reference, not inferred from behaviour. `auto` is listed because
 * the API accepts it and is deliberately EXCLUDED from the mapping below: `auto` is what let a
 * 4:5 request become a 1:1 square.
 */
export const PROVIDER_ASPECT_RATIOS = [
  'auto',
  '1:1',
  '3:2',
  '2:3',
  '4:3',
  '3:4',
  '16:9',
  '9:16',
  '21:9',
  '27:16',
  '16:27',
  '9:8',
  '8:9',
] as const;

export type ProviderAspectRatio = Exclude<(typeof PROVIDER_ASPECT_RATIOS)[number], 'auto'>;

/** Every ratio this app offers for an image, best-first. 4:5 leads because it is the feed unit. */
export const OFFERED_IMAGE_RATIOS = ['4:5', '1:1', '9:16', '16:9'] as const;

export type OfferedImageRatio = (typeof OFFERED_IMAGE_RATIOS)[number];

function numericRatio(value: string): number {
  const [w, h] = value.split(':').map(Number);
  return w && h ? w / h : 1;
}

/**
 * How much of a generated image survives a centre-weighted `cover` crop from `source` to `target`.
 *
 * `cover` crops only the overflowing axis, so the retained fraction is the smaller ratio over the
 * larger one. 1.0 means the crop is a no-op.
 */
export function retainedFraction(sourceRatio: number, targetRatio: number): number {
  if (!sourceRatio || !targetRatio) return 0;
  return Math.min(sourceRatio, targetRatio) / Math.max(sourceRatio, targetRatio);
}

export interface ProviderRatioChoice {
  /** The value sent as `aspect_ratio`. Never `auto`. */
  providerRatio: ProviderAspectRatio;
  /** What the operator asked for. */
  targetRatio: OfferedImageRatio;
  /** Fraction of the generated image that survives the crop to the target frame. */
  retained: number;
  /** Percent trimmed off the cropped axis on each side. 0 when the provider ratio is exact. */
  trimEachSidePercent: number;
}

/**
 * The supported ratio to generate on so that cropping to `ratio` costs the least.
 *
 * Ties are broken toward the taller canvas for portrait targets and the wider canvas for landscape,
 * because a centre `cover` crop then trims the axis that carries least information.
 */
export function providerRatioFor(ratio: unknown): ProviderRatioChoice {
  const target = normaliseImageRatio(ratio);
  const targetValue = numericRatio(target);

  let best: ProviderRatioChoice | null = null;
  for (const candidate of PROVIDER_ASPECT_RATIOS) {
    if (candidate === 'auto') continue;
    const providerValue = numericRatio(candidate);
    const retained = retainedFraction(providerValue, targetValue);
    const choice: ProviderRatioChoice = {
      providerRatio: candidate,
      targetRatio: target,
      retained,
      trimEachSidePercent: Math.max(0, (1 - retained) * 100) / 2,
    };
    if (
      !best ||
      retained > best.retained + 1e-9 ||
      (Math.abs(retained - best.retained) <= 1e-9 &&
        ((targetValue < 1 && providerValue < numericRatio(best.providerRatio)) ||
          (targetValue > 1 && providerValue > numericRatio(best.providerRatio))))
    ) {
      best = choice;
    }
  }
  // `PROVIDER_ASPECT_RATIOS` always contains at least one non-auto value.
  return best!;
}

export interface FrameSpec {
  /** The ratio itself, as the operator and the social platform name it. */
  ratio: OfferedImageRatio;
  /** Human label for a picker. */
  label: string;
  /** Where it is used, in the operator's language. */
  where: string;
  /** The pixel frame the model should compose for. */
  width: number;
  height: number;
  /** The sentence injected into the prompt. Never empty, always names the ratio in words. */
  sentence: string;
}

/**
 * Pixels are the frame the composition should be built in, and the sentence names that frame in
 * words. The canvas the model is actually given is `providerRatioFor(ratio)`; when it differs the
 * sentence says so and reserves the margins that will be trimmed.
 */
const FRAMES: Readonly<Record<OfferedImageRatio, Omit<FrameSpec, 'sentence'>>> = {
  '4:5': { ratio: '4:5', label: '4:5 Portrait', where: 'Instagram + Facebook feed', width: 1080, height: 1350 },
  '1:1': { ratio: '1:1', label: '1:1 Square', where: 'grid tile, carousel', width: 1080, height: 1080 },
  '9:16': { ratio: '9:16', label: '9:16 Vertical', where: 'Stories, Reels, Shorts', width: 1080, height: 1920 },
  '16:9': { ratio: '16:9', label: '16:9 Landscape', where: 'link ads, YouTube, website', width: 1920, height: 1080 },
};

/**
 * The frame sentence, built from the ratio AND the canvas it will be generated on.
 *
 * When the canvas is exact the instruction is simply "compose to this frame". When it is not (4:5
 * on a 3:4 canvas) the model is told the canvas, told the safe area, and told which margins will be
 * trimmed — so the trim removes empty margin instead of cutting the headline in half.
 */
export function frameSentence(frame: Omit<FrameSpec, 'sentence'>, choice: ProviderRatioChoice): string {
  const base =
    `Compose the whole design for a ${frame.ratio} frame, ${frame.width} by ${frame.height} pixels`;
  const placement =
    frame.ratio === '1:1'
      ? ' — a square that fills a grid tile or carousel.'
      : frame.ratio === '4:5'
        ? ' — taller than a square, shorter than a story.'
        : frame.ratio === '9:16'
          ? ' — a full-screen phone frame.'
          : ' — a wide landscape frame.';
  if (choice.retained >= 0.999) {
    return `${base}${placement} Leave nothing outside this frame and crop nothing at the edges.`;
  }
  const margin = Math.max(1, Math.round(choice.trimEachSidePercent + 1));
  return (
    `${base}${placement} ` +
    `The canvas you are drawing on is ${choice.providerRatio}, so the finished image will be trimmed ` +
    `by about ${margin}% at each end of the longer axis. Keep that margin empty: no text, no price, ` +
    `no logo, no face may sit within ${margin}% of the top or bottom edge (or of the left or right ` +
    'edge, for a landscape frame). The headline, price badge and call to action must all sit inside ' +
    'the centred safe area, well clear of those margins.'
  );
}

/** The ratio used when nobody chose one. 4:5 is the feed unit, so it is the safe default. */
export const DEFAULT_IMAGE_RATIO: OfferedImageRatio = '4:5';

/**
 * Ratios that used to be offered and may still be sitting in a saved setting or a stored row.
 * `3:4` was the old portrait; its INTENT was a feed portrait, so it becomes 4:5 rather than
 * being rejected. A row written last month must not start failing today.
 */
const LEGACY_RATIO_ALIASES: Readonly<Record<string, OfferedImageRatio>> = {
  '3:4': '4:5',
  '4x5': '4:5',
  '1x1': '1:1',
  '9x16': '9:16',
  '16x9': '16:9',
  '3x4': '4:5',
  portrait: '4:5',
  square: '1:1',
  vertical: '9:16',
  landscape: '16:9',
};

export function isOfferedImageRatio(value: unknown): value is OfferedImageRatio {
  return typeof value === 'string' && (OFFERED_IMAGE_RATIOS as readonly string[]).includes(value);
}

/**
 * Coerce anything a caller may hand us into an offered ratio.
 *
 * Never throws. A stored `3:4`, a `4x5`, a null from an old row and a typo all resolve to a
 * usable ratio, because the failure mode of throwing here is a creative that never renders.
 */
export function normaliseImageRatio(value: unknown): OfferedImageRatio {
  if (isOfferedImageRatio(value)) return value;
  const key = String(value ?? '').trim().toLowerCase();
  if (key in LEGACY_RATIO_ALIASES) return LEGACY_RATIO_ALIASES[key];
  return DEFAULT_IMAGE_RATIO;
}

/**
 * The frame for every offered ratio, with its sentence built from the canvas the provider will
 * actually generate on. Computed once at module load; `providerRatioFor` is pure, so this is stable.
 */
export const FRAME_BY_RATIO: Readonly<Record<OfferedImageRatio, FrameSpec>> = Object.fromEntries(
  OFFERED_IMAGE_RATIOS.map((ratio) => {
    const base = FRAMES[ratio];
    return [ratio, { ...base, sentence: frameSentence(base, providerRatioFor(ratio)) }];
  }),
) as Readonly<Record<OfferedImageRatio, FrameSpec>>;

/** The frame sentence for a ratio. Never throws — see `normaliseImageRatio`. */
export function frameSentenceFor(ratio: unknown): string {
  return FRAME_BY_RATIO[normaliseImageRatio(ratio)].sentence;
}

/**
 * Put the ratio into the prompt.
 *
 * Idempotent: a prompt that already carries this ratio's sentence is returned unchanged, so a
 * retry or a second wrap cannot stack the instruction twice. If the prompt already carries a
 * DIFFERENT ratio's sentence, that sentence is replaced rather than both being sent — two
 * contradictory frames is worse than none.
 */
export function withFrameSentence(prompt: string, ratio: unknown): string {
  const target = FRAME_BY_RATIO[normaliseImageRatio(ratio)];
  let text = String(prompt ?? '');

  for (const spec of Object.values(FRAME_BY_RATIO)) {
    if (spec.ratio === target.ratio) continue;
    if (text.includes(spec.sentence)) text = text.split(spec.sentence).join('').trim();
  }
  if (text.includes(target.sentence)) return text;
  return `${text.trim()} ${target.sentence}`.trim();
}

/**
 * The one function a payload builder calls.
 *
 * Returns the ratio to send AND the prompt to send, together, because those two are one decision:
 * a concrete `aspect_ratio` without the safe-area sentence crops the design, and the sentence
 * without a concrete ratio is the bug that turned 4:5 into a 1:1 square.
 */
export function providerImageRequest(prompt: string, ratio: unknown): {
  /** The `aspect_ratio` to send. A real member of the provider's enum — never `auto`. */
  aspectRatio: ProviderAspectRatio;
  prompt: string;
  ratio: OfferedImageRatio;
  frame: FrameSpec;
  /** How much of the generated image survives the crop to the target frame. */
  provider: ProviderRatioChoice;
} {
  const resolved = normaliseImageRatio(ratio);
  const choice = providerRatioFor(resolved);
  return {
    aspectRatio: choice.providerRatio,
    prompt: withFrameSentence(prompt, resolved),
    ratio: resolved,
    frame: FRAME_BY_RATIO[resolved],
    provider: choice,
  };
}

/** For a picker: every offered ratio with its label, placement and pixels. */
export function ratioChoices(): readonly FrameSpec[] {
  return OFFERED_IMAGE_RATIOS.map((r) => FRAME_BY_RATIO[r]);
}
