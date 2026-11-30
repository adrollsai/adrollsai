/**
 * Repair the two files PowerShell corrupted while I was editing them.
 *
 * WHAT WENT WRONG
 * I used `Set-Content -Encoding utf8` to patch `scripts/verify-image-skill.ts` and
 * `app/api/chat/route.ts`. That combination reads UTF-8 bytes as single-byte characters and then
 * writes them back as UTF-8, so every non-ASCII character was encoded twice: `₹` became `â‚¹`,
 * `—` became `â€”`. This is the same hazard this repo's own notes record
 * ("PowerShell Set-Content writes a BOM / mangles inline node -e — use the file tools").
 *
 * The damage is not cosmetic here: the gate's price-claim fixture became
 * `Launch price â‚¹1.2 Cr`, which no longer contains a rupee sign, so `findUnverifiedClaims`
 * stopped seeing a price and five assertions failed. The bug was mine, not the gate's.
 *
 * THE REPAIR
 * Reverse the double encoding exactly: map each character back to the byte it was written from
 * (ASCII to itself, the cp1252 0x80-0x9F specials to their code points), leave genuinely-correct
 * characters as their own UTF-8 bytes, then decode the whole buffer as UTF-8.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';

// cp1252 code points for bytes 0x80..0x9F. Everything else in 0xA0..0xFF is identity.
const CP1252_HIGH = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020,
  0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152,
  0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};
// reverse: unicode code point -> byte
const TO_BYTE = new Map();
for (const [byte, cp] of Object.entries(CP1252_HIGH)) TO_BYTE.set(Number(cp), Number(byte));

function repair(text) {
  const bytes = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x100) {
      // a single-byte character that came from the original UTF-8 stream
      bytes.push(cp);
    } else if (TO_BYTE.has(cp)) {
      // a cp1252 special that represents one high byte
      bytes.push(TO_BYTE.get(cp));
    } else {
      // genuinely correct text: keep its own UTF-8 bytes
      for (const b of Buffer.from(ch, 'utf8')) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const FILES = ['scripts/verify-image-skill.ts', 'app/api/chat/route.ts'];

for (const rel of FILES) {
  const p = `${ROOT}/${rel}`;
  const before = fs.readFileSync(p, 'utf8');
  const after = repair(before);

  const mojBefore = (before.match(/[\u00c0-\u00ff][\u0080-\u2122]/g) || []).length;
  const mojAfter = (after.match(/[\u00c0-\u00ff][\u0080-\u2122]/g) || []).length;
  const rupeeAfter = (after.match(/\u20b9/g) || []).length;

  if (mojAfter > 0) {
    console.error(`${rel}: repair left ${mojAfter} sequence(s) — NOT writing`);
    process.exit(1);
  }
  fs.writeFileSync(p, after, 'utf8');
  console.log(`${rel}: ${mojBefore} -> 0 corrupted sequence(s), ${rupeeAfter} real ₹ restored`);
}
