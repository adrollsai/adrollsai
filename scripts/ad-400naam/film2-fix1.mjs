/**
 * Review fixes for the launch film's root composition.
 *
 * What the snapshots showed:
 *  - the reveal ran "NOBO" and the tagline across Nobo's chest, small and colliding;
 *  - "Not managing." sat directly on his visor, covering the one thing worth looking at;
 *  - the CEO panel was washed out by the glowing paper in the b-roll behind it;
 *  - the capability chips could not hold over bright footage;
 *  - the ambient wash was flattening the footage's own colour.
 *
 * Standalone script on purpose: PowerShell re-encoding damaged a file on the last project and
 * refused this one outright.
 */
import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film/index.html';
let t = fs.readFileSync(P, 'utf8');
const before = t.length;

const edits = [
  // 1. the ambient glow was flattening the footage
  [
    `        radial-gradient(58% 74% at 22% 26%, rgba(108, 99, 255, 0.20) 0%, rgba(108, 99, 255, 0) 62%),
          radial-gradient(52% 66% at 80% 74%, rgba(47, 107, 255, 0.17) 0%, rgba(47, 107, 255, 0) 66%),
          radial-gradient(120% 120% at 50% 50%, rgba(5, 7, 15, 0) 40%, rgba(5, 7, 15, 0.72) 100%);`,
    `        radial-gradient(58% 74% at 22% 26%, rgba(108, 99, 255, 0.13) 0%, rgba(108, 99, 255, 0) 62%),
          radial-gradient(52% 66% at 80% 74%, rgba(47, 107, 255, 0.11) 0%, rgba(47, 107, 255, 0) 66%),
          radial-gradient(120% 120% at 50% 50%, rgba(5, 7, 15, 0) 44%, rgba(5, 7, 15, 0.66) 100%);`,
  ],
  // 2. "NOBO" becomes a small label above a much larger tagline, both below his chest
  [
    `      #nobo-name {
        position: absolute;
        left: 0;
        right: 0;
        top: 736px;
        text-align: center;
        font-family: 'Outfit', sans-serif;
        font-size: 76px;
        font-weight: 400;
        letter-spacing: 0.34em;
        color: #ffffff;
      }`,
    `      #nobo-name {
        position: absolute;
        left: 0;
        right: 0;
        top: 846px;
        text-align: center;
        font-family: 'IBM Plex Mono', monospace;
        font-size: 27px;
        font-weight: 500;
        letter-spacing: 0.44em;
        text-indent: 0.44em;
        color: rgba(245, 242, 236, 0.80);
      }`,
  ],
  [
    `      #tagline {
        top: 806px;
        font-size: 34px;`,
    `      #tagline {
        top: 902px;
        font-size: 54px;`,
  ],
  // 3. chips need to survive bright footage behind them
  [
    `        background: rgba(255, 255, 255, 0.07);
        border: 1px solid rgba(255, 255, 255, 0.16);`,
    `        background: rgba(9, 11, 24, 0.66);
        border: 1px solid rgba(255, 255, 255, 0.22);`,
  ],
  // 4. "Not managing." moves off his face to the dark of his hoodie
  [
    `      #sell-line {
        position: absolute;
        left: 0;
        right: 0;
        top: 424px;
        text-align: center;
        font-family: 'Outfit', sans-serif;
        font-size: 116px;`,
    `      #sell-line {
        position: absolute;
        left: 0;
        right: 0;
        top: 858px;
        text-align: center;
        font-family: 'Outfit', sans-serif;
        font-size: 104px;`,
  ],
  // 5. the closing question earns more size
  [
    `        font-size: 96px;
        font-weight: 300;
        letter-spacing: -0.02em;
        line-height: 1.08;`,
    `        font-size: 112px;
        font-weight: 300;
        letter-spacing: -0.02em;
        line-height: 1.08;`,
  ],
  // 6. the CEO panel needs a dark field behind it, not a glowing white sheet
  [
    `        data-playback-rate="0.645" src="assets/video/b-one-page.mp4" muted playsinline></video>`,
    `        data-playback-rate="0.645" src="assets/video/b-glow.mp4" muted playsinline></video>`,
  ],
];

for (const [from, to] of edits) {
  if (!t.includes(from)) {
    console.error('MISS:', JSON.stringify(from.slice(0, 70)));
    process.exit(1);
  }
  t = t.replace(from, to);
}

fs.writeFileSync(P, t, 'utf8');
console.log(`index.html ${before} -> ${t.length} bytes, ${edits.length} edits applied`);
