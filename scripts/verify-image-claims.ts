/**
 * verify:image-claims — the money guard must be right in BOTH directions.
 *
 * A guard that refuses honest briefs costs a whole job (measured: 1 of 8 creatives, after
 * four rewordings). A guard that lets an invented price through is worse. So every case
 * below is a real sentence from a real brief, with the answer spelled out.
 *
 * Run: npm run verify:image-claims
 */

import { scanClaims, findUnverifiedClaims, factNumbers, auditPromptNumbers } from '../lib/agent/tools/skills/image/claims';

let failed = 0;
let checked = 0;

function check(label: string, actual: unknown, expected: unknown) {
  checked += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failed += 1;
    console.error(`  FAIL  ${label}\n        expected ${e}\n        actual   ${a}`);
  }
}

function claimsOf(brief: string, facts?: Record<string, unknown> | null) {
  return findUnverifiedClaims(brief, facts ?? null);
}

// ─── 1. The bug that cost the funnel job: ordinary words ending in "rs" ──────
console.log('\nno false positives on prose');
check('builders, brokers and developers',
  claimsOf('for Indian real estate builders, brokers and developers'), []);
check('same, no commas',
  claimsOf('for Indian real estate builders and developers'), []);
check('brokers alone',
  claimsOf('built for brokers'), []);
check('owners, sellers',
  claimsOf('useful to owners, sellers and partners'), []);
check('sentence ending in developers.',
  claimsOf('We build for developers. That is the audience.'), []);
check('"rs" inside a longer word',
  claimsOf('supercars and motorsport'), []);

// ─── 2. Real money is still caught ──────────────────────────────────────────
console.log('\nmoney is still caught');
check('₹999 with no facts', claimsOf('Only ₹999 to start'), ['₹999']);
check('Rs. 1,499 raw', claimsOf('Pay Rs. 1,499 today'), ['Rs. 1,499']);
check('INR 2499', claimsOf('Priced at INR 2499'), ['INR 2499']);
check('trailing rs', claimsOf('just 999 rs'), ['999 rs']);
check('crore without symbol', claimsOf('a 1.2 crore flat'), ['1.2 crore']);
check('attached scale', claimsOf('starting at 50k'), ['50k']);
check('₹1.2 Cr + mrp', claimsOf('MRP 1999 only'), ['MRP 1999']);

// ─── 3. The same money, backed by facts, passes ─────────────────────────────
console.log('\nfacts satisfy the claim');
const priceFacts = { price: '₹999', offer: '7-day trial' };
check('₹999 backed', claimsOf('Only ₹999 to start', priceFacts), []);
check('Rs. 999 backed by ₹999', claimsOf('Pay Rs. 999 today', priceFacts), []);
check('999 rs backed', claimsOf('just 999 rs', priceFacts), []);
check('₹1.2 Cr backed', claimsOf('a 1.2 Cr flat', { price: '₹1.2 Cr' }), []);
check('1.2 crore backed by ₹1.2 Cr', claimsOf('a 1.2 crore flat', { price: '₹1.2 Cr' }), []);
check('50k backed', claimsOf('starting at 50k', { setup: '₹50,000' }), []);

// ─── 4. The funnel's own figures ────────────────────────────────────────────
console.log('\nthe funnel figures');
const funnelFacts = {
  neverCalled: '1,477',
  totalLeads: '1,687',
  price: '₹999',
  offer: '7-day trial',
  brand: 'Nobogent',
};
check('1,477 and 1,687 backed',
  claimsOf('humare apne CRM mein 1,687 leads, aur 1,477 ko call hi nahi gaya. ₹999 for a 7-day trial.', funnelFacts), []);
check('bare numbers are not money claims',
  claimsOf('humare apne CRM mein 1,687 leads, aur 1,477 ko call hi nahi gaya.'), []);

// ─── 5. Percentages ────────────────────────────────────────────────────────
console.log('\npercentages');
check('50% off', claimsOf('50% off this week'), ['50%']);
check('50 percent', claimsOf('save 50 percent'), ['50 percent']);
check('0% backed', claimsOf('0% interest', { rate: '0%' }), []);

// ─── 6. Phone numbers ──────────────────────────────────────────────────────
console.log('\nphone numbers');
check('10 digits caught', claimsOf('call 9872669935 now'), ['9872669935']);
check('+91 spaced caught', claimsOf('call +91 98726 69935 now'), ['+91 98726 69935']);
check('+91 spaced backed', claimsOf('call +91 98726 69935 now', { phone: '+91 98726 69935' }), []);
check('country code backed by bare 10', claimsOf('call +91 98726 69935', { phone: '9872669935' }), []);

// ─── 7. The prefix bug in the old matcher ──────────────────────────────────
console.log('\nexact matching, not substring');
check('147 must NOT pass as 1,477', claimsOf('147 leads', { neverCalled: '1,477' }), []);
check('14 must NOT pass as 1,477', claimsOf('₹14', { price: '₹1,477' }), ['₹14']);
check('1,477 passes exactly', claimsOf('₹1,477', { price: '₹1,477' }), []);

