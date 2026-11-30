/**
 * A spreadsheet of contacts must become leads — one per person — before anything is built on it.
 *
 * WHY THIS GATE EXISTS
 * "Here is my Excel, make a Meta custom audience from it" failed twice over, and neither failure was
 * visible in the tools that already existed:
 *   - the agent never received the contents. The chat client read every file under 300 KB with
 *     `readAsText` and inlined a "content preview"; for an .xlsx — which is a zip — that preview is
 *     binary noise, so the sheet was unreadable by construction;
 *   - even with the rows in hand, the only route to Meta was a tool ARGUMENT full of phone numbers,
 *     which no real list fits into.
 *
 * So the import is now the first half of the job and the Meta audience the second. This pins the
 * first half: which column is the phone, what happens to a number that arrives as "+91 98765 43210" or
 * "+91 919419893786", one lead per person, nothing written without an explicit yes, and an honest
 * report when a column cannot be identified.
 *
 *   npm run verify:lead-import
 */
import fs from 'node:fs';
import * as XLSX from 'xlsx';
import { detectColumns, importLeadsFromSpreadsheet, planImport } from '../lib/leads/import-spreadsheet';
import { normaliseWhatsAppPhone } from '../lib/whatsapp/audience';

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

/** A real workbook, turned into rows the way the tool turns a real upload into rows. */
function rowsFromWorkbook(sheetRows: any[][], sheetName = 'Leads'): Record<string, unknown>[] {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(sheetRows);
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  const reopened = XLSX.read(buffer, { type: 'buffer' });
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(reopened.Sheets[reopened.SheetNames[0]], { defval: '' });
}

/* ── a fake database that filters and pages like PostgREST ────────────────────────────────────── */

class FakeQuery {
  private filters: { column: string; value: any }[] = [];
  private from = 0;
  private to = Number.MAX_SAFE_INTEGER;
  private mode: 'select' | 'insert' | 'update' = 'select';
  private payload: any = null;

  constructor(private db: FakeDb, private table: string) {}

  select() {
    return this;
  }
  eq(column: string, value: any) {
    this.filters.push({ column, value });
    return this;
  }
  order() {
    return this;
  }
  range(from: number, to: number) {
    this.from = from;
    this.to = to;
    return this;
  }
  insert(payload: any) {
    this.mode = 'insert';
    this.payload = payload;
    return this;
  }
  update(payload: any) {
    this.mode = 'update';
    this.payload = payload;
    return this;
  }

  then(onFulfilled: any) {
    const rows = this.db.rows(this.table).filter((row) =>
      this.filters.every((filter) => String(row[filter.column]) === String(filter.value)),
    );
    if (this.mode === 'insert') {
      const list = Array.isArray(this.payload) ? this.payload : [this.payload];
      for (const row of list) rows.length === 0 ? null : null;
      this.db.rows(this.table).push(...list.map((row: any, index: number) => ({ id: `new-${this.db.rows(this.table).length + index}`, ...row })));
      return Promise.resolve({ data: null, error: null }).then(onFulfilled);
    }
    if (this.mode === 'update') {
      for (const row of rows) Object.assign(row, this.payload);
      return Promise.resolve({ data: null, error: null }).then(onFulfilled);
    }
    return Promise.resolve({ data: rows.slice(this.from, this.to + 1), error: null }).then(onFulfilled);
  }
}

class FakeDb {
  writes: { inserted: number; updated: number } = { inserted: 0, updated: 0 };
  constructor(public tables: Record<string, any[]>) {}
  rows(table: string) {
    this.tables[table] = this.tables[table] ?? [];
    return this.tables[table];
  }
  from(table: string) {
    return new FakeQuery(this, table) as any;
  }
}

/* ── 1. columns ───────────────────────────────────────────────────────────────────────────────── */

head('1. Which column is which');

{
  check('a phone header is recognised', detectColumns(['Name', 'Mobile Number', 'Email']).phone === 'Mobile Number');
  check('"Contact Number" is a phone', detectColumns(['Customer', 'Contact Number']).phone === 'Contact Number');
  check('"Contact Name" is a name, not a phone', detectColumns(['Contact Name', 'Phone']).name === 'Contact Name');
  check('a bare "Contact" column is treated as a phone', detectColumns(['Contact']).phone === 'Contact');
  check('email is recognised', detectColumns(['full name', 'e-mail address']).email === 'e-mail address');
  check('"Full Name" is the name', detectColumns(['Full Name', 'WhatsApp']).name === 'Full Name');
  check('an override wins over detection', detectColumns(['Col A', 'Col B'], { phone: 'Col B' }).phone === 'Col B');
  check(
    'a sheet with nothing usable reports no phone and no email',
    !detectColumns(['City', 'Budget']).phone && !detectColumns(['City', 'Budget']).email,
  );
}

/* ── 2. rows ─────────────────────────────────────────────────────────────────────────────────── */

head('2. Rows become people, exactly once each');

