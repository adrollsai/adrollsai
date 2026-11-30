/**
 * "Gulnar Serene" must find "Gulnaar Serene".
 *
 * The real case, from a real owner session on 30 Nov:
 *   owner typed   "Gulnar Serene"        (one a)
 *   catalogue has "Gulnaar Serene"       (two a's, live, with a Meta campaign running)
 *   agent said    "Gulnar Serene is not in your catalogue"
 * …after five hand-written search scripts, and then built a poster that could not name the project.
 *
 * Both spellings below are copied from the account, not invented, and the row shape is the row shape:
 * the name is inside `configurations` as JSON, because `properties` has no tags column.
 *
 *   npm run verify:catalogue
 */
import { findCatalogueMatches, foldName, judgeMatches, nameScore, CATALOGUE_LOOKUP_RULE } from '../lib/catalog/find-product';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean | string, detail = ''): void {
  if (ok === true) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(`${name}${ok === false ? '' : `: ${ok}`}`);
    console.log(`  FAIL  ${name}${ok === false ? '' : ` — ${ok}`}${detail ? ` ${detail}` : ''}`);
  }
}

/** Exactly as the database stores them. */
const CATALOGUE = [
  {
    id: '3c759321',
    title: '4+1BHK Luxury Apartment',
    description: 'This premium RERA-approved residential development offers…',
    configurations: JSON.stringify({ tags: ['Gulnaar Zenium'], auto_gen_settings: { dimensions: '3:4' } }),
  },
  {
    id: '08d15430',
    title: 'Low-density Premium Residential Living',
    description: 'This premium low-density residential community is designed for those…',
    configurations: JSON.stringify({ tags: ['Gulnaar Serene'], auto_gen_settings: { dimensions: '3:4' } }),
  },
  {
    id: 'aaaa1111',
    title: '3BHK Builder Floor',
    description: 'Ready to move, Sector 79.',
    configurations: JSON.stringify({ tags: ['Noble Aurelia'] }),
  },
];

console.log('\n── the measured failure ──');
{
  const m = findCatalogueMatches('Gulnar Serene', CATALOGUE);
  check('"Gulnar Serene" finds something at all', m.length > 0, `${m.length} match(es)`);
  check('the top match is the Gulnaar Serene row', m[0]?.row.id === '08d15430', `got ${m[0]?.row.id ?? 'nothing'}`);
  check('it matched on the TAG, which is where the name lives', m[0]?.source === 'tag', `matched on ${m[0]?.source}`);
  check('the match is confident enough to act on without asking', judgeMatches(m) === 'found', judgeMatches(m));
  check('the title is generic and would never have matched', !/gulna/i.test(CATALOGUE[1].title));
}

console.log('\n── the near-miss that caused it ──');
check('a doubled letter does not matter: gulnaar === gulnar', foldName('Gulnaar Serene') === foldName('Gulnar Serene'), foldName('Gulnaar Serene'));
check('exact match scores 1', nameScore('Gulnaar Serene', 'Gulnaar Serene') === 1);
check('one dropped letter still scores high', nameScore('Gulnar Serene', 'Gulnaar Serene') >= 0.8, String(nameScore('Gulnar Serene', 'Gulnaar Serene')));
check('the other project is not confused with it', nameScore('Gulnar Serene', 'Gulnaar Zenium') < 0.8, String(nameScore('Gulnar Serene', 'Gulnaar Zenium')));

console.log('\n── it must not become a name-guessing machine ──');
check('an unrelated project is not offered as a match', findCatalogueMatches('Palm Grove Residency', CATALOGUE).every((m) => m.score < 0.8));
{
  const partial = findCatalogueMatches('Serene', CATALOGUE);
  check('searching one distinctive word finds the row that carries it', partial[0]?.row.id === '08d15430', `got ${partial[0]?.matchedOn ?? 'nothing'}`);
}
check('nothing in the catalogue is "none"', judgeMatches(findCatalogueMatches('Palm Grove Residency', CATALOGUE)) === 'none');
check('a one-word generic query does not silently pick a row', judgeMatches(findCatalogueMatches('Apartment', CATALOGUE)) !== 'found');
/**
 * The live catalogue has TWO Gulnaar projects. Found by running the matcher against the real rows:
 * "Gulnar" scores both at 0.85, so acting on the top one means confidently choosing the wrong project.
 */
{
  const bare = findCatalogueMatches('Gulnar', CATALOGUE);
  check('a bare "Gulnar" is ambiguous, not a confident pick', judgeMatches(bare) === 'ambiguous', `${bare.map((m) => `${m.matchedOn}:${m.score.toFixed(2)}`).join(' vs ')}`);
  check('…but it still surfaces both projects', bare.length === 2, `${bare.length} matches`);
  // The full name breaks the tie, which is the whole point.
  check('the full name breaks the tie and is confident', judgeMatches(findCatalogueMatches('Gulnar Serene', CATALOGUE)) === 'found');
  check('and the other one is still reachable by its own name', judgeMatches(findCatalogueMatches('Gulnar Zenium', CATALOGUE)) === 'found');
}

console.log('\n── spellings owners actually type ──');
const typed = ['Gulnar Serene', 'gulnar serene', 'GUINAAR SERENE', 'Gulnaar-Serene', 'gulnar serne', 'Gulnarr Serene'];
for (const t of typed) {
  const m = findCatalogueMatches(t, CATALOGUE);
  check(`"${t}" → the Gulnaar Serene row`, m[0]?.row.id === '08d15430', `got ${m[0]?.matchedOn ?? 'nothing'} (${m[0]?.score?.toFixed(2) ?? '-'})`);
}

console.log('\n── the instruction agrees with the code ──');
check('the rule names configurations.tags', /configurations\.tags/.test(CATALOGUE_LOOKUP_RULE));
check('the rule points at this module', /lib\/catalog\/find-product\.ts/.test(CATALOGUE_LOOKUP_RULE));
check('the rule forbids concluding the project does not exist', /never tell an owner their own project does not exist|do not conclude their project does not exist/i.test(CATALOGUE_LOOKUP_RULE));
check('the rule forbids the five-script spiral', /One lookup, not five/i.test(CATALOGUE_LOOKUP_RULE));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nwhat failed:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('');
if (failed) process.exit(1);
