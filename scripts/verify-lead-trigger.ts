/**
 * "When a lead arrives" has to be a real event, and it has to be the right leads.
 *
 * For as long as the new-lead trigger existed, nothing fired it: `trigger_crm_lead` could be planned,
 * scheduled and delivered, and no lead-creating path in the product ever called it. So the most natural
 * automation in the world — when a lead comes in, message them — was a diagram.
 *
 * Four sources now fire it, and two deliberately do not. This gate holds that line, because the failure
 * modes are asymmetric and both are bad:
 *
 *   forgot to wire a source  → the automation silently never runs for that source
 *   wired a BULK importer    → a 16,000-row import starts sixteen thousand sequences at once
 *
 *   npm run verify:lead-trigger
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? `  — ${detail}` : ''}`);
  }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 54 - t.length))}`);

const read = (p: string) => fs.readFileSync(p, 'utf8');

head('every source that creates ONE lead fires it');

{
  const sources: Array<[string, string, RegExp]> = [
    ['app/api/shared/landing-page/lead/route.ts', 'landing-page form', /fireNewLeadFlow\(supabaseAdmin, \{[\s\S]{0,200}?leadId: newLead\.id/],
    ['app/api/webhooks/housing/[token]/route.ts', 'portal webhook', /fireNewLeadFlow\(supabaseAdmin, \{[\s\S]{0,240}?leadId: savedLeadId/],
    ['app/api/webhooks/facebook/route.ts', 'Meta lead ads (webhook)', /fireNewLeadFlow\(supabaseAdmin, \{[\s\S]{0,240}?leadId: savedLead\.id[\s\S]{0,120}?campaignId: campaignId/],
    ['app/api/cron/sync-meta-leads/route.ts', 'Meta lead ads (polling)', /fireNewLeadFlow\(supabaseAdmin, \{[\s\S]{0,240}?leadId: savedLead\.id[\s\S]{0,120}?campaignId: campaignId/],
  ];
  for (const [file, label, pattern] of sources) {
    const src = read(file);
    check(`${label} fires the new-lead trigger`, pattern.test(src), file);
    check(
      `  …and cannot fail the request it is in`,
      /try \{[\s\S]{0,120}fireNewLeadFlow[\s\S]{0,700}catch/.test(src),
      'a broken automation must not fail a form submission or Meta’s webhook',
    );
  }
}

head('bulk data arriving is NOT a lead arriving');

{
  const bulk: Array<[string, string]> = [
    ['lib/leads/import-spreadsheet.ts', 'spreadsheet import'],
    ['app/api/crm/sync/route.ts', 'CRM bulk sync'],
  ];
  for (const [file, label] of bulk) {
    check(`${label} does not fire it`, !/fireNewLeadFlow/.test(read(file)), file);
  }
  check(
    'and the reason is written where the next person will read it',
    /CSV \/ spreadsheet imports and CRM bulk sync/.test(read('lib/flows/lead-events.ts')),
  );
}

head('one arrival is one run');

{
  const bridge = read('lib/flows/lead-events.ts');
  check('the run key is derived from the lead, not the clock', /runKey: `lead:\$\{event\.leadId\}`/.test(bridge));
  check('a missing lead or user is refused, not guessed', /no user or lead id/.test(bridge));
  check('failure is logged and reported, never thrown', /catch \(err: any\)/.test(bridge) && /error: message/.test(bridge));
  check('it fires trigger_crm_lead specifically', /trigger: 'trigger_crm_lead'/.test(bridge));
}

head('campaign scope matches what the lead actually carries');

{
  const ingress = read('lib/flows/ingress.ts');
  check('the event type carries a source label', /source\?: string \| null;/.test(ingress));
  check(
    'a scoped flow matches the campaign id OR the source label',
    /const candidates = \[String\(event\.campaignId \?\? ''\)\.trim\(\), String\(event\.source \?\? ''\)\.trim\(\)\]/.test(ingress),
    'Meta leads carry a campaign id; a landing page carries its own slug',
  );
  check('matching is exact, never a substring', /candidates\.includes\(wanted\)/.test(ingress) && !/includes\(wanted\)[\s\S]{0,40}indexOf/.test(ingress));
  check(
    'and a lead that names neither says so instead of matching everything',
    /names no campaign and no source/.test(ingress),
  );
  check('the campaign is still back-filled from the lead when no flow filters on it', /select\('campaign_id'\)/.test(ingress));
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
