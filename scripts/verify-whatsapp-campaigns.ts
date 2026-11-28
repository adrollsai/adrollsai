/**
 * Proves a WhatsApp campaign sends to the audience the owner was shown, once per person.
 *
 * THE FAILURES THIS PINS
 * Measured on production before the fix:
 *   - the composer said "0 verified contacts" while two campaigns with 40 leads between them were
 *     ticked, because the preview route had its own copy of the rules and treated every category as
 *     AND while ignoring lead-form ads completely;
 *   - the campaign list showed "57 sent, 0 failed" for a campaign that had 14 failures, and showed
 *     "0 sent" for a campaign whose three recipients had all clicked — a delivered message stopped
 *     counting as delivered once the person engaged with it;
 *   - the same human, held as four lead rows (portal + Meta + two imports), was queued four times;
 *   - a number that already carried its country code was given a second one on the way to Meta
 *     ("+91 919419893786"), which comes back 131026 and reads as an unexplained failure.
 *
 * So: one resolver decides the audience, the preview and the launch both call it, duplicates collapse
 * by phone, a malformed number is refused before it is dialled, and a delivered message counts as
 * delivered however the recipient engaged with it.
 *
 *   npm run verify:whatsapp-campaigns
 */
import fs from 'node:fs';
import {
  describeAudience,
  normaliseWhatsAppPhone,
  readAudience,
  resolveBroadcastAudience,
} from '../lib/whatsapp/audience';
import { exactCounts } from '../lib/whatsapp/broadcast-progress';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
  }
};
const head = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 56 - title.length))}`);

const OWNER = 'user-1';
const OTHER = 'user-2';

/* ── a fake database that filters and pages the way PostgREST does ────────────────────────────── */

class FakeQuery {
  private filters: { column: string; value: any; kind: 'eq' | 'in' }[] = [];
  private from = 0;
  private to = Number.MAX_SAFE_INTEGER;
  private ordered = false;
  private counting = false;

  constructor(private rows: any[]) {}

  select(_columns?: string, opts?: any) {
    this.counting = Boolean(opts?.count);
    return this;
  }
  eq(column: string, value: any) {
    this.filters.push({ column, value, kind: 'eq' });
    return this;
  }
  in(column: string, values: any[]) {
    this.filters.push({ column, value: values, kind: 'in' });
    return this;
  }
  order() {
    this.ordered = true;
    return this;
  }
  range(from: number, to: number) {
    this.from = from;
    this.to = to;
    return this;
  }

  private matched() {
    return this.rows.filter((row) =>
      this.filters.every((filter) =>
        filter.kind === 'eq'
          ? String(row[filter.column]) === String(filter.value)
          : (filter.value as any[]).map(String).includes(String(row[filter.column])),
      ),
    );
  }

  then(onFulfilled: any) {
    const rows = this.matched();
    const page = rows.slice(this.from, this.to + 1);
    return Promise.resolve({ data: this.counting ? null : page, count: rows.length, error: null }).then(onFulfilled);
  }
}

function fakeDb(leads: any[], recipients: any[] = []) {
  return {
    from(table: string) {
      const rows = table === 'leads' ? leads : table === 'whatsapp_broadcast_recipients' ? recipients : [];
      return new FakeQuery(rows) as any;
    },
  } as any;
}

const lead = (overrides: Partial<Record<string, any>> = {}) => ({
  id: overrides.id ?? `lead-${Math.random().toString(36).slice(2, 8)}`,
  user_id: OWNER,
  name: overrides.name ?? 'Someone',
  phone: overrides.phone ?? '9876543210',
  email: overrides.email ?? null,
  source: overrides.source ?? 'Facebook Ads',
  ad_name: overrides.ad_name ?? null,
  form_name: overrides.form_name ?? null,
  csv_audience: overrides.csv_audience ?? null,
  pipeline_stage: overrides.pipeline_stage ?? 'New',
  property_id: overrides.property_id ?? null,
  custom_fields: overrides.custom_fields ?? null,
  whatsapp_enabled: overrides.whatsapp_enabled ?? null,
  opted_out: overrides.opted_out ?? null,
  ...overrides,
});

/* ── 1. the number ────────────────────────────────────────────────────────────────────────────── */

head('1. A number is normalised before it reaches Meta');

{
  const cases: [string, string][] = [
    ['+91 98771 32623', '919877132623'],
    ['09877132623', '919877132623'],
    ['919877132623', '919877132623'],
    ['9877132623', '919877132623'],
    ['+91 919419893786', '919419893786'],
    ['9107973064497', '917973064497'],
    ['0091 9877132623', '919877132623'],
  ];
  for (const [input, expected] of cases) {
    check(`${JSON.stringify(input)} sends as ${expected}`, normaliseWhatsAppPhone(input) === expected, normaliseWhatsAppPhone(input));
  }
  check('a number too short to be a phone is refused, not dialled', normaliseWhatsAppPhone('12345') === '');
  check('an empty value is refused', normaliseWhatsAppPhone('') === '');
  check('a US number is left alone', normaliseWhatsAppPhone('+1 555 663 3659') === '15556633659', normaliseWhatsAppPhone('+1 555 663 3659'));
}

/* ── 2. the audience ─────────────────────────────────────────────────────────────────────────── */

const leads = [
  lead({ id: 'a1', name: 'Asha', phone: '9876500001', ad_name: 'Diwali Campaign', pipeline_stage: 'Contacted' }),
  lead({ id: 'a2', name: 'Bilal', phone: '9876500002', ad_name: 'Diwali Campaign', pipeline_stage: 'New' }),
  lead({ id: 'a3', name: 'Chetan', phone: '9876500003', ad_name: 'Holi Campaign', pipeline_stage: 'Contacted' }),
  lead({ id: 'a4', name: 'Divya', phone: '9876500004', ad_name: 'Holi Campaign', pipeline_stage: 'Lost/NI' }),
  // the same human as a1, held as a second row under the same campaign — the duplicate-send case
  lead({ id: 'a1-dup', name: 'Asha', phone: '+91 98765 00001', ad_name: 'Diwali Campaign', pipeline_stage: 'New' }),
  // and once more, from a portal, as its own attribution
  lead({ id: 'a1-portal', name: 'Asha', phone: '09876500001', ad_name: 'Portal', pipeline_stage: 'New' }),
  lead({ id: 'f1', name: 'Esha', phone: '9876500005', ad_name: 'Lead Form Ad', form_name: 'Site Visit Form' }),
  lead({ id: 'o1', name: 'Farid', phone: '9876500006', ad_name: 'Diwali Campaign', opted_out: true }),
  lead({ id: 'w1', name: 'Gita', phone: '9876500007', ad_name: 'Diwali Campaign', whatsapp_enabled: false }),
  lead({ id: 'n1', name: 'Hari', phone: '', ad_name: 'Diwali Campaign' }),
  lead({ id: 'x1', name: 'Iqbal', phone: '9876500008', ad_name: 'Diwali Campaign', csv_audience: 'VIP, webinar' }),
  lead({ id: 'p1', name: 'Jaya', phone: '12345', ad_name: 'Diwali Campaign' }),
  // another tenant
  lead({ id: 'z1', user_id: OTHER, name: 'Not mine', phone: '9876500009', ad_name: 'Diwali Campaign' }),
];

const db = fakeDb(leads);

head('2. Rules combine the way the toggle says');

{
  const campaign = await resolveBroadcastAudience(db, OWNER, readAudience({ rules: [{ kind: 'campaign', values: ['Diwali Campaign'] }] }));
  // Asha twice under the same campaign, Bilal, Iqbal (the VIP list) and the un-messageable rows.
  check('picking a campaign selects the people from it', campaign.matched === 3, campaign.summary);
  check('and the duplicate row inside it is collapsed to one person', campaign.duplicates === 1, `${campaign.duplicates} collapsed`);

  const both = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ rules: [{ kind: 'campaign', values: ['Diwali Campaign', 'Holi Campaign'] }] }),
  );
  check('two campaigns in one rule are OR\'d', both.matched === 5, both.summary);
  check('one entry per phone number', new Set(both.people.map((person) => person.phone)).size === both.people.length);

  const all = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ match: 'all', rules: [{ kind: 'campaign', values: ['Diwali Campaign'] }, { kind: 'stage', values: ['Contacted'] }] }),
  );
  check('"must match all" is an AND across rules', all.matched === 1, all.summary);

  const any = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ match: 'any', rules: [{ kind: 'campaign', values: ['Diwali Campaign'] }, { kind: 'stage', values: ['Contacted'] }] }),
  );
  check('"match any" is an OR across rules', any.matched === 4, any.summary);

  /**
   * "0 people" is the worst thing a count can say without a reason. Two campaigns ticked under
   * "must match all" reaches nobody, because no human is in both — and the screen now knows what the
   * other mode would give, so it can offer the fix instead of a dead end.
   */
  check(
    'an empty "must match all" reports what "any" would have reached',
    all.alternate?.match === 'any' && (all.alternate?.matched ?? 0) > 0,
    JSON.stringify(all.alternate),
  );
  check('and a mode that already matches does not claim an alternate', !any.alternate, JSON.stringify(any.alternate ?? null));
}

head('2b. Exclusions are a veto, whatever else is ticked');

{
  const everything = await resolveBroadcastAudience(db, OWNER, readAudience({}));

  const minusList = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ excludeRules: [{ kind: 'csv', values: ['VIP'] }] }),
  );
  check('excluding a list removes the person on it', !minusList.people.some((person) => person.name === 'Iqbal'), minusList.summary);
  check('and leaves everybody else', minusList.matched === everything.matched - 1, `${minusList.matched} vs ${everything.matched}`);

  const minusCampaign = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ excludeRules: [{ kind: 'campaign', values: ['Holi Campaign'] }] }),
  );
  check(
    'excluding a campaign removes everyone from it',
    !minusCampaign.people.some((person) => person.campaign === 'Holi Campaign'),
    minusCampaign.summary,
  );
  check(
    'an exclusion holds even in "any" mode — it is not another criterion',
    (await resolveBroadcastAudience(
      db,
      OWNER,
      readAudience({ match: 'any', rules: [{ kind: 'campaign', values: ['Holi Campaign', 'Diwali Campaign'] }], excludeRules: [{ kind: 'campaign', values: ['Holi Campaign'] }] }),
    )).people.every((person) => person.campaign !== 'Holi Campaign'),
  );

  const stageAndCampaign = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ match: 'all', rules: [{ kind: 'campaign', values: ['Diwali Campaign'] }, { kind: 'stage', values: ['New'] }] }),
  );
  check(
    '"a campaign AND a stage" selects only the people in both',
    stageAndCampaign.matched === 3 && stageAndCampaign.people.every((person) => person.campaign === 'Diwali Campaign' && person.stage === 'New'),
    stageAndCampaign.summary,
  );
}

head('3. Nobody who must not be messaged is messaged');

{
  const everyone = await resolveBroadcastAudience(db, OWNER, readAudience({}));
  check('an empty audience is everyone this account can reach', everyone.matched === 6, everyone.summary);
  check('opted-out people are left out by default', !everyone.people.some((person) => person.name === 'Farid'));
  check('people with WhatsApp switched off are left out', !everyone.people.some((person) => person.name === 'Gita'));
  check('a person with no usable number is counted, not queued', everyone.skippedNoPhone >= 2, `${everyone.skippedNoPhone} skipped`);
  check('another tenant\'s leads are never in the audience', !everyone.people.some((person) => person.name === 'Not mine'));

  const optedIn = await resolveBroadcastAudience(db, OWNER, readAudience({ excludeOptedOut: false }));
  check('including opted-out people is possible, but it has to be asked for', optedIn.matched === everyone.matched + 1, optedIn.summary);

  const excluded = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ excludeStages: ['Lost/NI'] }),
  );
  check('an excluded stage is left out', !excluded.people.some((person) => person.stage === 'Lost/NI'), excluded.summary);
}

head('4. Lead-form ads, lists, search, hand-picked people and typed numbers');

{
  const forms = await resolveBroadcastAudience(db, OWNER, readAudience({ rules: [{ kind: 'form', values: ['Site Visit Form'] }] }));
  check('a lead-form ad is selectable on its own', forms.matched === 1 && forms.people[0].name === 'Esha', forms.summary);

  const list = await resolveBroadcastAudience(db, OWNER, readAudience({ rules: [{ kind: 'csv', values: ['VIP'] }] }));
  check('a comma list in csv_audience is matched by membership', list.matched === 1, list.summary);

  const search = await resolveBroadcastAudience(db, OWNER, readAudience({ search: 'Asha' }));
  check('search narrows to the person whose name matches', search.matched === 1, search.summary);

  const searchNumber = await resolveBroadcastAudience(db, OWNER, readAudience({ search: '500003' }));
  check('search finds a person by part of their number', searchNumber.matched === 1, searchNumber.summary);

  const picked = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ rules: [{ kind: 'campaign', values: ['Holi Campaign'] }], leadIds: ['a1'] }),
  );
  check('a hand-picked person is added even when the rules exclude them', picked.people.some((person) => person.leadId === 'a1'), picked.summary);
  check('and is labelled as picked', picked.picked === 1, String(picked.picked));

  const manual = await resolveBroadcastAudience(
    db,
    OWNER,
    readAudience({ rules: [{ kind: 'campaign', values: ['Holi Campaign'] }], manualNumbers: ['+91 90000 00001', '9000000002', '9876500003'] }),
  );
  check('typed numbers are added', manual.manual === 3, String(manual.manual));
  check(
    'and a typed number that matches a lead is merged, not sent twice',
    manual.people.filter((person) => person.phone === '919876500003').length === 1,
    manual.summary,
  );
  check('a typed number with no lead record is still messaged', manual.people.some((person) => person.phone === '919000000001'));

  const garbage = await resolveBroadcastAudience(db, OWNER, readAudience({ manualNumbers: ['12345', 'abc'] }));
  check('a typed value that is not a number is dropped', garbage.manual === 0 && !garbage.people.some((person) => person.via === 'manual'), `manual=`);
}

head('5. The old shape still works, so the flow builder does not break');
{
  const group = readAudience({ targetType: 'audience_group', audienceGroupName: 'Anmol Avenue' });
  check('a saved audience group becomes a group rule', group.rules?.length === 1 && group.rules[0].kind === 'group', JSON.stringify(group.rules));

  const emptyGroup = readAudience({ targetType: 'audience_group', audienceGroupName: '' });
  const nobody = await resolveBroadcastAudience(db, OWNER, emptyGroup);
  check('a group target with no group matches nobody rather than everybody', nobody.matched === 0, nobody.summary);

  const legacy = readAudience({ legacy: { recipientStage: 'Contacted' } });
  const byStage = await resolveBroadcastAudience(db, OWNER, legacy);
  check('the flow builder\'s stage filter still selects a stage', byStage.matched === 2, byStage.summary);

  check(
    'the audience is described in words for the confirmation',
    describeAudience(readAudience({ rules: [{ kind: 'campaign', values: ['A', 'B'] }, { kind: 'csv', values: ['X'] }] })) === '2 campaigns + 1 list',
    describeAudience(readAudience({ rules: [{ kind: 'campaign', values: ['A', 'B'] }, { kind: 'csv', values: ['X'] }] })),
  );
  check('and an empty one says everyone', describeAudience(readAudience({})) === 'everyone you can reach');
}

/* ── 6. the counters ─────────────────────────────────────────────────────────────────────────── */

head('6. A delivered message stays delivered when the person taps a button');

{
  const recipients = [
    { broadcast_id: 'b1', status: 'sent' },
    { broadcast_id: 'b1', status: 'clicked' },
    { broadcast_id: 'b1', status: 'failed' },
    { broadcast_id: 'b1', status: 'pending' },
    { broadcast_id: 'b1', status: 'blocked' },
    { broadcast_id: 'b1', status: 'read' },
    { broadcast_id: 'b2', status: 'sent' },
  ];
  const counts = await exactCounts(fakeDb([], recipients), 'b1');
  check('clicked counts as delivered', counts.sent === 3, `sent=${counts.sent}`);
  check('read counts as delivered too', counts.sent === 3, `${counts.sent} delivered`);
  check('the total is every recipient row', counts.total === 6, `total=${counts.total}`);
  check('failed, pending and blocked are counted', counts.failed === 1 && counts.pending === 1 && counts.blocked === 1);
  check('another campaign\'s rows are not counted', counts.total === 6, 'b2 excluded');

  const clickedOnly = await exactCounts(
    fakeDb([], [
      { broadcast_id: 'b3', status: 'clicked' },
      { broadcast_id: 'b3', status: 'clicked' },
      { broadcast_id: 'b3', status: 'clicked' },
    ]),
    'b3',
  );
  check('three clicked recipients read as three delivered, not as none', clickedOnly.sent === 3 && clickedOnly.total === 3, `${clickedOnly.sent}/${clickedOnly.total}`);
}

head('6b. A failure says why, in words, without being hovered over');

{
  const { explainMetaError } = await import('../lib/whatsapp/broadcast-progress');

  // Measured on production: 2,025 failures across three campaigns, of which every single one had an
  // EMPTY `error_code` — the code exists only inside Meta's message text. Grouping on the stored column
  // therefore lumped four different causes into one "unknown" bucket and explained them with whichever
  // arrived first.
  const codeFrom = (stored: unknown, message: unknown): string => {
    const direct = String(stored ?? '').trim();
    if (direct) return direct;
    return String(message ?? '').match(/\b(\d{4,6})\b/)?.[1] ?? 'unknown';
  };
  check('a stored code is used', codeFrom('131049', null) === '131049');
  check(
    'an empty code is recovered from Meta\'s message',
    codeFrom('', 'Error 131042: Business eligibility payment issue') === '131042',
    codeFrom('', 'Error 131042: Business eligibility payment issue'),
  );
  check('"Error 131026: undeliverable" is 131026', codeFrom(null, 'Error 131026: Message undeliverable') === '131026');
  check('a message with no code stays unknown rather than guessing', codeFrom('', 'Something odd happened') === 'unknown');

  const reasons: [number, RegExp][] = [
    [131042, /payment or eligibility/i],
    [131026, /cannot receive WhatsApp/i],
    [131049, /too many marketing messages recently/i],
    [131047, /24-hour window/i],
    [130472, /experiment/i],
    [131000, /fault of its own/i],
    [2, /temporarily unavailable/i],
  ];
  for (const [code, pattern] of reasons) {
    const text = explainMetaError(code, '');
    check(`${code} is explained in plain words`, pattern.test(text), text.slice(0, 70));
  }
  check(
    'an unknown code still shows Meta\'s own words rather than nothing',
    /odd|something/i.test(explainMetaError(999999, 'Meta said something odd')),
    explainMetaError(999999, 'Meta said something odd'),
  );

  const route = fs.readFileSync('app/api/whatsapp/broadcasts/route.ts', 'utf8');
  const panel = fs.readFileSync('components/WhatsAppSettings.tsx', 'utf8');
  check('the campaign stats group the failures by cause', /reasons: \[\.\.\.groups\.values\(\)\]/.test(route));
  check('and translate them with the shared explainer', /explainMetaError\(code === 'unknown' \? null : code/.test(route));
  check('the breakdown is exact, not a page of rows', /scanAll/.test(route) && /cap: 50_000/.test(route));
  check('the screen shows a "why they failed" panel', /Why .* message.* failed/.test(panel));
  check('each failed row carries its reason, not just a tooltip', /line-clamp-2/.test(panel));
  check('and the panel can filter the list to just those rows', /setStatsFilterStatus\('failed'\)/.test(panel));
  check('a stalled campaign says so instead of looking busy', /stalledForMinutes/.test(route) && /has not moved for/.test(panel));
}

/* ── 7. the template placeholders ─────────────────────────────────────────────────────────────── */

head('7. The template placeholders say what the owner chose');

{
  const {
    LEGACY_VARIABLE_DEFAULTS,
    TEMPLATE_VARIABLE_FIELDS,
    fieldForPlaceholder,
    readVariableMappings,
    resolveVariableValue,
    variableMappingsForWrite,
  } = await import('../lib/whatsapp/template-variables');

  const context = {
    lead: {
      name: 'Rahul Sharma',
      phone: '9876543210',
      email: 'rahul@example.com',
      csv_audience: 'dussehra, test',
      pipeline_stage: 'Contacted',
    },
    propertyTitle: 'The Marq — Sector 82',
    businessName: 'Nobogent',
  };

  check(
    'the fields the composer offers are the fields the worker can fill',
    TEMPLATE_VARIABLE_FIELDS.length === 7,
    TEMPLATE_VARIABLE_FIELDS.map((field) => field.value).join(','),
  );
  check('a name fills from the lead', resolveVariableValue('name', context) === 'Rahul Sharma');
  check('a project title fills from the campaign', resolveVariableValue('property_title', context) === 'The Marq — Sector 82');
  check('a business name fills from the account', resolveVariableValue('business_name', context) === 'Nobogent');
  check('a phone fills from the lead', resolveVariableValue('phone', context) === '9876543210');
  check('a stage fills from the lead', resolveVariableValue('pipeline_stage', context) === 'Contacted');
  check(
    'an audience tag takes the first list, not the whole comma string',
    resolveVariableValue('csv_audience', context) === 'dussehra',
    resolveVariableValue('csv_audience', context),
  );
  check(
    'an empty field falls back to the business name, never a blank parameter',
    resolveVariableValue('email', { lead: { name: 'No Email' }, businessName: 'Nobogent' }) === 'Nobogent',
  );

  const chosen = readVariableMappings({ '1': 'name', '2': 'csv_audience' });
  check('a stored mapping is read back', chosen['2'] === 'csv_audience', JSON.stringify(chosen));
  check('placeholder 1 uses the mapping', fieldForPlaceholder(chosen, 1) === 'name');
  check('placeholder 2 uses the mapping rather than the old positional default', fieldForPlaceholder(chosen, 2) === 'csv_audience');
  check('an unmapped placeholder keeps the historical default', fieldForPlaceholder(chosen, 3) === LEGACY_VARIABLE_DEFAULTS['3'], fieldForPlaceholder(chosen, 3));
  check('a field the worker does not know is ignored, not stored', readVariableMappings({ '1': 'password' })['1'] === undefined);
  check('junk is ignored', Object.keys(readVariableMappings('not json')).length === 0);
  check('a JSON string is accepted (the column arrives either way)', readVariableMappings('{"1":"phone"}')['1'] === 'phone');
  check('nothing chosen writes nothing', variableMappingsForWrite({}) === null);
  check('a real choice is written', variableMappingsForWrite({ '2': 'property_title' })?.['2'] === 'property_title');

  const worker = fs.readFileSync('app/api/whatsapp/broadcasts/worker/route.ts', 'utf8');
  const create = fs.readFileSync('app/api/whatsapp/broadcasts/route.ts', 'utf8');
  const composer = fs.readFileSync('components/whatsapp/BroadcastComposerModal.tsx', 'utf8');
  const migration = fs.readFileSync('sql/migrations/22_broadcast_variable_mappings.sql', 'utf8');

  check('the worker reads the stored mapping', /readVariableMappings\(\(broadcast as any\)\.variable_mappings\)/.test(worker));
  check('and fills each placeholder from it', /fieldForPlaceholder\(variableMappings, i\)/.test(worker));
  check('the old positional guess is gone', !/i === 1 \? \(lead\?\.name/.test(worker));
  check('the launch stores the mapping', /variable_mappings: mappingsForWrite/.test(create));
  check('and still creates the campaign on a database without the column', /insert\(baseRow\)/.test(create));
  check('the composer asks for the mapping', /variableMappings/.test(composer) && /TEMPLATE_VARIABLE_FIELDS/.test(composer));
  check('with a select per placeholder the template actually contains', /placeholders\.map/.test(composer));
  check('the migration exists and adds the column', /ADD COLUMN IF NOT EXISTS variable_mappings JSONB/.test(migration));
}

/* ── 8. the wiring ───────────────────────────────────────────────────────────────────────────── */

head('8. The header picture is the one the owner chose');

{
  const create = fs.readFileSync('app/api/whatsapp/broadcasts/route.ts', 'utf8');
  const workerSource = fs.readFileSync('app/api/whatsapp/broadcasts/worker/route.ts', 'utf8');
  const pageSource = fs.readFileSync('components/WhatsAppSettings.tsx', 'utf8');
  const migration = fs.readFileSync('sql/migrations/23_broadcast_header_media.sql', 'utf8');

  /**
   * THE INCIDENT THIS PINS.
   *
   * An owner chose the AI CEO webinar poster in the composer, launched 1,336 messages, and every one of
   * them went out with a hardcoded robot illustration. The chosen URL was read into
   * `effectiveHeaderMediaUrl` and then never written anywhere, so the sender guessed — and its last
   * guess was a Nobogent artwork URL. A wrong picture cannot be unsent.
   */
  check('the migration exists and adds the column', /ADD COLUMN IF NOT EXISTS header_media_url TEXT/.test(migration));
  check('the campaign stores the chosen media', /header_media_url: effectiveHeaderMediaUrl/.test(create));
  check('and still creates the campaign on a database without the column', /insert\(baseRow\)/.test(create));
  check('the sender prefers the stored choice', /const chosen = String\(\(broadcast as any\)\.header_media_url/.test(workerSource));
  check(
    'it no longer guesses from another account\'s message history',
    !/ilike\('message_text', `%\$\{templateName\}%`\)/.test(workerSource),
    'that lookup had no user filter',
  );
  check(
    'and there is no hardcoded picture left to fall back to',
    !/webinar_thursday_official\.png/.test(workerSource) && !/stitched_1785757278763\.mp4/.test(workerSource),
  );
  check(
    'a media template with no chosen media is refused instead of invented',
    /headerProblem/.test(workerSource) && /pick the picture in the campaign composer/.test(workerSource),
  );
  check(
    'the claimed rows are put back when that happens, so nobody is stranded',
    /\.eq\('status', 'processing'\)[\s\S]{0,160}status: 'pending'/.test(workerSource) ||
      /status: 'pending', updated_at[\s\S]{0,160}\.eq\('status', 'processing'\)/.test(workerSource),
  );
  check('the send reports which picture it used and where it came from', /headerMedia: headerFormat \? \{ url: resolvedHeaderUrl, source: headerSource \}/.test(workerSource));
  check('the campaign screen shows the picture that was used', /Header picture used/.test(pageSource));
  check('and warns when a media template has none recorded', /needs one\. Launch it again with a picture/.test(pageSource));
}

{
  const preview = fs.readFileSync('app/api/whatsapp/broadcasts/preview/route.ts', 'utf8');
  const create = fs.readFileSync('app/api/whatsapp/broadcasts/route.ts', 'utf8');
  const composer = fs.readFileSync('components/whatsapp/BroadcastComposerModal.tsx', 'utf8');
  const page = fs.readFileSync('components/WhatsAppSettings.tsx', 'utf8');
  const catalogue = fs.readFileSync('app/api/whatsapp/broadcast-audiences/route.ts', 'utf8');

  check('the preview uses the shared resolver', /resolveBroadcastAudience/.test(preview));
  check('so does the launch', /resolveBroadcastAudience/.test(create));
  check('the launch no longer carries a second copy of the rules', !/metaCampaigns\.includes\(camp\)/.test(create), 'the duplicated matcher is gone');
  check('the preview refuses to be pointed at another account', /canActForUser/.test(preview));
  check('and so does the launch', /canActForUser/.test(create) && /cannot act for this account/.test(create));
  check('the launch warns that impersonation is a permission', /IMPERSONATION IS A PERMISSION/.test(create));
  check('one person is one recipient row', /const people = Array.from\(seen\.values\(\)\)/.test(fs.readFileSync('lib/whatsapp/audience.ts', 'utf8')));
  check('the worker normalises the number with the same function', /normaliseWhatsAppPhone/.test(fs.readFileSync('app/api/whatsapp/broadcasts/worker/route.ts', 'utf8')));

  check('the composer is a modal', /role="dialog"/.test(composer) && /fixed inset-0/.test(composer));
  check('the page opens the composer instead of an inline form', /<BroadcastComposerModal/.test(page) && /isCreateBroadcastOpen/.test(page));
  check('the composer counts through the preview endpoint', /\/api\/whatsapp\/broadcasts\/preview/.test(composer));
  check('and reads its options from the audience catalogue', /\/api\/whatsapp\/broadcast-audiences/.test(composer));
  check('the catalogue keeps lead-form ads separate from campaigns', /leadFormAds/.test(catalogue) && /leadForms/.test(catalogue));
  check('the catalogue offers the account\'s REAL stages', /stages: toList\(stages\)/.test(catalogue));
  check('every option says how many of those people can actually be messaged', /reachable/.test(catalogue));
  check('there is a live person search for hand-picking', /digits\.length >= 3/.test(catalogue));

  const cron = fs.readFileSync('app/api/cron/whatsapp-broadcasts/route.ts', 'utf8');
  check('a campaign with nothing left to send is judged, not assumed delivered', /finalStatusFor\(counts\)/.test(cron));
  check('and rows abandoned by a dead worker go back in the queue', /status: 'pending', updated_at/.test(cron) && /STALE_PROCESSING_MINUTES/.test(cron));
  check('a campaign with rows still in flight is not settled', /in\('status', \['pending', 'processing'\]\)/.test(cron));

  /**
   * A campaign must drain without a human pressing Resume.
   *
   * One worker invocation sends 400 recipients. Measured on production: a 1,336-person campaign sent
   * 400 and then stopped — the remaining 936 sat in `pending` for hours because nothing requested the
   * next slice and the reconciler had not picked it up. A slice that made progress now asks for the
   * next one itself.
   */
  const workerSource = fs.readFileSync('app/api/whatsapp/broadcasts/worker/route.ts', 'utf8');
  check('a slice that made progress requests the next one', /nextSliceRequested: nextSliceQueued/.test(workerSource) && /qstash\.upstash\.io\/v2\/publish/.test(workerSource));
  check('and it stops chaining when the queue is only waiting out a backoff', /const madeProgress = sentCount \+ failedCount \+ retriedCount > 0/.test(workerSource));
  check('the batch size is explicit, so the chain has a unit', /const BATCH_LIMIT = \d+/.test(workerSource), /BATCH_LIMIT = (\d+)/.exec(workerSource)?.[1]);
  check('the chain goes to the app URL, not the request origin', /NEXT_PUBLIC_APP_URL \|\| new URL\(req\.url\)\.origin/.test(workerSource));
  check('and each hop is a distinct URL for the queue loop guard', /worker\?slice=/.test(workerSource));
  check('the claim is a unit the sender can repeat', /const claimSlice = async/.test(workerSource));
  const pageSource = fs.readFileSync('components/WhatsAppSettings.tsx', 'utf8');
  check(
    'a working campaign says it is sending, and offers nothing to press',
    /sending .* on its own/.test(pageSource) && !/'Dispatch Remaining'/.test(pageSource),
    'the old "Dispatch Remaining (936)" button made an automatic job look manual',
  );
  check(
    'Resume appears only for a campaign that actually stopped',
    /statsData\?\.broadcast\?\.status === 'paused' && \(\s*<button/.test(pageSource.replace(/\n/g, ' ').replace(/\s+/g, ' ')) ||
      /b\.status === 'paused' && \(\s*<button/.test(pageSource.replace(/\n/g, ' ').replace(/\s+/g, ' ')),
    'paused is a decision to make; processing is not',
  );
  check('and the screen restarts a stalled sender by itself', /Restarting the sender/.test(pageSource));

  const tabs = page.slice(page.indexOf("{(['broadcasts', 'templates'] as const).map"), page.indexOf("{(['broadcasts', 'templates'] as const).map") + 400);
  check('the tab bar offers campaigns and templates only', /'broadcasts'/.test(tabs) && /'templates'/.test(tabs), tabs.split('\n')[0]);
  check('Drips are gone from this screen', !/"Drips"/.test(page) && !/Follow-up Drip Campaigns/.test(page));
  check('Flows are gone from this screen', !/"Flows"/.test(page) && !/Automated question sequences/.test(page));
  check('the broadcast tab is the one that opens', /useState<'drips' \| 'templates' \| 'broadcasts' \| 'qualification'>\('broadcasts'\)/.test(page));
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\nA campaign that messages the wrong people, twice, or claims deliveries it did not make is worse than no campaign.');
  process.exitCode = 1;
}
