import fs from 'node:fs';

const P = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent/scripts/verify-attachments-storyboard.ts';
let t = fs.readFileSync(P, 'utf8');

const swaps = [
  ['const deps = sandboxInventoryDeps(okSandbox as any);', 'const probeDeps = sandboxInventoryDeps(okSandbox as any);'],
  ["check('the deps expose probe', typeof deps.probe === 'function');", "check('the deps expose probe', typeof probeDeps.probe === 'function');"],
  ["check('describe is absent when not supplied', deps.describe === undefined);", "check('describe is absent when not supplied', probeDeps.describe === undefined);"],
];

let n = 0;
for (const [from, to] of swaps) {
  if (t.includes(from)) {
    t = t.replace(from, to);
    n += 1;
  } else {
    console.log('MISS: ' + from.slice(0, 60));
  }
}

// The escapeHtml assertion used an escaped apostrophe inside a template literal; use double quotes.
const messy = "check('escapeHtml handles the classic set', escapeHtml('&<>\"\\\\'') === '&amp;&lt;&gt;&quot;&#39;', escapeHtml('&<>\"\\\\''));";
const clean =
  'check("escapeHtml handles the classic set", escapeHtml(\'&<>"\\\'\') === \'&amp;&lt;&gt;&quot;&#39;\', escapeHtml(\'&<>"\\\'\'));';
if (t.includes(messy)) {
  t = t.replace(messy, clean);
  n += 1;
} else {
  console.log('note: escapeHtml assertion shape not matched (may already be fine)');
}

fs.writeFileSync(P, t, 'utf8');
console.log(`${n} replacement(s) applied`);
