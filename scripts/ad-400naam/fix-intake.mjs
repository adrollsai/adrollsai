/**
 * Fix the four type errors the intake wiring introduced.
 *
 *  1. `VideoResolution` lives in media-models; video-plan imports it but did not re-export it.
 *  2. The resolution was declared twice — once before the questions and once before the skeleton.
 *  3. The return object did not carry the new required field.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';

// 1. re-export the type from video-plan so callers have one place to import video types from
{
  const p = `${ROOT}/lib/agent/video-plan.ts`;
  let t = fs.readFileSync(p, 'utf8');
  if (!t.includes('export type { VideoResolution }')) {
    t = t.replace(
      "import { VIDEO_CREDITS_PER_SECOND, type VideoResolution } from './media-models';",
      "import { VIDEO_CREDITS_PER_SECOND, type VideoResolution } from './media-models';\n\n" +
        '// Re-exported so a caller importing a video type does not have to know it originates in the\n' +
        '// model registry. `intake.ts` needs `VideoResolution` for the answer it now collects.\nexport type { VideoResolution };',
    );
    fs.writeFileSync(p, t, 'utf8');
    console.log('ok   video-plan re-exports VideoResolution');
  } else {
    console.log('skip video-plan already re-exports');
  }
}

// 2 + 3. one declaration, and the field reaches the result
{
  const p = `${ROOT}/lib/agent/tools/skills/video/intake.ts`;
  let t = fs.readFileSync(p, 'utf8');

  const dup = '  const resolution = evidence.resolution ?? DEFAULT_VIDEO_RESOLUTION;\n\n  const skeleton: Record<string, unknown> = {';
  if (t.includes(dup)) {
    t = t.replace(dup, '  const skeleton: Record<string, unknown> = {');
    console.log('ok   removed the duplicate resolution declaration');
  } else {
    console.log('skip duplicate declaration not found in that shape');
  }

  const ret = '  return { speechMode: mode, understanding, reasoning, questions, skeleton, nextStep };';
  if (t.includes(ret)) {
    t = t.replace(ret, '  return { speechMode: mode, resolution, understanding, reasoning, questions, skeleton, nextStep };');
    console.log('ok   resolution added to the returned intake');
  } else {
    console.log('MISS return statement not found');
  }

  fs.writeFileSync(p, t, 'utf8');
}
