/**
 * A SPREADSHEET OF CONTACTS BECOMES LEADS, AND THEN A META AUDIENCE.
 *
 * THE GAP THIS FILLS
 * Everything on the Meta side already existed: `meta_custom_audience_create` hashes identifiers the way
 * Meta requires and creates a customer-list audience. What did not exist was a way to get a customer's
 * spreadsheet INTO the account. Asked to "make a Meta audience from this Excel", the agent could only
 * pass numbers through a tool ARGUMENT — which fails twice: a sheet is read as one text preview of
 * 2,000 characters (an .xlsx is a zip, so that preview is binary noise), and a list of a thousand
 * numbers cannot be typed into a tool call at all.
 *
 * So the import is the missing half. A file becomes real leads — deduped, normalised, tagged with a
 * list name — and the list name is then what the Meta audience is built from, at any size, because the
 * numbers are read from the database rather than from a model's output.
 *
 * WHY IT IS WRITTEN AS A MERGE
 * "One person is one lead" is the rule the WhatsApp drip and the registration forms already follow: a
 * contact is matched on the last ten digits of the phone inside the account. An import that created a
 * second row for somebody already in the CRM would double every downstream count, and a broadcast to
 * the new list would message them twice.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { tagForGroup } from '@/lib/audiences/filters';
import { customFieldsOf } from '@/lib/audiences/filters';
import { normaliseWhatsAppPhone } from '@/lib/whatsapp/audience';
import { scanAll } from '@/lib/supabase/paged';

export interface ImportColumns {
  name?: string;
  phone?: string;
  email?: string;
}

export interface ImportRow {
  name: string;
  phone: string;
  rawPhone: string;
  email: string;
  /** The original row, kept on the lead so nothing the owner sent is silently thrown away. */
  raw: Record<string, unknown>;
  /** 1-based row number in the sheet, for reporting a specific row back. */
  rowNumber: number;
}

export interface ImportPlan {
  columns: ImportColumns;
  /** Column names found in the sheet, in order. */
  headers: string[];
  people: ImportRow[];
  duplicatesInFile: number;
  skippedNoContact: number;
  skippedNoPhone: number;
  totalRows: number;
  /** Rows beyond the cap, which were not read. */
  droppedRows: number;
}

const MAX_ROWS = 20_000;

/** Does this header look like a phone number? */
const PHONE_HEADER = /(phone|mobile|whatsapp|contact\s*(no|number)|^contact$|cell|msisdn|number)/i;
/** Does it look like an email? */
const EMAIL_HEADER = /(e-?mail)/i;
/** Does it look like a person's name? */
const NAME_HEADER = /(full\s*name|^name$|customer\s*name|lead\s*name|contact\s*name|first\s*name|^customer$|^lead$|^person$)/i;

/**
 * Which column is which.
 *
 * The owner's sheet is the authority when they say so; otherwise the headers are read the way a person
 * reads them. The order matters: "contact number" is a phone, "contact name" is a name, and a column
 * literally called "contact" is treated as a phone because that is what it almost always is.
 */
export function detectColumns(headers: readonly string[], override: ImportColumns = {}): ImportColumns {
  const clean = headers.map((header) => String(header ?? '').trim()).filter(Boolean);
  const pick = (pattern: RegExp, exclude: RegExp[] = []): string | undefined =>
    clean.find((header) => pattern.test(header) && !exclude.some((blocked) => blocked.test(header)));

  const phone = String(override.phone ?? '').trim() || pick(PHONE_HEADER, [EMAIL_HEADER]);
  const email = String(override.email ?? '').trim() || pick(EMAIL_HEADER);
  const name =
    String(override.name ?? '').trim() ||
    pick(NAME_HEADER) ||
    pick(/(name)/i, [PHONE_HEADER, EMAIL_HEADER]);

  return {
    ...(name ? { name } : {}),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
  };
}

/** The last ten digits — the key every duplicate rule in this codebase matches on. */
const phoneKey = (value: unknown): string => String(value ?? '').replace(/\D/g, '').slice(-10);

/**
 * Turn sheet rows into the people we would create.
 *
 * Pure: no database, no network. The gate drives it with a real .xlsx buffer and with junk.
 */
