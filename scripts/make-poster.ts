/**
 * Make a poster from arguments. One command, no vendor keys, no thinking.
 *
 * WHY THIS EXISTS
 * ---------------
 * A measured poster run took 23 steps. The searching was already fixed by `map/recipes.md`; what
 * remained was real work — read the brand kit, read the offer, hand-write an SVG, rasterise, notice the
 * text overflowed, edit the SVG, re-render, look at it. Every one of those steps is the same every time,
 * which makes it a job for a script, not for a model.
 *
 * So the mechanical part lives here. The agent reads the brand kit and the offer (or lets this script do
 * it), passes a handful of flags, and spends its steps on the thing that actually needs judgement:
 * whether the poster is any good.
 *
 * WHAT IT DOES
 *   1. Optionally reads the account's brand kit (logo URL, brand colour) and its latest catalogue row
 *      (`properties`: title, price) using the sandbox's tenant-scoped token — so nothing is guessed.
 *   2. Fetches the logo and embeds it, so the SVG is self-contained.
 *   3. Composes the artwork as an SVG at the exact pixel size, wrapping and shrinking the headline until
 *      it fits.
 *   4. Rasterises with `sharp` (already installed) and prints a JSON result.
 *
 *     npx tsx /home/user/repo/scripts/make-poster.ts \
 *       --headline "Diwali Dhamaka" --subheadline "Limited plots, limited time" \
 *       --price "Starting ₹45 L" --size 1080x1350 --out /home/user/ws/out/diwali.png --use-brand
 *
 * Flags are all optional except `--out`; with `--use-brand` it fills in the logo, the colour and — with
 * `--use-offer` — the headline and price from the account's own catalogue. Everything it inferred is
 * printed back, so the caller can see what it chose instead of trusting it.
 */
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

// ── arguments ────────────────────────────────────────────────────────────────────────────────────

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name: string): boolean => argv.includes(`--${name}`);

/**
 * `process.exit` is not typed as `never` in this project's tsconfig, so an early exit does NOT narrow
 * `out` for the compiler. Binding it separately keeps the rest of the file type-safe without sprinkling
 * non-null assertions everywhere.
 */
const outArg = arg('out');
if (!outArg) {
  console.error('--out is required, e.g. --out /home/user/ws/out/poster.png');
  process.exit(2);
}
const out: string = outArg;

const sizeArg = arg('size') || '1080x1350';
const [W, H] = sizeArg.toLowerCase().split('x').map((n) => Number(n.trim()));
if (!W || !H) {
  console.error(`--size must look like 1080x1350 (got "${sizeArg}")`);
  process.exit(2);
}

function escapeXml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Break text into lines that fit a character budget, never splitting a word. */
function wrap(text: string, maxChars: number, maxLines: number): string[] {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars || !current) current = candidate;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

/** Rough but predictable width estimate; good enough to choose a font size that fits. */
function fitFontSize(lines: string[], boxWidth: number, maxSize: number, minSize: number): number {
  const longest = lines.reduce((n, l) => Math.max(n, l.length), 1);
  // 0.55em average advance is close for both Latin and Devanagari at these weights.
  const ideal = Math.floor(boxWidth / (longest * 0.55));
  return Math.max(minSize, Math.min(maxSize, ideal));
}

interface Facts {
  logoDataUri: string | null;
  brandColor: string | null;
  offerTitle: string | null;
  offerPrice: string | null;
  sources: string[];
}

/**
 * Read the account's own facts, using the SAME tenant-scoped token the agent has.
 *
 * Deliberately best-effort: a poster with the default colour and no logo is still a poster, and a
 * script that refuses to run because the brand kit is thin would be worse than one that says so.
 */