const sheetRows = rowsFromWorkbook([
  ['Full Name', 'Mobile', 'Email', 'City'],
  ['Asha Verma', '+91 98765 43210', 'asha@example.com', 'Mohali'],
  ['Bilal Khan', '098765 43211', '', 'Delhi'],
  ['Asha again', '+91 9198765 43210', '', 'Mohali'], // the same person, country code twice
  ['Chetan Rao', '9876543212', 'chetan@example.com', 'Pune'],
  ['No Contact', '', '', 'Goa'],
  ['Email Only', '', 'only@example.com', 'Indore'],
  ['Junk Number', '12345', '', 'Nowhere'],
]);

{
  const plan = planImport(sheetRows, { countryCode: '91' });
  check('a real .xlsx round-trips into rows', plan.totalRows === 7, `${plan.totalRows} data row(s)`);
  check('the phone column is found without being told', plan.columns.phone === 'Mobile', JSON.stringify(plan.columns));
  check('one person appears once even with the country code twice', plan.duplicatesInFile === 1, `${plan.duplicatesInFile} duplicate(s)`);
  // Two rows in the fixture cannot be reached at all: one is blank, and one has "12345" in the phone
  // column, which normalises to nothing — so it counts as "no contact" rather than as a number we would
  // dial. The row with an email and no phone stays, because it is still a real lead.
  check('rows with no phone and no email are dropped, not invented', plan.skippedNoContact === 2, `${plan.skippedNoContact} dropped`);
  check('a number too short to dial is not treated as a phone', plan.skippedNoPhone === 1, `${plan.skippedNoPhone} email-only`);
  check('an email-only contact is still a person', plan.people.some((person) => person.email === 'only@example.com' && !person.phone));
  check('numbers are normalised to country code plus digits', plan.people.every((person) => !person.phone || /^\d{10,15}$/.test(person.phone)), plan.people.map((p) => p.phone).join(','));
  check('"098765 43211" becomes an international number', plan.people.some((person) => person.phone === normaliseWhatsAppPhone('09876543211')), normaliseWhatsAppPhone('09876543211'));
  check('the row number is kept for reporting back', plan.people[0].rowNumber === 2, String(plan.people[0].rowNumber));
  check('a nameless contact gets a readable placeholder, not an empty name', plan.people.every((person) => person.name.trim().length > 0));
  check('the original row is kept on the person', Boolean(plan.people[0].raw['City']), JSON.stringify(plan.people[0].raw));
}

head('3. The import writes nothing until it is told to');

{
  const existing = {
    id: 'lead-existing',
    user_id: OWNER,
    name: 'Asha Verma',
    phone: '+919876543210',
    email: null,
    csv_audience: 'dussehra',
    custom_fields: JSON.stringify({ form_slug: 'test' }),
  };
  const db = new FakeDb({ leads: [existing] });

  const rehearsal = await importLeadsFromSpreadsheet(db as any, OWNER, sheetRows, { listName: 'Diwali buyers', dryRun: true });
  check('the rehearsal reports what it would do', rehearsal.ok && rehearsal.dryRun === true, rehearsal.notes.join(' ').slice(0, 80));
  check('and writes nothing at all', db.writes.inserted === 0 && db.rows('leads').length === 1, `${db.rows('leads').length} lead row(s)`);
  check('a rehearsal says how to proceed', rehearsal.notes.some((note) => /dryRun: false/.test(note)), rehearsal.notes[0] ?? '');

  const applied = await importLeadsFromSpreadsheet(db as any, OWNER, sheetRows, { listName: 'Diwali buyers', dryRun: false });
  check('the import adds the people who are new', applied.created >= 2, `created ${applied.created}`);
  check('and merges the person who already existed', applied.updated === 1, `updated ${applied.updated}`);

  const leads = db.rows('leads');
  const asha = leads.find((lead) => String(lead.id) === 'lead-existing');
  check('a returning contact gains the new list and keeps the old one', String(asha?.csv_audience).includes('dussehra') && String(asha?.csv_audience).includes('Diwali buyers'), String(asha?.csv_audience));
  check('the new list is written the way group filters read it', JSON.stringify(asha?.custom_fields).includes('audience_groups'), JSON.stringify(asha?.custom_fields).slice(0, 90));
  check('a name the team already had is not overwritten', asha?.name === 'Asha Verma');
  check('every imported lead is tagged with the list', leads.filter((lead) => String(lead.csv_audience ?? '').includes('Diwali buyers')).length === applied.created + applied.updated);
  check('the source says where they came from', leads.some((lead) => /^Import: /.test(String(lead.source ?? ''))), String(leads.find((lead) => lead.id !== 'lead-existing')?.source));
  check('the original row travels with the lead', JSON.stringify(leads.find((lead) => lead.id !== 'lead-existing')?.custom_fields).includes('import_row'));
  check('one row per phone number, across the whole file and the CRM', new Set(leads.map((lead) => String(lead.phone).replace(/\D/g, '').slice(-10))).size === leads.length);
}

