/**
 * The `see` verb, actually wired.
 *
 * THE HOLE THIS CLOSES
 * --------------------
 * `see` is the verb the whole "prove your own work" claim rests on for anything visual: make a poster,
 * look at it, notice the Hindi text rendered as boxes, fix it. In the engine it was an *injected*
 * dependency and no caller ever injected it — not the chat route, not the run stream, not the fixtures.
 * So in production `see` answered "Image inspection is not wired for this surface", and the measured
 * consequence was visible in a real run's reply:
 *
 *     "Poster rendered, but vision is unavailable in this run, so I'll compose it myself and measure
 *      the text with actual pixel bounds rather than eyeballing."
 *
 * The agent then spent extra steps hand-measuring pixel bounds — work the model was never supposed to
 * do, to compensate for a missing tool.
 *
 * WHAT IT DOES
 *   1. The image lives in the sandbox filesystem, and the vision model needs a URL. So the file is
 *      uploaded to R2 first (the same `uploadSandboxArtifactToR2` the artefact delivery path uses) and
 *      the public URL is passed to the model.
 *   2. `analyzeImageWithGemini` already exists and handles provider fallback, so this file only has to
 *      bridge filesystem → URL → answer.
 *
 * Failure is reported as text rather than thrown: a `see` that breaks the turn would be worse than a
 * `see` that says it could not look.
 */
import { uploadSandboxArtifactToR2 } from '../sandbox';

/** Ask a vision model what is actually in the picture. */
export function createSee(userId: string) {
  return async (input: { path: string; question: string }): Promise<string> => {
    let url = '';
    try {
      url = await uploadSandboxArtifactToR2(input.path, userId);
    } catch (err: any) {
      return `Could not attach ${input.path} for inspection: ${err?.message || err}`;
    }
    if (!url || !/^https?:\/\//i.test(url)) {
      return `Could not attach ${input.path} for inspection (no public URL was produced).`;
    }

    try {
      const { analyzeImageWithGemini } = await import('@/utils/image-analysis');
      const answer = await analyzeImageWithGemini(
        url,
        input.question ||
          'Describe exactly what this image shows. Check every line of text renders — say so explicitly if any text is garbled, in the wrong script, cut off, or missing.'
      );
      const text = String(answer || '').trim();
      return text || 'The vision model returned nothing for this image.';
    } catch (err: any) {
      return `Could not inspect ${input.path}: ${err?.message || err}`;
    }
  };
}