async function readFacts(): Promise<Facts> {
  const facts: Facts = { logoDataUri: null, brandColor: null, offerTitle: null, offerPrice: null, sources: [] };
  if (!has('use-brand') && !has('use-offer')) return facts;

  const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
  const jwt = process.env.SUPABASE_USER_JWT;
  const key = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !jwt) {
    facts.sources.push('no credentials in the environment — falling back to the flags you passed');
    return facts;
  }
  const H = { apikey: key || jwt, Authorization: `Bearer ${jwt}` };
  const base = url.replace(/\/$/, '');

  if (has('use-brand')) {
    try {
      const { createClient } = await import('@supabase/supabase-js');
      const { brandKitFor } = await import('../lib/agent/media/brand-kit');
      const userId = process.env.NOBOGENT_USER_ID;
      if (userId) {
        const kit = await brandKitFor(createClient(base, key || jwt, { auth: { persistSession: false } }) as any, userId);
        if (kit.brandColor) {
          facts.brandColor = kit.brandColor;
          facts.sources.push(`brand colour ${kit.brandColor}`);
        }
        if (kit.logoUrl) {
          facts.logoDataUri = await fetchLogo(kit.logoUrl);
          facts.sources.push(facts.logoDataUri ? 'logo from the brand kit' : `logo URL present but could not be fetched (${kit.logoUrl.slice(0, 60)})`);
        }
        if (!kit.brandColor && !kit.logoUrl) facts.sources.push('brand kit is empty — using defaults');
      } else {
        facts.sources.push('NOBOGENT_USER_ID missing, could not read the brand kit');
      }
    } catch (err: any) {
      facts.sources.push(`brand kit unreadable: ${String(err?.message || err).slice(0, 80)}`);
    }
  }

  if (has('use-offer')) {
    try {
      const res = await fetch(`${base}/rest/v1/properties?select=title,price,description&order=created_at.desc&limit=1`, { headers: H });
      const rows: any = await res.json().catch(() => []);
      const row = Array.isArray(rows) ? rows[0] : null;
      if (row?.title) {
        facts.offerTitle = String(row.title);
        facts.offerPrice = row.price != null ? String(row.price) : null;
        facts.sources.push(`offer "${row.title}"${row.price != null ? ` at ${row.price}` : ''} from properties`);
      } else {
        facts.sources.push('no rows in properties — pass --headline/--price explicitly');
      }
    } catch (err: any) {
      facts.sources.push(`properties unreadable: ${String(err?.message || err).slice(0, 80)}`);
    }
  }

  return facts;
}

/** Inline the logo so the SVG does not depend on the network at render time. */
async function fetchLogo(logoUrl: string): Promise<string | null> {
  const local = arg('logo');
  try {
    let bytes: Uint8Array | null = null;
    let mime = 'image/png';
    if (local && existsSync(local)) {
      bytes = new Uint8Array(readFileSync(local));
      mime = local.toLowerCase().endsWith('.jpg') || local.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : 'image/png';
    } else {
      const res = await fetch(local || logoUrl, { redirect: 'follow' });
      if (!res.ok) return null;
      mime = res.headers.get('content-type') || 'image/png';
      bytes = new Uint8Array(await res.arrayBuffer());
    }
    if (!bytes || bytes.length < 100) return null;
    return `data:${mime.split(';')[0]};base64,${Buffer.from(bytes).toString('base64')}`;
  } catch {
    return null;
  }
}

