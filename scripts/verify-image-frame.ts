/**
 * "4:5" MUST MEAN 4:5 — proved with pixels, not prose.
 *
 * A live account generated a creative with 4:5 selected and got a LANDSCAPE image. Nothing was broken by
 * accident: `lib/agent/media-ratios` sent every ratio to the image provider as `auto` (the Flare models
 * carry no 4:5 enum) and stated the frame in words inside the prompt. The model ignored the words — which
 * is exactly what a model is allowed to do.
 *
 * So `lib/media/frame` crops whatever comes back to the frame that was asked for, and this gate proves it
 * with synthesised images (sharp, no network, no credits): a landscape source, a square source and a
 * too-tall source all come out at exactly the requested frame, with the centre of the composition intact.
 *
 * THEN IT HAPPENED AGAIN, THE OTHER WAY ROUND (2026-12-01)
 * An admin picked 4:5 and kie.ai's own task log showed a 1:1 SQUARE being generated. `auto` means "the
 * provider chooses", and the provider chooses square; `lib/media/frame` then trimmed ~20% of the WIDTH to
 * reach 4:5, which is the "it was all cut out" the admin saw. Words in a prompt are not a contract — so
 * `aspect_ratio` is now a real member of the provider's published enum, chosen as the ratio that survives
 * the mandatory crop best (4:5 is generated on 3:4 and loses ~3% top and bottom instead of 10% per side),
 * and the prompt reserves the margins that crop will take. Sections 6 and 7 prove both halves: the ratio
 * we ask for, and that no call site can put `auto` back.
 *
 *   npm run verify:image-frame
 */
