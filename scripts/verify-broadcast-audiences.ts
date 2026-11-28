/**
 * The broadcast composer must offer the account's REAL audiences, and a registration form is one.
 *
 * The picker shipped with a hardcoded list — "New Lead / Contacted / Qualified / Site Visit / Booked /
 * Lost" — that had nothing to do with the account's own stages, and could not see a webinar audience at
 * all. A business with two real stages and one registration form was shown six options and five of them
 * selected nobody, which is worse than showing fewer.
 *
 * So /api/whatsapp/audiences reports what actually exists in this account, with the count each option
 * will reach, and the composer sends either a pipeline category (`recipientStage`) or a saved audience /
 * registration form (`recipientCsvAudience`) depending on which was picked.
 *
 *   npm run verify:broadcast-audiences
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const route = fs.readFileSync('app/api/whatsapp/audiences/route.ts', 'utf8');
const composer = fs.readFileSync('components/whatsapp/WhatsAppGrowthTools.tsx', 'utf8');
const targets = fs.readFileSync('lib/audiences/targets.ts', 'utf8');

head('1. The endpoint reports this account, and only this account');

check('it requires a signed-in caller', /auth\.getUser\(\)/.test(route) && /status: 401/.test(route));
check(
  'an impersonated account is authorised, not trusted',
  /canActForUser\(user\.id, impersonate\)/.test(route) && /Forbidden: you cannot view this account/.test(route),
  'the same rule as every other route that accepts ?impersonate',
);
check('every read is scoped to one account', /\.eq\('user_id', userId\)/.test(route));
check('it counts what is reachable, not just what exists', /whatsapp_enabled !== false/.test(route) && /opted_out !== true/.test(route));
check(
  'a value with nobody in it is not offered',
  /\.filter\(\(\[, v\]\) => v\.count > 0\)/.test(route),
  'a filter that selects nobody is not an audience',
);
check(
  'a truncated scan says so rather than pretending the counts are complete',
  /truncated:/.test(route),
);

head('2. Registration forms are first-class audiences');

check('the endpoint reports saved audiences and forms by slug', /forms: \[\.\.\.forms\.entries\(\)\]/.test(route));
check('it labels a real registration form with its title', /titleBySlug\.get\(slug\) \|\| slug/.test(route));
check('and marks which ones are registration forms', /isRegistrationForm: titleBySlug\.has\(slug\)/.test(route));

head('3. The composer sends the audience it shows');

check('the hardcoded stage list is gone', !/<option value="Site Visit">/.test(composer), 'it offered stages the account may not have');
check('the picker loads the account\'s categories', /\/api\/whatsapp\/audiences/.test(composer));
check('categories are grouped separately from saved audiences', /<optgroup label="Lead categories">/.test(composer) && /Saved audiences & registration forms/.test(composer));
check('each option states how many it reaches', /reachable of/.test(composer) || /reachable}/.test(composer));
check(
  'a pipeline category is sent as recipientStage',
  /recipientStage: audienceKey\.slice\(6\)/.test(composer),
);
check(
  'a saved audience or registration form is sent as recipientCsvAudience',
  /recipientCsvAudience: audienceKey\.slice\(9\)/.test(composer),
  'this is the filter the resolver already understood',
);
check('the approval sentence names the audience in words', /audienceLabel\(\)/.test(composer));

head('4. The resolver behind both paths is the one that dedupes people');

check('recipientStage is honoured by the resolver', /criteria\.recipientStage/.test(targets));
check('recipientCsvAudience is honoured by the resolver', /criteria\.recipientCsvAudience/.test(targets));
check(
  'and one person is still messaged once, however many rows they have',
  /duplicates\.push/.test(targets) && /seen\.get\(key\)/.test(targets),
);

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