// ─── 8. Number-shaped things that are not claims ───────────────────────────
console.log('\nnot claims');
check('2 BHK / 3 BHK', claimsOf('2 BHK and 3 BHK flats'), []);
check('times of day', claimsOf('enquiry at 9:40 pm, reply at 11:15 pm'), []);
check('24x7', claimsOf('support 24x7'), []);
check('ratios', claimsOf('compose for 4:5 then 1:1'), []);
check('"5 m wide road" is not money', claimsOf('a 5 m wide road'), []);
check('sector numbers', claimsOf('Sector 82, Mohali'), []);
check('years', claimsOf('building since 1984'), []);
check('empty brief', claimsOf(''), []);

// ─── 9. Lexer sanity: claims carry a kind and a position ───────────────────
console.log('\nscanner output');
const scanned = scanClaims('Pay ₹999 today, 50% off, call +91 98726 69935');
check('three claims found', scanned.length, 3);
check('kinds in order', scanned.map((c) => c.kind), ['money', 'percentage', 'phone']);
check('money amount', scanned[0].amount, '999');
check('percentage amount', scanned[1].amount, '50');
check('phone digits', scanned[2].amount, '919872669935');
check('scale expansion', scanClaims('1.2 cr')[0].expanded, '12000000');

// ─── 10. Fact indexing ────────────────────────────────────────────────────
console.log('\nfact index');
const idx = factNumbers({ price: '₹1.2 Cr', phone: '+91 98726 69935', note: 'no numbers here' });
check('crore expands in the index', idx.has('12000000'), true);
check('raw amount in the index', idx.has('1.2'), true);
check('phone full run indexed', idx.has('919872669935'), true);
check('phone tail indexed', idx.has('9872669935'), true);

// ─── 11. The assembled prompt audit ───────────────────────────────────────
console.log('\nprompt audit');
const prompt = 'BRIEF: a poster with ₹999 and 1,477 leads.\nVERIFIED FACTS:\n- price: ₹999';
check('query flag only for the unbacked number',
  auditPromptNumbers(prompt, { price: '₹999' }).map((c) => c.raw), ['1,477']);
check('nothing flagged when backed',
  auditPromptNumbers(prompt, { price: '₹999', neverCalled: '1,477' }).map((c) => c.raw), []);

// ─── 12. End to end: the brief that actually failed in production ──────────
import { buildImagePrompt, findUnverifiedClaims as promptFind } from '../lib/agent/tools/skills/image/prompt';

const FUNNEL_BRIEF = [
  'A static Meta ad creative for Nobogent — an AI marketing department for Indian real estate builders, brokers and developers',
  'This creative is about one pain point only: leads that never get called',
  '',
  'Content, in this exact hierarchy:',
  "1. 'Lead aayi.' then 'Call kabhi nahi gaya.'",
  "2. then one very large gold numeral '1,477' with a caption line: 'leads never called — out of 1,687 in our own CRM'",
  "3. then a small gold chip: '₹999 for a 7-day trial'",
  '',
  'Render every numeral and every price exactly as written.',
].join('\n');

console.log('\nend to end');
check('the production brief no longer refuses',
  promptFind(FUNNEL_BRIEF, funnelFacts), []);

let built = 'built';
try {
  buildImagePrompt({ brief: FUNNEL_BRIEF, facts: funnelFacts, aspectRatio: '1:1' });
} catch (e) {
  built = `threw: ${(e as Error).message.slice(0, 90)}`;
}
check('buildImagePrompt returns a prompt for it', built, 'built');

// An invented price in the same brief must still be refused.
check('an invented price in the same brief is still refused',
  promptFind(FUNNEL_BRIEF.replace('₹999 for a 7-day trial', '₹499 for a 7-day trial'), funnelFacts), ['₹499']);

let refused = 'NOT REFUSED';
try {
  buildImagePrompt({
    brief: FUNNEL_BRIEF.replace('₹999 for a 7-day trial', '₹499 for a 7-day trial'),
    facts: funnelFacts,
    aspectRatio: '1:1',
  });
} catch (e) {
  refused = (e as Error).name === 'InventedFactError' ? 'refused' : `wrong error: ${(e as Error).name}`;
}
check('buildImagePrompt refuses it', refused, 'refused');

// The assembled prompt: every number in it must trace to facts or the canvas size.
const assembled = buildImagePrompt({ brief: FUNNEL_BRIEF, facts: funnelFacts, aspectRatio: '1:1' });
const stray = auditPromptNumbers(assembled, funnelFacts, ['1080', '1350', '1920', '4:5', '1:1', '9:16', '16:9']);
check('no untraceable number reaches the provider',
  stray.map((c) => c.raw), []);

console.log(`\n${checked - failed}/${checked} checks passed`);
if (failed > 0) {
  console.error(`\n${failed} FAILED — the claim scanner is not safe to ship.\n`);
  process.exit(1);
}
console.log('claim scanner OK\n');