export function planImport(
  rows: readonly Record<string, unknown>[],
  opts: { columns?: ImportColumns; countryCode?: string; maxRows?: number } = {},
): ImportPlan {
  const list = rows.length > (opts.maxRows ?? MAX_ROWS) ? rows.slice(0, opts.maxRows ?? MAX_ROWS) : rows.slice();
  const droppedRows = rows.length - list.length;
  const headers = list.length ? Object.keys(list[0] ?? {}) : [];
  const columns = detectColumns(headers, opts.columns ?? {});

  const people: ImportRow[] = [];
  const seenInFile = new Set<string>();
  let duplicatesInFile = 0;
  let skippedNoContact = 0;
  let skippedNoPhone = 0;

  list.forEach((raw, index) => {
    const name = columns.name ? String(raw[columns.name] ?? '').trim() : '';
    const rawPhone = columns.phone ? String(raw[columns.phone] ?? '').trim() : '';
    const email = columns.email ? String(raw[columns.email] ?? '').trim() : '';
    const phone = normaliseWhatsAppPhone(rawPhone, opts.countryCode ?? '91');

    // A row with no way to reach the person is not a lead. Counted, never guessed at.
    if (!phone && !email) {
      skippedNoContact++;
      return;
    }
    if (!phone) {
      skippedNoPhone++;
      // An email-only contact is still a real lead: Meta can match on the address, and email works
      // for every other channel too. Only rows with NEITHER are dropped.
    }
    if (phone) {
      const key = phoneKey(phone);
      if (seenInFile.has(key)) {
        duplicatesInFile++;
        return;
      }
      seenInFile.add(key);
    }

    people.push({
      name: name || (phone ? `Contact ${phone.slice(-4)}` : 'Imported contact'),
      phone,
      rawPhone: rawPhone || phone,
      email,
      raw: raw as Record<string, unknown>,
      rowNumber: index + 2, // +1 for the header row, +1 for 1-based counting
    });
  });

  return {
    columns,
    headers,
    people,
    duplicatesInFile,
    skippedNoContact,
    skippedNoPhone,
    totalRows: rows.length,
    droppedRows,
  };
}

export interface ImportResult {
  ok: boolean;
  listName: string;
  dryRun: boolean;
  created: number;
  updated: number;
  duplicatesInFile: number;
  skippedNoContact: number;
  skippedNoPhone: number;
  columns: ImportColumns;
  headers: string[];
  totalRows: number;
  droppedRows: number;
  /** Plain sentences the agent can relay, including anything the owner must decide. */
  notes: string[];
  sample: { name: string; phone: string; email: string }[];
  error?: string;
}

export interface ImportOptions {
  listName: string;
  columns?: ImportColumns;
  countryCode?: string;
  dryRun?: boolean;
  /** Shown in `source`, so the CRM says where these people came from. */
  sourceLabel?: string;
  maxRows?: number;
}

/**
 * Write the sheet into the CRM as leads tagged with `listName`.
 *
 * Chunked, deduped against the account's existing leads, and idempotent: running the same file twice
 * updates the same people instead of creating a second copy of them.
 */
