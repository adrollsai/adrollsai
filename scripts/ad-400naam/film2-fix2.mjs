/**
 * Second review pass on the root composition.
 *
 * The plates are chest-up portraits that fill the frame, so display type placed anywhere in
 * the lower half lands on the white "N" stitched to Nobo's hoodie. Moving the type did not fix
 * it — the N is exactly where a lower third wants to be. What fixes it is putting a scrim
 * under the type for the two beats that show him: from y=620 down to 0.93 black, so the word
 * reads on darkness and the hoodie detail recedes, while the face above is untouched.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film/index.html';
let t = fs.readFileSync(P, 'utf8');

const edits = [
  // a scrim element, defined once and used by both plate beats
  [
    `      #flash-mark {`,
    `      /* Under the type on the two beats that show Nobo: the hoodie's white N sits exactly
         where a lower third goes, so the lower frame is darkened rather than the type moved. */
      #plate-scrim {
        position: absolute;
        left: 0;
        right: 0;
        top: 620px;
        height: 460px;
        background: linear-gradient(
          180deg,
          rgba(5, 7, 15, 0) 0%,
          rgba(5, 7, 15, 0.45) 34%,
          rgba(5, 7, 15, 0.88) 62%,
          rgba(5, 7, 15, 0.94) 100%
        );
      }

      #flash-mark {`,
  ],
  // mount it on both plate beats
  [
    `      <img id="flash-mark" class="clip" data-start="0.55" data-duration="0.9" data-track-index="5"`,
    `      <div id="plate-scrim" class="clip" data-start="8.3" data-duration="3.85" data-track-index="4" data-layout-ignore></div>
      <div id="plate-scrim2" class="clip" data-start="44.15" data-duration="3.75" data-track-index="4" data-layout-ignore></div>

      <img id="flash-mark" class="clip" data-start="0.55" data-duration="0.9" data-track-index="5"`,
  ],
];

for (const [from, to] of edits) {
  if (!t.includes(from)) {
    console.error('MISS:', JSON.stringify(from.slice(0, 60)));
    process.exit(1);
  }
  t = t.replace(from, to);
}

// #plate-scrim2 needs the same look
t = t.replace(
  `      #flash-mark {`,
  `      #plate-scrim2 {
        position: absolute;
        left: 0;
        right: 0;
        top: 620px;
        height: 460px;
        background: linear-gradient(
          180deg,
          rgba(5, 7, 15, 0) 0%,
          rgba(5, 7, 15, 0.45) 34%,
          rgba(5, 7, 15, 0.88) 62%,
          rgba(5, 7, 15, 0.94) 100%
        );
      }

      #flash-mark {`,
);

fs.writeFileSync(P, t, 'utf8');
console.log('added plate scrims;', t.length, 'bytes');
