/**
 * WHO REGISTERED — counted and listed from the leads that hold them.
 *
 * THE BUG THIS EXISTS TO FIX
 * The Forms card counted `leads.csv_audience = <slug>` with an exact match, and the registration
 * writer deliberately refused to touch `csv_audience` when the person already had one. So the moment
 * a returning enquirer registered — the commonest case, because a webinar is usually announced to
 * people the business already has — the registration was saved to `custom_fields`, the thank-you page
 * said "we already had your details", and the card went on saying 0. The owner registered himself,
 * saw "0 registered", and was right to call it a bug.
 *
 * WHAT THE TRUTH LOOKS LIKE
 * `csv_audience` is not a single value in this codebase: it is a COMMA LIST of the lists a person
 * belongs to (`tagForGroup`, `matchesAudienceTarget`, `campaignNameOf`, the broadcast resolver and
 * the voice campaign filter all split on commas). A registration appends its slug to that list,
 * exactly like every other audience membership. So:
 *
 *   - counting asks "does this person's list contain this form's slug", not "is it the only value";
 *   - a person who registered for two webinars is counted in both, and appears in both audiences;
 *   - somebody already on an imported list keeps that list AND gains the webinar.
 *
 * WHY THE FILTER IS A SUPERSET AND THE ANSWER IS COMPUTED HERE
 * `leads.custom_fields` is a TEXT column on this database, not jsonb, so there is no containment
 * operator to filter on. A text `ilike` is therefore used as a cheap prefilter (the csv list, or the
 * `registration_answers` marker that every registration writes) and the exact answer is derived from
 * the parsed row. A prefilter may over-select; it must never under-select, and both of these are
 * written by every registration path.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { customFieldsOf } from '@/lib/audiences/filters';
import { scanAll } from '@/lib/supabase/paged';
import type { LeadFormDefinition } from './lead-forms';

export interface RegistrantRow {
  leadId: string;
  name: string;
  phone: string;
  email: string;
  /** When this registration arrived, ISO. Null when the row predates the field. */
  registeredAt: string | null;
  /** The answers, in the order the form asks them. */
  answers: { label: string; value: string }[];
  /** Every form this person has registered for, so a repeat registrant is not a surprise. */
  formsRegistered: string[];
}

export interface RegistrationScan {
  rows: any[];
  capped: boolean;
  error?: string;
}

/** A slug that is safe inside a PostgREST `ilike` and inside an `or(...)` list. */
function likeSafe(slug: string): string {
  return String(slug || '')
    .replace(/[%_,()*]/g, '')
    .trim();
}

/**
 * The form slugs one person has registered for.
 *
 * Read from the two places a registration writes (`form_slug`, `form_slugs_seen`) and from the csv
 * list — but only csv entries that ARE one of this account's form slugs: `csv_audience` also carries
 * imported list names, and "dussehra" is not a registration.
 */
export function registeredSlugs(
  fields: Record<string, any>,
  csvAudience: unknown,
  knownSlugs: readonly string[],
): string[] {
  const known = new Set(knownSlugs.map((slug) => String(slug).trim().toLowerCase()).filter(Boolean));
  const out: string[] = [];
  const add = (value: unknown) => {
    const slug = String(value ?? '').trim();
    if (!slug) return;
    if (!out.some((existing) => existing.toLowerCase() === slug.toLowerCase())) out.push(slug);
  };

  const seen = fields?.form_slugs_seen;
  if (Array.isArray(seen)) for (const value of seen) add(value);
  add(fields?.form_slug);
  for (const part of String(csvAudience ?? '').split(',')) {
    const value = part.trim();
    if (value && known.has(value.toLowerCase())) add(value);
  }
  return out;
}

/**
 * Read the candidate rows for a set of forms.
 *
 * One scan for every form on the account, because the prefilter is the same shape for all of them
 * and the split into forms happens here rather than in the database.
 */
export async function fetchRegistrationLeads(
  supabase: SupabaseClient,
  userId: string,
  slugs: readonly string[],
  opts: { cap?: number } = {},
): Promise<RegistrationScan> {
  const wanted = Array.from(new Set(slugs.map((slug) => likeSafe(slug)).filter(Boolean)));
  if (!wanted.length) return { rows: [], capped: false };

  const anyOf = [
    ...wanted.map((slug) => `csv_audience.ilike.%${slug}%`),
    // The marker every registration writes, so a registration that was never tagged into a list is
    // still found. Over-selecting here costs one extra row; under-selecting would hide a person.
    'custom_fields.ilike.%registration_answers%',
  ];

  try {
    const scan = await scanAll<any>(
      () =>
        (supabase as any)
          .from('leads')
          .select('id, name, phone, email, source, csv_audience, custom_fields, created_at, updated_at')
          .eq('user_id', userId)
          .or(anyOf.join(',')),
      { cap: opts.cap ?? 20_000 },
    );
    return { rows: scan.rows, capped: scan.capped, error: scan.error };
  } catch (error: any) {
    return { rows: [], capped: false, error: String(error?.message ?? error) };
  }
}

/** Everyone who registered for one form, newest first. */
export function registrantsFor(rows: readonly any[], form: LeadFormDefinition, knownSlugs: readonly string[]): RegistrantRow[] {
  const wanted = String(form.slug ?? '').trim().toLowerCase();
  const out: RegistrantRow[] = [];

  for (const row of rows || []) {
    const fields = customFieldsOf(row);
    const slugs = registeredSlugs(fields, row?.csv_audience, knownSlugs);
    if (!slugs.some((slug) => slug.toLowerCase() === wanted)) continue;

    const answers = (fields.registration_answers && typeof fields.registration_answers === 'object'
      ? fields.registration_answers
      : {}) as Record<string, unknown>;
    const ordered = Array.isArray(form.fields) && form.fields.length
      ? form.fields.map((field) => ({ label: field.label, value: String(answers[field.key] ?? '').trim() }))
      : Object.entries(answers).map(([key, value]) => ({ label: key, value: String(value ?? '').trim() }));

    out.push({
      leadId: String(row?.id ?? ''),
      name: String(row?.name ?? '').trim() || 'No name',
      phone: String(row?.phone ?? '').trim(),
      email: String(row?.email ?? '').trim(),
      registeredAt: String(fields.registered_at ?? row?.created_at ?? '') || null,
      answers: ordered.filter((answer) => answer.value),
      formsRegistered: slugs,
    });
  }

  return out.sort((a, b) => String(b.registeredAt ?? '').localeCompare(String(a.registeredAt ?? '')));
}

/** How many people each form has brought in. Pure, so the gate can drive it without a database. */
export function countBySlug(
  rows: readonly any[],
  forms: readonly LeadFormDefinition[],
): Record<string, number> {
  const known = forms.map((form) => form.slug);
  const counts: Record<string, number> = {};
  for (const form of forms) counts[form.slug] = 0;
  for (const row of rows || []) {
    const fields = customFieldsOf(row);
    for (const slug of registeredSlugs(fields, row?.csv_audience, known)) {
      const match = forms.find((form) => form.slug.toLowerCase() === slug.toLowerCase());
      if (match) counts[match.slug] = (counts[match.slug] || 0) + 1;
    }
  }
  return counts;
}