export async function importLeadsFromSpreadsheet(
  supabase: SupabaseClient,
  userId: string,
  rows: readonly Record<string, unknown>[],
  opts: ImportOptions,
): Promise<ImportResult> {
  const listName = String(opts.listName ?? '').trim();
  const dryRun = opts.dryRun !== false;
  const plan = planImport(rows, { columns: opts.columns, countryCode: opts.countryCode, maxRows: opts.maxRows });

  const base: ImportResult = {
    ok: true,
    listName,
    dryRun,
    created: 0,
    updated: 0,
    duplicatesInFile: plan.duplicatesInFile,
    skippedNoContact: plan.skippedNoContact,
    skippedNoPhone: plan.skippedNoPhone,
    columns: plan.columns,
    headers: plan.headers,
    totalRows: plan.totalRows,
    droppedRows: plan.droppedRows,
    notes: [],
    sample: plan.people.slice(0, 5).map((person) => ({ name: person.name, phone: person.phone, email: person.email })),
  };

  if (!listName) return { ...base, ok: false, error: 'an import needs a list name — it is what the audience will be called' };
  if (!plan.people.length) {
    return {
      ...base,
      ok: false,
      error:
        'no usable contacts in that file. ' +
        `I found these columns: ${plan.headers.join(', ') || '(none)'}. ` +
        'Tell me which column holds the name, the phone number and the email, and I will re-read it.',
    };
  }
  if (!plan.columns.phone && !plan.columns.email) {
    return {
      ...base,
      ok: false,
      error:
        `I could not find a phone or email column in that file. Columns present: ${plan.headers.join(', ')}. ` +
        'Name the columns and I will use them.',
    };
  }
  if (dryRun) {
    base.notes.push(
      `Nothing has been written yet: this is a rehearsal. Call again with dryRun: false to add ${plan.people.length} ` +
        `contact(s) to "${listName}".`,
    );
    return base;
  }

  // ── who is already in the CRM? One scan, matched on the last ten digits.
  const existing = await scanAll<any>(
    () => (supabase as any).from('leads').select('id, name, phone, email, csv_audience, custom_fields').eq('user_id', userId),
    { cap: 60_000 },
  );
  if (existing.error && existing.rows.length === 0) {
    return { ...base, ok: false, error: `could not read the existing leads: ${existing.error}` };
  }

  const byPhone = new Map<string, any>();
  for (const lead of existing.rows) {
    const key = phoneKey(lead.phone);
    if (key && !byPhone.has(key)) byPhone.set(key, lead);
  }

  const nowIso = new Date().toISOString();
  const toInsert: any[] = [];
  const toUpdate: { lead: any; payload: Record<string, unknown> }[] = [];

  for (const person of plan.people) {
    const key = phoneKey(person.phone);
    const match = key ? byPhone.get(key) : undefined;

    if (match) {
      const fields = customFieldsOf(match as any);
      const merged = {
        ...fields,
        imported_lists: Array.from(new Set([...(Array.isArray(fields.imported_lists) ? fields.imported_lists : []), listName])),
        last_import_at: nowIso,
      };
      const tagged = tagForGroup(
        { id: String(match.id), csv_audience: match.csv_audience, custom_fields: merged },
        listName,
      );
      const payload: Record<string, unknown> = {
        custom_fields: tagged ? tagged.custom_fields : merged,
        updated_at: nowIso,
      };
      if (tagged) payload.csv_audience = tagged.csv_audience;
      // Fill blanks only: an import must not overwrite a name the team already corrected.
      if (person.name && !match.name) payload.name = person.name;
      if (person.email && !match.email) payload.email = person.email;
      toUpdate.push({ lead: match, payload });
      continue;
    }

    toInsert.push({
      user_id: userId,
      name: person.name,
      phone: person.phone,
      email: person.email || null,
      source: `Import: ${opts.sourceLabel || 'spreadsheet'}`,
      csv_audience: listName,
      pipeline_stage: 'New Lead',
      status: 'New Lead',
      created_at: nowIso,
      updated_at: nowIso,
      last_activity_at: nowIso,
      custom_fields: {
        imported_lists: [listName],
        import_source: opts.sourceLabel || 'spreadsheet',
        imported_at: nowIso,
        import_row_number: person.rowNumber,
        // The original row, so a later question ("what did this file say about them?") is answerable
        // without the file.
        import_row: person.raw,
        audience_groups: [listName],
      },
    });
  }

  let created = 0;
  let updated = 0;

  for (let index = 0; index < toInsert.length; index += 400) {
    const chunk = toInsert.slice(index, index + 400);
    const { error } = await (supabase as any).from('leads').insert(chunk);
    if (error) {
      base.notes.push(`could not add ${chunk.length} contact(s): ${error.message}`);
    } else {
      created += chunk.length;
    }
  }

  for (const { lead, payload } of toUpdate) {
    const { error } = await (supabase as any).from('leads').update(payload).eq('id', lead.id).eq('user_id', userId);
    if (error) base.notes.push(`could not update "${lead.name ?? lead.phone}": ${error.message}`);
    else updated += 1;
  }

  if (plan.skippedNoContact) {
    base.notes.push(`${plan.skippedNoContact} row(s) had no phone number and no email, so they were not added.`);
  }
  if (plan.skippedNoPhone) {
    base.notes.push(`${plan.skippedNoPhone} row(s) had no usable phone number; they were added with their email only.`);
  }
  if (plan.duplicatesInFile) {
    base.notes.push(`${plan.duplicatesInFile} row(s) repeated a number already in the file and were merged.`);
  }
  if (plan.droppedRows) {
    base.notes.push(`the file has ${plan.droppedRows} row(s) beyond the ${(opts.maxRows ?? MAX_ROWS).toLocaleString()}-row limit; they were not read.`);
  }

  return { ...base, created, updated };
}