async function main() {
  const facts = await readFacts();

  const headline = arg('headline') || arg('title') || facts.offerTitle || 'Your headline here';
  const subheadline = arg('subheadline') || arg('subtitle') || '';
  const price = arg('price') || facts.offerPrice || '';
  const footer = arg('footer') || '';
  const eyebrow = arg('eyebrow') || '';
  const color = (arg('color') || facts.brandColor || '#1f2937').trim();

  /**
   * Fonts: the sandbox provision installs Noto Devanagari and Noto core, so both Latin and Devanagari
   * render. Listing the Hindi families first would break Latin-only posters on some builds, so Latin
   * leads and the Devanagari faces follow — every family in the list that exists is usable.
   */
  const FONT = "'Noto Sans', 'Noto Sans Devanagari', 'Tiro Devanagari Hindi', 'DejaVu Sans', sans-serif";

  const pad = Math.round(W * 0.075);
  const boxWidth = W - pad * 2;

  const headLines = wrap(headline, Math.max(10, Math.floor(boxWidth / (W * 0.075))), 3);
  const headSize = fitFontSize(headLines, boxWidth, Math.round(W * 0.115), Math.round(W * 0.055));
  const headLineHeight = Math.round(headSize * 1.18);

  const subLines = wrap(subheadline, Math.max(18, Math.floor(boxWidth / (W * 0.028))), 2);
  const subSize = Math.round(W * 0.034);
  const subLineHeight = Math.round(subSize * 1.4);

  const priceSize = Math.round(W * 0.05);
  const eyeSize = Math.round(W * 0.026);
  const footSize = Math.round(W * 0.024);

  /**
   * The badge is sized from the TEXT, not from the page.
   *
   * The first version added `pad` (7.5% of the width) to the text estimate, which made a short price sit
   * inside a badge half again as wide as it needed to be. Padding around text should be proportional to
   * the text, not to the canvas. (`priceSize` must be declared above this block — a `const` used before
   * its declaration is a runtime error, which is exactly how this was caught.)
   */
  const priceBadgePad = Math.round(priceSize * 1.1);
  const priceBadgeWidth = Math.min(boxWidth * 0.86, Math.round(price.length * priceSize * 0.62) + priceBadgePad * 2);
  const priceBadgeX = pad + Math.round(boxWidth * 0.06);
  const priceTextX = priceBadgeX + priceBadgePad;

  const headTop = Math.round(H * 0.42);
  const subTop = headTop + headLines.length * headLineHeight + Math.round(H * 0.02);
  const priceTop = subTop + subLines.length * subLineHeight + Math.round(H * 0.045);

  const logoBox = Math.round(W * 0.2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.3" y2="1">
      <stop offset="0%" stop-color="${escapeXml(color)}" stop-opacity="1"/>
      <stop offset="100%" stop-color="#0b0f14" stop-opacity="1"/>
    </linearGradient>
    <linearGradient id="glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#f59e0b" stop-opacity="0"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#bg)"/>
  <circle cx="${W * 0.82}" cy="${H * 0.16}" r="${W * 0.42}" fill="url(#glow)"/>
  <rect x="${pad}" y="${pad}" width="${boxWidth}" height="${H - pad * 2}" fill="none" stroke="#ffffff" stroke-opacity="0.14" stroke-width="2" rx="${Math.round(W * 0.03)}"/>
  ${facts.logoDataUri ? `<image href="${facts.logoDataUri}" x="${pad + Math.round(boxWidth * 0.06)}" y="${pad + Math.round(H * 0.05)}" width="${logoBox}" height="${logoBox}" preserveAspectRatio="xMidYMid meet"/>` : ''}
  ${eyebrow ? `<text x="${pad + Math.round(boxWidth * 0.06)}" y="${Math.round(H * 0.33)}" font-family="${FONT}" font-size="${eyeSize}" letter-spacing="${Math.round(eyeSize * 0.18)}" fill="#f59e0b" font-weight="700">${escapeXml(eyebrow.toUpperCase())}</text>` : ''}
  ${headLines
    .map(
      (line, i) =>
        `<text x="${pad + Math.round(boxWidth * 0.06)}" y="${headTop + i * headLineHeight}" font-family="${FONT}" font-size="${headSize}" fill="#ffffff" font-weight="800">${escapeXml(line)}</text>`
    )
    .join('\n  ')}
  ${subLines
    .map(
      (line, i) =>
        `<text x="${pad + Math.round(boxWidth * 0.06)}" y="${subTop + i * subLineHeight}" font-family="${FONT}" font-size="${subSize}" fill="#e5e7eb" font-weight="400" fill-opacity="0.92">${escapeXml(line)}</text>`
    )
    .join('\n  ')}
  ${price ? `<rect x="${priceBadgeX}" y="${priceTop - Math.round(priceSize * 0.95)}" width="${priceBadgeWidth}" height="${Math.round(priceSize * 1.9)}" rx="${Math.round(priceSize * 0.5)}" fill="#f59e0b"/><text x="${priceTextX}" y="${priceTop + Math.round(priceSize * 0.35)}" font-family="${FONT}" font-size="${priceSize}" fill="#111827" font-weight="800">${escapeXml(price)}</text>` : ''}
  ${footer ? `<text x="${pad + Math.round(boxWidth * 0.06)}" y="${H - pad - Math.round(H * 0.03)}" font-family="${FONT}" font-size="${footSize}" fill="#d1d5db" fill-opacity="0.85">${escapeXml(footer)}</text>` : ''}
</svg>`;

  const svgPath = out.replace(/\.png$/i, '') + '.svg';
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(svgPath, svg, 'utf8');

  const { default: sharp } = await import('sharp');
  await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(out);

  const meta = await sharp(out).metadata();

  console.log(
    JSON.stringify(
      {
        ok: true,
        out,
        svg: svgPath,
        size: `${meta.width}x${meta.height}`,
        headline: headLines.join(' / '),
        subheadline: subLines.join(' / '),
        price: price || null,
        color,
        logo: facts.logoDataUri ? 'embedded' : 'none',
        inferred: facts.sources,
        next: 'Look at the PNG with `see` before delivering it. If text is cut off, re-run with a shorter --headline or a smaller --size.',
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }));
  process.exit(1);
});
