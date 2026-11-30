/**
 * Last lint pass: give every repeated fromTo() a stable baseline.
 *
 * This is the bug class that produced a visible teal-band flash on the previous film: GSAP
 * applies a fromTo's *from* values at authoring time, so when two fromTo calls target the same
 * element the last one authored becomes that element's resting state. Here the affected
 * elements all sit inside timed clips, so the clip window hides the wrong resting state and the
 * render happens to be correct — but it is correct by luck, and anyone seeking in Studio would
 * see it.
 *
 * Fix: immediateRender:false on every fromTo except the earliest on each element, which hands
 * the baseline back to the first tween. Documented pattern, no behaviour change in the render.
 */
import fs from 'node:fs';

const PROJ = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-launch-film';

const FILES = ['index.html', 'compositions/caps.html', 'compositions/ceo.html'];

// selector -> how many fromTo calls target it, and the source of the earliest one
const TARGETS = {
  '#flash-mark': 2,
  '#nobo-name': 2,
  '#tagline': 2,
  '#question': 2,
  '#merged': 2,
  '#ceo-panel': 2,
};

for (const f of FILES) {
  const p = `${PROJ}/${f}`;
  let t = fs.readFileSync(p, 'utf8');
  let applied = 0;

  for (const [sel] of Object.entries(TARGETS)) {
    if (!t.includes(`'${sel}'`)) continue;

    // Find each tl.fromTo('<sel>', ...) and its position argument, then mark all but the
    // earliest-positioned one.
    const re = new RegExp(
      `tl\\.fromTo\\(\\s*'${sel.replace('#', '#')}',[\\s\\S]*?\\n?\\s*(\\d+(?:\\.\\d+)?),\\s*\\n?\\s*\\)`,
      'g',
    );
    const matches = [...t.matchAll(re)];
    if (matches.length < 2) continue;

    // earliest = smallest trailing position value
    let earliest = 0;
    for (let i = 1; i < matches.length; i++) {
      if (Number(matches[i][1]) < Number(matches[earliest][1])) earliest = i;
    }

    // Rebuild from the end so indices stay valid
    for (let i = matches.length - 1; i >= 0; i--) {
      if (i === earliest) continue;
      const m = matches[i];
      const block = m[0];
      if (block.includes('immediateRender')) continue;
      // insert immediateRender:false into the to-vars object (the second argument object)
      const patched = block.replace(
        /\{\s*([^{}]*?)(duration:)/,
        '{\n          immediateRender: false,\n          $1$2',
      );
      if (patched === block) continue;
      t = t.slice(0, m.index) + patched + t.slice(m.index + block.length);
      applied += 1;
    }
  }

  fs.writeFileSync(p, t, 'utf8');
  console.log(`${f}: ${applied} tween(s) given a stable baseline`);
}
