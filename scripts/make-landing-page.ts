/**
 * Build a landing page from arguments. One command, no credits, no model.
 *
 * WHY THIS IS A SCRIPT
 * --------------------
 * Building a page was measured at 23 steps, and almost none of it was judgement: fetch the reference,
 * read the brand kit, read the catalogue, write HTML, write CSS, check it renders, fix the meta tags,
 * copy the phone number into three places. The judgement is the WORDS and the offer — the rest is
 * templating, and a model doing templating is a model wasting steps and inventing markup.
 *
 * So the mechanical part is here: give it a headline, a subhead, bullets, a CTA and a phone number and
 * it writes a clean, responsive, self-contained page. The agent then reviews the copy and publishes.
 *
 * Output is a single `.html` file with inline CSS and no external requests except the logo, so it works
 * anywhere and cannot 404 on a missing stylesheet.
 *
 *     npx tsx /home/user/repo/scripts/make-landing-page.ts \
 *       --out /home/user/ws/out/diwali-page.html \
 *       --business "GNR Homes" --headline "Diwali Offer" --subheadline "Plots at Sector 82" \
 *       --bullet "Ready to move" --bullet "RERA approved" --bullet "Flexible payment plan" \
 *       --cta "Book a site visit" --phone "+919999999999" --color "#7c3aed" --logo <url>
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
/** Repeatable flag: `--bullet a --bullet b`. */
const argAll = (name: string): string[] => {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a === `--${name}` && argv[i + 1]) out.push(argv[i + 1]);
  });
  return out;
};

const outArg = arg('out');
if (!outArg) {
  console.error('--out is required, e.g. --out /home/user/ws/out/page.html');
  process.exit(2);
}
const out: string = outArg;

const business = arg('business') || 'Your Business';
const headline = arg('headline') || `${business}`;
const subheadline = arg('subheadline') || '';
const cta = arg('cta') || 'Get in touch';
const phone = (arg('phone') || '').replace(/[^\d+]/g, '');
const color = (arg('color') || '#7c3aed').trim();
const logo = arg('logo') || '';
const footer = arg('footer') || business;
const bullets = argAll('bullet').filter(Boolean);

const esc = (s: string) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const waHref = phone ? `https://wa.me/${phone.replace(/^\+/, '')}?text=${encodeURIComponent(`Hi ${business}, I'd like to know more.`)}` : '';
const telHref = phone ? `tel:${phone}` : '';

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${esc(headline)} · ${esc(business)}</title>
<meta name="description" content="${esc(subheadline || headline)}"/>
<style>
  :root{--brand:${esc(color)};--ink:#111827;--muted:#6b7280;--line:#e5e7eb;--bg:#ffffff}
  *{box-sizing:border-box}
  body{margin:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Noto Sans','Noto Sans Devanagari',sans-serif;color:var(--ink);background:var(--bg);line-height:1.55}
  .wrap{max-width:960px;margin:0 auto;padding:24px}
  header{display:flex;align-items:center;gap:12px;padding:16px 0}
  header img{height:44px;width:auto;object-fit:contain}
  header .name{font-weight:700;font-size:17px}
  .hero{padding:56px 0 40px;text-align:center}
  .hero h1{font-size:clamp(28px,5vw,46px);line-height:1.12;margin:0 0 14px;letter-spacing:-0.02em}
  .hero p{font-size:clamp(15px,2.2vw,19px);color:var(--muted);margin:0 auto;max-width:44ch}
  .cta{display:inline-block;margin-top:26px;background:var(--brand);color:#fff;text-decoration:none;font-weight:600;padding:14px 26px;border-radius:999px}
  .cta.secondary{background:transparent;color:var(--brand);border:1.5px solid var(--brand);margin-left:8px}
  ul.points{list-style:none;padding:0;margin:36px auto 0;max-width:620px;display:grid;gap:12px}
  ul.points li{display:flex;gap:10px;align-items:flex-start;padding:14px 16px;border:1px solid var(--line);border-radius:14px;text-align:left}
  ul.points li::before{content:"";flex:0 0 18px;height:18px;margin-top:3px;border-radius:999px;background:var(--brand);opacity:.18;box-shadow:inset 0 0 0 2px var(--brand)}
  footer{margin-top:52px;padding:22px 0;border-top:1px solid var(--line);color:var(--muted);font-size:13px;display:flex;gap:12px;flex-wrap:wrap;justify-content:space-between}
  footer a{color:inherit}
  @media(max-width:560px){.cta.secondary{margin-left:0;margin-top:10px}.hero{padding:36px 0 26px}}
</style>
</head>
<body>
<div class="wrap">
  <header>
    ${logo ? `<img src="${esc(logo)}" alt="${esc(business)}"/>` : ''}
    <span class="name">${esc(business)}</span>
  </header>

  <section class="hero">
    <h1>${esc(headline)}</h1>
    ${subheadline ? `<p>${esc(subheadline)}</p>` : ''}
    <div>
      ${waHref ? `<a class="cta" href="${esc(waHref)}">${esc(cta)}</a>` : `<a class="cta" href="#contact">${esc(cta)}</a>`}
      ${telHref ? `<a class="cta secondary" href="${esc(telHref)}">Call us</a>` : ''}
    </div>
    ${bullets.length ? `<ul class="points">${bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>` : ''}
  </section>

  <footer id="contact">
    <span>${esc(footer)}</span>
    ${phone ? `<a href="${esc(telHref)}">${esc(phone)}</a>` : ''}
  </footer>
</div>
</body>
</html>`;

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, html, 'utf8');

console.log(
  JSON.stringify(
    {
      ok: true,
      out,
      bytes: html.length,
      headline,
      subheadline: subheadline || null,
      bullets: bullets.length,
      cta,
      phone: phone || null,
      logo: logo || null,
      color,
      next: 'Review the WORDING (it is the only thing this script cannot judge), then publish through app/api/landing-page/generate and curl the live URL to prove it is up.',
    },
    null,
    2
  )
);
