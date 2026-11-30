/**
 * Extract the vendored ad-creative skill text into plain markdown so it can be read and
 * applied directly. The vendored modules hold the upstream document in a single string
 * field; this pulls that field out and unescapes it.
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent/lib/agent/skills-vendor';
const OUT = 'C:/Users/Adrolls/Desktop/Nobo Native App/nobogent-400naam/prep/skills';
fs.mkdirSync(OUT, { recursive: true });

const files = ['ad-creative.ts', 'ad-creative-ref-hook-system.ts', 'ad-creative-ref-short-form-video-specs.ts'];

for (const f of files) {
  const t = fs.readFileSync(path.join(SRC, f), 'utf8');
  const start = t.indexOf('content:');
  if (start === -1) {
    console.log(`${f}: no content field`);
    continue;
  }
  // The value is a JSON-ish double-quoted string ending at the next `",\n` before attribution.
  const after = t.slice(start + 'content:'.length);
  const open = after.indexOf('"');
  let i = open + 1;
  let out = '';
  while (i < after.length) {
    const c = after[i];
    if (c === '\\') {
      const n = after[i + 1];
      if (n === 'n') out += '\n';
      else if (n === 't') out += '\t';
      else if (n === '"') out += '"';
      else if (n === '\\') out += '\\';
      else if (n === 'u') {
        out += String.fromCharCode(parseInt(after.slice(i + 2, i + 6), 16));
        i += 4;
      } else out += n;
      i += 2;
      continue;
    }
    if (c === '"') break;
    out += c;
    i += 1;
  }
  const name = f.replace(/\.ts$/, '') + '.md';
  fs.writeFileSync(path.join(OUT, name), out, 'utf8');
  console.log(`${name}: ${out.length} chars, ${out.split('\n').length} lines`);
}