head('4. It says so when it cannot read the file, instead of guessing');

{
  const db = new FakeDb({ leads: [] });
  const noColumns = await importLeadsFromSpreadsheet(db as any, OWNER, rowsFromWorkbook([['City', 'Budget'], ['Pune', '50L']]), {
    listName: 'Whatever',
    dryRun: false,
  });
  check('a sheet with no phone or email column is refused', !noColumns.ok && /column/i.test(String(noColumns.error)), String(noColumns.error).slice(0, 90));
  check('and it lists what it did find', /City/.test(String(noColumns.error)), String(noColumns.error).slice(0, 90));
  check('nothing was written', db.rows('leads').length === 0);

  const noList = await importLeadsFromSpreadsheet(db as any, OWNER, sheetRows, { listName: '', dryRun: false });
  check('an import with no list name is refused', !noList.ok && /list name/i.test(String(noList.error)));

  const empty = await importLeadsFromSpreadsheet(db as any, OWNER, [], { listName: 'Empty', dryRun: false });
  check('an empty file is refused rather than reported as success', !empty.ok);

  const capped = planImport(
    Array.from({ length: 30 }, (_, index) => ({ Name: `P${index}`, Phone: `98765${String(10000 + index)}` })),
    { maxRows: 10 },
  );
  check('a huge file is read up to the cap and says how many were left', capped.people.length === 10 && capped.droppedRows === 20, `${capped.people.length} read, ${capped.droppedRows} left`);
}

head('5. The wiring, end to end');

{
  const tool = fs.readFileSync('lib/agent/tools/leads-import.ts', 'utf8');
  const orchestrator = fs.readFileSync('lib/agent/orchestrator.ts', 'utf8');
  const chat = fs.readFileSync('components/agent/AgentChat.tsx', 'utf8');
  const meta = fs.readFileSync('lib/agent/mcp/meta-graph.ts', 'utf8');

  check('the agent has a tool for it', /import_leads_from_spreadsheet: tool\(/.test(tool));
  check('it reads the file the attachment points at', /fetch\(String\(input\.url\)/.test(tool));
  check('it can also read a pasted file', /isBase64/.test(tool));
  check('it defaults to a rehearsal', /dryRun: z\.boolean\(\)\.default\(true\)/.test(tool));
  check('it tells the agent how to build the Meta audience next', /meta_custom_audience_create/.test(tool));
  check('and it can report the columns of a strange sheet first', /preview_spreadsheet_columns: tool\(/.test(tool));
  check('the tool is registered on the agent', /\.\.\.createLeadImportTools\(supabase, userId\)/.test(orchestrator));

  /**
   * The BAR: only a TEXT table is read as text, and a spreadsheet is uploaded as a file instead.
   * The size threshold is deliberately not pinned to a literal — it was lowered from 300_000 to
   * 60_000 to keep big CSVs off the read-as-text path, which strengthens this rule. Pinning the
   * number made the gate fail on a change that made the behaviour better.
   */
  check(
    'an .xlsx is uploaded as a file, not read as text',
    /const isTextTable =/.test(chat) && /if \(isTextTable && file\.size < [\d_]+\)/.test(chat),
    'readAsText on a zip gave the model binary noise',
  );

  check('Meta custom audiences can be built from a CRM list', /csvAudiences: z\.array\(z\.string\(\)\)/.test(meta));
  check('and the audience is created from hashed identifiers', /normalisePhoneList\(/.test(meta) && /users/.test(meta));
  check('Meta\'s own matched count is read back', /approximate_count_lower_bound/.test(meta));

  /**
   * THE ACCIDENT THIS PINS.
   *
   * Asked for an audience built from one imported list, the model passed the list at the TOP level
   * instead of inside `filters`. The schema ignored the unknown key, no filter was applied, and the tool
   * uploaded the whole CRM to Meta — 1,952 hashed identifiers where two were intended. Two things had to
   * change: the filter has to be honoured wherever it is put, and a call that selects nothing must be
   * refused rather than widened to everybody.
   */
  check('an unfiltered CRM upload is refused', /that would upload EVERY lead/.test(meta));
  check('unless the owner says "all leads" explicitly', /allLeads !== true/.test(meta));
  check('a filter passed one level out is honoured instead of ignored', /aliasFilters/.test(meta));
  check('the tool reports which audience it actually selected', /audienceSelected: appliedFilterDescription/.test(meta));
  check('and how many leads it selected', /leadsSelected = matched\.length/.test(meta) && /^\s+leadsSelected,$/m.test(meta));
  check(
    'the import tool tells the agent the right shape',
    /filters: \{ csvAudiences: \[/.test(tool),
    'passing csvAudiences at the top level is what uploaded the whole CRM',
  );
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) {
  console.log('\nAn import that duplicates a customer, invents a phone number or writes without being asked is worse than no import.');
  process.exitCode = 1;
}