import fs from 'node:fs';
import sharp from 'sharp';
import {
  FRAME_BY_RATIO,
  normaliseImageRatio,
  OFFERED_IMAGE_RATIOS,
  PROVIDER_ASPECT_RATIOS,
  providerImageRequest,
  providerRatioFor,
  retainedFraction,
  withFrameSentence,
} from '../lib/agent/media-ratios';
import { enforceFrame, ratioOf } from '../lib/media/frame';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
  }
};
const head = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 52 - title.length))}`);

/** A source image whose CENTRE is a unique solid colour, so a bad crop is detectable. */
async function source(width: number, height: number): Promise<Buffer> {
  const centre = await sharp({
    create: { width: Math.round(width / 3), height: Math.round(height / 3), channels: 3, background: { r: 220, g: 30, b: 40 } },
  })
    .png()
    .toBuffer();

  return sharp({ create: { width, height, channels: 3, background: { r: 10, g: 20, b: 60 } } })
    .composite([{ input: centre, gravity: 'centre' }])
    .jpeg()
    .toBuffer();
}

async function main() {
  head('1. Every offered ratio is delivered at its exact frame');

  for (const ratio of OFFERED_IMAGE_RATIOS) {
    const frame = FRAME_BY_RATIO[ratio];
    // A landscape source is the case that actually happened for 4:5.
    const framed = await enforceFrame(await source(1344, 768), ratio);
    const meta = await sharp(framed.buffer).metadata();
    check(
      `${ratio}: a landscape source becomes ${frame.width}x${frame.height}`,
      meta.width === frame.width && meta.height === frame.height,
      `${meta.width}x${meta.height} (from ${framed.original.width}x${framed.original.height} ${framed.original.ratio})`,
    );
    // The source is 7:4, which is none of the offered frames — so every one of them must crop.
    check(`${ratio}: and the crop is reported, not hidden`, framed.unchanged === false);
  }

  head('2. The subject survives the crop');

  {
    // Centre-weighted `cover`: the middle of the composition must still be the middle.
    const framed = await enforceFrame(await source(1344, 768), '4:5');
    const { width, height } = await sharp(framed.buffer).metadata();
    const pixel = await sharp(framed.buffer)
      .extract({ left: Math.round(width! / 2) - 4, top: Math.round(height! / 2) - 4, width: 8, height: 8 })
      .raw()
      .toBuffer();
    // The centre band of the source was red (220,30,40); the surround was navy.
    const redish = pixel[0] > 120 && pixel[1] < 120;
    check('the centre of the source is still the centre of the crop', redish, `rgb(${pixel[0]},${pixel[1]},${pixel[2]})`);
  }

  head('3. An image that already fits is not degraded');

  {
    const exact = await sharp({ create: { width: 1080, height: 1350, channels: 3, background: { r: 5, g: 5, b: 5 } } })
      .jpeg()
      .toBuffer();
    const framed = await enforceFrame(exact, '4:5');
    check('an exact 4:5 image is passed through untouched', framed.unchanged === true);
    check('and keeps its own bytes', framed.buffer.length === exact.length, `${framed.buffer.length} vs ${exact.length}`);
  }

  head('4. Nonsense input never costs the owner the creative');

  {
    const garbage = Buffer.from('not an image at all');
    const framed = await enforceFrame(garbage, '4:5');
    check('a non-image comes back unchanged rather than throwing', framed.buffer.length === garbage.length);

    const odd = await enforceFrame(await source(900, 300), 'portrait');
    const meta = await sharp(odd.buffer).metadata();
    check('a legacy ratio name still resolves to the feed frame', meta.width === 1080 && meta.height === 1350, `${meta.width}x${meta.height}`);
  }

  head('5. The ratio vocabulary');

  {
    check('3:4 (the old portrait) becomes 4:5, not a rejection', normaliseImageRatio('3:4') === '4:5');
    check('ratioOf reads a frame back as a ratio', ratioOf(1080, 1350) === '4:5', ratioOf(1080, 1350));
    check('ratioOf handles 1080x1080', ratioOf(1080, 1080) === '1:1', ratioOf(1080, 1080));
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // THE HALF THAT WAS STILL BROKEN ON 2026-12-01: what we ASK THE PROVIDER FOR.
  // The sections above prove the delivered file is 4:5. They cannot see that the square we then
  // cropped was asked for as a square, which is what made the 4:5 arrive "all cut out".
  // ─────────────────────────────────────────────────────────────────────────────
  head('6. The provider is asked for a real ratio, never "auto"');

  check(
    'the enum mapped onto is the published one',
    PROVIDER_ASPECT_RATIOS.join(',') === 'auto,1:1,3:2,2:3,4:3,3:4,16:9,9:16,21:9,27:16,16:27,9:8,8:9',
    PROVIDER_ASPECT_RATIOS.join(' '),
  );

  for (const ratio of OFFERED_IMAGE_RATIOS) {
    const choice = providerRatioFor(ratio);
    check(
      `${ratio} asks for a real enum value, never "auto"`,
      (PROVIDER_ASPECT_RATIOS as readonly string[]).includes(choice.providerRatio) &&
        // The type already excludes 'auto'; this asserts the VALUE at runtime for a reader too.
        String(choice.providerRatio) !== 'auto',
      `-> ${choice.providerRatio}`,
    );
  }

  check(
    '4:5 is generated on 3:4, not on a square',
    providerRatioFor('4:5').providerRatio === '3:4',
    `4:5 -> ${providerRatioFor('4:5').providerRatio}`,
  );
  check(
    '...which keeps the composition (>=93% of the image)',
    providerRatioFor('4:5').retained >= 0.93,
    `${(providerRatioFor('4:5').retained * 100).toFixed(1)}% kept, ${providerRatioFor('4:5').trimEachSidePercent.toFixed(1)}% trimmed each side`,
  );
  check(
    'and the old behaviour is measurably worse: a square loses a fifth of the width',
    retainedFraction(1, 0.8) <= 0.81,
    `${(retainedFraction(1, 0.8) * 100).toFixed(1)}% kept`,
  );

  for (const ratio of ['1:1', '9:16', '16:9'] as const) {
    const choice = providerRatioFor(ratio);
    check(
      `${ratio} is asked for exactly, so nothing is cropped`,
      choice.providerRatio === ratio && choice.retained > 0.999,
      `${ratio} -> ${choice.providerRatio}`,
    );
  }

  {
    const worst = OFFERED_IMAGE_RATIOS.map((r) => ({ r, retained: providerRatioFor(r).retained })).sort(
      (a, b) => a.retained - b.retained,
    )[0];
    check(
      'no offered ratio is ever cropped by more than 10%',
      worst.retained >= 0.9,
      `worst case ${worst.r} keeps ${(worst.retained * 100).toFixed(1)}%`,
    );
  }

  head('7. The payload and the prompt are one decision');

  {
    const request45 = providerImageRequest('A luxury 3BHK ad for Bluesquare.', '4:5');
    check(
      'the request carries a concrete ratio AND the target frame in words',
      request45.aspectRatio === '3:4' &&
        request45.prompt.includes('4:5') &&
        request45.prompt.includes('1080 by 1350'),
      `aspect_ratio=${request45.aspectRatio}`,
    );
    check(
      'the prompt reserves the margins that the crop will take',
      /margin/i.test(request45.prompt) && /empty/i.test(request45.prompt),
      'so the trim removes empty space, not the headline',
    );
    check(
      'an exact ratio needs no margin instruction',
      !/trimmed/i.test(providerImageRequest('x', '1:1').prompt),
      'nothing is cropped, so nothing is reserved',
    );
    check(
      'the frame sentence is idempotent',
      withFrameSentence(withFrameSentence('x', '4:5'), '4:5') === withFrameSentence('x', '4:5'),
      'a retry cannot stack it twice',
    );
    check(
      'switching ratio replaces the sentence instead of sending two frames',
      (() => {
        const twice = withFrameSentence(withFrameSentence('x', '4:5'), '1:1');
        return !twice.includes('4:5') && twice.includes('1:1');
      })(),
    );
  }

  head('8. No call site can put "auto" back');

  {
    const read = (p: string) => fs.readFileSync(p, 'utf8');
    const strip = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

    const ratioModule = strip(read('lib/agent/media-ratios.ts'));
    check(
      'the ratio module no longer defines an "auto" constant to send',
      !/PROVIDER_ASPECT_RATIO\s*=\s*'auto'/.test(ratioModule) &&
        !/aspectRatio:\s*PROVIDER_ASPECT_RATIO\b/.test(ratioModule),
      'the constant that meant "you choose" is gone',
    );

    const chatRoute = strip(read('app/api/chat/route.ts'));
    check(
      'both the primary and the failover payload use the mapped ratio',
      (chatRoute.match(/"?aspect_ratio"?\s*:\s*framed\.aspectRatio/g) || []).length >= 2,
      'the failover used to resend the raw "4:5", which is not in the enum at all',
    );
    check(
      'no payment or generation payload sends a raw client ratio',
      !/"?aspect_ratio"?\s*:\s*aspectRatio\b/.test(chatRoute),
    );

    const kieTask = strip(read('utils/external-apis.ts'));
    check(
      'createKieImageTask sends the mapped ratio',
      /providerImageRequest\(/.test(kieTask) && /aspect_ratio:\s*framed\.aspectRatio/.test(kieTask),
    );

    const worker = strip(read('app/api/background-worker/route.ts'));
    check(
      'the worker forwards the ratio to check-status, so the STORED asset is framed too',
      /body:\s*JSON\.stringify\(ratio \? \{ taskId, ratio \} : \{ taskId \}\)/.test(worker),
      'otherwise the chat shows one shape and Assets another',
    );

    const creationPage = strip(read('app/dashboard/creation/page.tsx'));
    check(
      'the Creation tab tells the worker which ratio it asked for',
      /ratio:\s*selectedRatio/.test(creationPage),
      'the picker value, not a hardcoded one',
    );
    check(
      'check-status remains the one place the delivered frame is enforced',
      /enforceFrame\(/.test(strip(read('app/api/check-status/route.ts'))),
    );
  }


  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('verify-image-frame crashed:', error?.message || error);
  process.exitCode = 1;
});
