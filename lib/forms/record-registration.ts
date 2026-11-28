/**
 * Turning a submitted form into a lead — the half that makes the audience work.
 *
 * The rule this follows is the one the WhatsApp drip taught us the hard way: ONE PERSON IS ONE LEAD,
 * however many times they register. A webinar page gets shared, people re-submit to correct a typo,
 * and the same phone turns up twice — so the match is on the last ten digits within the account, and a
 * repeat registration updates the existing lead instead of creating a twin.
 *
 * `source` and `csv_audience` are set to the FORM, because those are the two things the broadcast
 * composer and the automation triggers already filter on. Nothing else has to be taught about forms.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { validateAnswer, type LeadFormDefinition } from './lead-forms';
import { tagForGroup } from '@/lib/audiences/filters';

export interface SubmissionResult {
  ok: boolean;
  problems: string[];
  leadId?: string;
  /** True when this person had already registered for something in this account. */
  merged?: boolean;
}

const phoneKey = (p: unknown) => String(p ?? '').replace(/\D/g, '').slice(-10);

/** Validate every answer against the form, and collect the ones the lead record needs. */
export function collectAnswers(
  form: LeadFormDefinition,
  input: Record<string, unknown>
): { ok: boolean; problems: string[]; answers: Record<string, string>; name: string; phone: string; email: string } {
  const answers: Record<string, string> = {};
  const problems: string[] = [];

  for (const field of form.fields) {
    const result = validateAnswer(field, input?.[field.key]);
    if (!result.ok) {
      problems.push(result.problem || `"${field.label}" is not valid.`);
      continue;
    }
    if (result.cleaned) answers[field.key] = result.cleaned;
  }

  const byType = (type: string) => {
    const field = form.fields.find((f) => f.type === type && answers[f.key]);
    return field ? answers[field.key] : '';
  };
  const nameField =
    form.fields.find((f) => /name/i.test(f.key) && answers[f.key]) ||
    form.fields.find((f) => /name/i.test(f.label) && answers[f.key]);

  return {
    ok: problems.length === 0,
    problems,
    answers,
    name: nameField ? answers[nameField.key] : '',
    phone: byType('phone'),
    email: byType('email'),
  };
}

/**
 * Create or update the lead for this registration.
 *
 * A repeat registration MERGES: answers it did not carry are kept, so someone who registers for
 * webinar one and then webinar two keeps both sets of answers rather than losing the first.
 */
export async function recordRegistration(
  supabase: SupabaseClient,
  opts: {
    userId: string;
    form: LeadFormDefinition;
    answers: Record<string, string>;
    name: string;
    phone: string;
    email: string;
    /** Where the submission came from, for the audit trail. */
    sourceUrl?: string;
  }
): Promise<SubmissionResult> {
  const db = supabase as any;
  const { userId, form, answers, name, phone, email } = opts;

  const nowIso = new Date().toISOString();
  const formCustomFields: Record<string, unknown> = {
    form_id: form.id,
    form_slug: form.slug,
    form_title: form.title,
    // Answers are stored as a flat object plus the ORDER, because jsonb does not preserve key order
    // and the lead page renders them in the form's sequence (the lesson from the Meta lead forms).
    registration_answers: answers,
    form_field_order: form.fields.map((f) => f.key),
    registered_at: nowIso,
    ...(opts.sourceUrl ? { registration_source_url: opts.sourceUrl } : {}),
  };

  // ONE PERSON IS ONE LEAD: match on the last ten digits of the phone inside this account.
  let existing: any = null;
  if (phone && phoneKey(phone).length >= 10) {
    const { data } = await db
      .from('leads')
      .select('id, custom_fields, name, email, phone, source, csv_audience')
      .eq('user_id', userId)
      .ilike('phone', `%${phoneKey(phone)}%`)
      .order('created_at', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle();
    existing = data ?? null;
  }

  if (existing) {
    const cf = typeof existing.custom_fields === 'string'
      ? (() => { try { return JSON.parse(existing.custom_fields || '{}'); } catch { return {}; } })()
      : (existing.custom_fields || {});
    const mergedAnswers = { ...(cf.registration_answers || {}), ...answers };
    const mergedFields: Record<string, unknown> = {
      ...cf,
      ...formCustomFields,
      registration_answers: mergedAnswers,
      // Keep the FIRST webinar that brought them in, and remember every form they have registered for.
      first_form_slug: cf.first_form_slug || form.slug,
      first_form_title: cf.first_form_title || form.title,
      form_slugs_seen: Array.from(new Set([...(Array.isArray(cf.form_slugs_seen) ? cf.form_slugs_seen : []), form.slug])),
      registrations_count: Number(cf.registrations_count || 0) + 1,
    };

    /**
     * THE AUDIENCE IS APPENDED, NOT SKIPPED.
     *
     * This used to be `if (!existing.csv_audience) payload.csv_audience = form.slug`, and that one
     * line made the registration invisible: a returning enquirer — the commonest registrant, because
     * a webinar is announced to people the business already has — kept their old list, so the form's
     * count stayed at 0, the webinar audience did not contain them, and a broadcast to "everyone who
     * registered" skipped exactly the people who had registered.
     *
     * `csv_audience` is a COMMA LIST of the lists a person belongs to (`tagForGroup`,
     * `matchesAudienceTarget`, the broadcast resolver and the voice campaign filter all split on
     * commas), so the correct move is the one every other audience uses: append this form's slug and
     * leave the lists they already had alone.
     */
    const tagged = tagForGroup(
      { id: existing.id, csv_audience: existing.csv_audience, custom_fields: mergedFields },
      form.slug,
    );

    const payload: Record<string, unknown> = {
      custom_fields: tagged ? tagged.custom_fields : mergedFields,
      updated_at: nowIso,
      last_activity_at: nowIso,
    };
    if (tagged) payload.csv_audience = tagged.csv_audience;
    // Never overwrite a value the lead already has with a blank.
    if (name && !existing.name) payload.name = name;
    if (email && !existing.email) payload.email = email;
    if (phone && !existing.phone) payload.phone = phone;
    // A form registration must not silently re-label a lead that came from a Meta ad.
    if (!existing.source) payload.source = `Form: ${form.title}`;

    const { error } = await db.from('leads').update(payload).eq('id', existing.id);
    if (error) return { ok: false, problems: [error.message] };
    return { ok: true, problems: [], leadId: existing.id, merged: true };
  }

  const { data, error } = await db
    .from('leads')
    .insert({
      user_id: userId,
      name: name || 'Registrant',
      phone: phone || null,
      email: email || null,
      source: `Form: ${form.title}`,
      // This is what the broadcast composer and the audience tools already filter on.
      csv_audience: form.slug,
      pipeline_stage: 'New Lead',
      status: 'New Lead',
      created_at: nowIso,
      updated_at: nowIso,
      last_activity_at: nowIso,
      custom_fields: {
        ...formCustomFields,
        // The same membership written the other way, which is how `groupsOf` reads it back.
        audience_groups: [form.slug],
        is_form_registration: true,
        registrations_count: 1,
      },
    })
    .select('id')
    .single();

  if (error) return { ok: false, problems: [error.message] };
  return { ok: true, problems: [], leadId: data?.id, merged: false };
}
