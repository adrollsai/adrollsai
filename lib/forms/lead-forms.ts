/**
 * WEBINAR / REGISTRATION FORMS.
 *
 * WHY THESE LIVE IN `profiles.business_info` AND NOT IN A NEW TABLE
 * Registrations have to be selectable in WhatsApp broadcasts and in automations on day one, and both
 * of those work off `leads` — its `source`, its `csv_audience` and its `custom_fields`. A separate
 * `form_submissions` table would have been a second audience nobody's filter could see. So the
 * DEFINITION is configuration (small, edited rarely, belongs to the account) and every REGISTRATION
 * becomes a real lead, which is what makes the audience work everywhere without new plumbing.
 *
 * The shape of `business_info` is already a JSON bag the product reads and writes for KYC, voice
 * config and channels, and `lead_forms` is one more key — additive, and invisible to the code that
 * reads the others.
 *
 * WHAT A REGISTRATION CARRIES, AND WHY EACH FIELD MATTERS
 *   source        = "Form: <title>"   so the CRM and the source filter can see where they came from
 *   csv_audience  = <form slug>       so the existing audience-group filter can select this webinar
 *   custom_fields = form id, slug, title, the answers in the form's own order, and when it arrived
 * Because those three are exactly what `matchesAudienceTarget` and `selectCampaignRecipients` already
 * read, "everyone who registered for Tuesday's webinar" is a filter that exists today.
 */

/** The field kinds a form may contain. Deliberately the ones a real registration form needs. */
export const LEAD_FORM_FIELD_TYPES = [
  'text',
  'email',
  'phone',
  'number',
  'textarea',
  'date',
  'select',
  'radio',
  'checkbox',
  'consent',
] as const;

export type LeadFormFieldType = (typeof LEAD_FORM_FIELD_TYPES)[number];

export interface LeadFormField {
  /** Stable key used in the stored answers. Derived from the label at creation and never changed. */
  key: string;
  label: string;
  type: LeadFormFieldType;
  required: boolean;
  placeholder?: string;
  /** For select / radio / checkbox. */
  options?: string[];
  helpText?: string;
}

export interface LeadFormDefinition {
  id: string;
  /** Public URL segment: /register/<slug>. */
  slug: string;
  title: string;
  description?: string;
  fields: LeadFormField[];
  submitLabel?: string;
  successTitle?: string;
  successMessage?: string;
  /** Where to send the registrant after success (e.g. a WhatsApp group invite or a thank-you page). */
  redirectUrl?: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface LeadFormStore {
  lead_forms?: LeadFormDefinition[];
}

const MAX_FORMS = 40;
const MAX_FIELDS = 25;

/** A URL-safe slug from a title, plus a short suffix so two "Webinar" forms never collide. */
export function slugifyFormTitle(title: string, existing: string[] = []): string {
  const base =
    String(title || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'form';
  if (!existing.includes(base)) return base;
  for (let i = 2; i < 500; i++) {
    const candidate = `${base}-${i}`;
    if (!existing.includes(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** Stable answer key from a human label, so stored answers stay readable and ORDERED. */
export function fieldKeyFor(label: string, taken: string[] = []): string {
  const base =
    String(label || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 40) || 'field';
  if (!taken.includes(base)) return base;
  for (let i = 2; i < 200; i++) {
    const candidate = `${base}_${i}`;
    if (!taken.includes(candidate)) return candidate;
  }
  return `${base}_${Date.now().toString(36)}`;
}

export interface NormalisedFormInput {
  ok: boolean;
  problems: string[];
  form?: Omit<LeadFormDefinition, 'createdAt' | 'updatedAt' | 'id' | 'slug'> & { slug: string };
}

/**
 * Validate and normalise a form the owner submitted.
 *
 * A form that cannot collect a name or a phone is not a registration form — those two are what every
 * downstream feature (WhatsApp, calling, dedupe by phone) is built on. So a name and a phone/email
 * contact field are required, and the reason is stated rather than enforced silently.
 */
export function normaliseFormInput(input: any, existingSlugs: string[] = []): NormalisedFormInput {
  const problems: string[] = [];
  const title = String(input?.title ?? '').trim();
  if (!title) problems.push('A form needs a title — it is what the registration link is named after.');

  const rawFields = Array.isArray(input?.fields) ? input.fields : [];
  const fields: LeadFormField[] = [];
  const taken: string[] = [];

  for (const raw of rawFields.slice(0, MAX_FIELDS)) {
    const label = String(raw?.label ?? '').trim();
    if (!label) continue;
    const type = (LEAD_FORM_FIELD_TYPES as readonly string[]).includes(String(raw?.type))
      ? (String(raw.type) as LeadFormFieldType)
      : 'text';
    const options =
      type === 'select' || type === 'radio' || type === 'checkbox'
        ? (Array.isArray(raw?.options) ? raw.options : String(raw?.options ?? '').split(','))
            .map((o: any) => String(o).trim())
            .filter(Boolean)
        : undefined;
    if (options && options.length === 0) {
      problems.push(`"${label}" is a ${type} with no options to choose from.`);
      continue;
    }
    const key = fieldKeyFor(raw?.key || label, taken);
    taken.push(key);
    fields.push({
      key,
      label,
      type,
      required: raw?.required === true,
      ...(raw?.placeholder ? { placeholder: String(raw.placeholder).slice(0, 120) } : {}),
      ...(raw?.helpText ? { helpText: String(raw.helpText).slice(0, 200) } : {}),
      ...(options ? { options } : {}),
    });
  }

  if (fields.length === 0) problems.push('A form needs at least one question.');

  const hasName = fields.some((f) => /name/i.test(f.key) || /name/i.test(f.label));
  const hasContact = fields.some((f) => f.type === 'phone' || f.type === 'email');
  if (!hasName) problems.push('Add a name field — every registration has to end up as a lead with a name.');
  if (!hasContact) problems.push('Add a phone or email field — WhatsApp reminders and calling need a contact.');

  const slug = String(input?.slug ?? '').trim() || slugifyFormTitle(title, existingSlugs);

  if (problems.length) return { ok: false, problems };

  return {
    ok: true,
    problems: [],
    form: {
      slug,
      title,
      ...(input?.description ? { description: String(input.description).slice(0, 600) } : {}),
      fields,
      ...(input?.submitLabel ? { submitLabel: String(input.submitLabel).slice(0, 40) } : {}),
      ...(input?.successTitle ? { successTitle: String(input.successTitle).slice(0, 120) } : {}),
      ...(input?.successMessage ? { successMessage: String(input.successMessage).slice(0, 600) } : {}),
      ...(input?.redirectUrl ? { redirectUrl: String(input.redirectUrl).slice(0, 400) } : {}),
      isActive: input?.isActive !== false,
    },
  };
}

/** Forms for an account, newest first. Tolerates a business_info that is a string, an object, or junk. */
export function readForms(businessInfo: unknown): LeadFormDefinition[] {
  const bi = typeof businessInfo === 'string'
    ? (() => { try { return JSON.parse(businessInfo || '{}'); } catch { return {}; } })()
    : (businessInfo || {});
  const list = Array.isArray((bi as LeadFormStore)?.lead_forms) ? (bi as LeadFormStore).lead_forms! : [];
  return list
    .filter((f) => f && typeof f === 'object' && f.id && f.slug)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function findFormBySlug(businessInfo: unknown, slug: string): LeadFormDefinition | null {
  const wanted = String(slug || '').trim().toLowerCase();
  if (!wanted) return null;
  return readForms(businessInfo).find((f) => f.slug.toLowerCase() === wanted) || null;
}

/** The value an answer must satisfy. Pure, so the gate can test every field type. */
export function validateAnswer(field: LeadFormField, value: unknown): { ok: boolean; problem?: string; cleaned?: string } {
  const isBlank =
    value === undefined ||
    value === null ||
    (Array.isArray(value) ? value.length === 0 : String(value).trim().length === 0);

  if (isBlank) {
    if (field.required) return { ok: false, problem: `"${field.label}" is required.` };
    return { ok: true, cleaned: '' };
  }

  if (field.type === 'checkbox') {
    const list = (Array.isArray(value) ? value : [value]).map((v) => String(v).trim()).filter(Boolean);
    const allowed = field.options ?? [];
    const bad = list.filter((v) => !allowed.includes(v));
    if (bad.length) return { ok: false, problem: `"${field.label}" has an option that is not on this form: ${bad[0]}.` };
    return { ok: true, cleaned: list.join(', ') };
  }

  if (field.type === 'select' || field.type === 'radio') {
    const single = String(value).trim();
    const allowed = field.options ?? [];
    if (!allowed.includes(single)) return { ok: false, problem: `"${field.label}" must be one of: ${allowed.join(', ')}.` };
    return { ok: true, cleaned: single };
  }

  const text = String(value).trim();
  if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(text)) {
    return { ok: false, problem: `"${field.label}" does not look like an email address.` };
  }
  if (field.type === 'phone') {
    const digits = text.replace(/\D/g, '');
    if (digits.length < 10) return { ok: false, problem: `"${field.label}" needs at least 10 digits.` };
    if (digits.length > 15) return { ok: false, problem: `"${field.label}" has too many digits.` };
    return { ok: true, cleaned: text };
  }
  if (field.type === 'number' && !Number.isFinite(Number(text))) {
    return { ok: false, problem: `"${field.label}" must be a number.` };
  }
  if (field.type === 'date' && Number.isNaN(new Date(text).getTime())) {
    return { ok: false, problem: `"${field.label}" must be a date.` };
  }
  if (field.type === 'consent') {
    return { ok: true, cleaned: 'Yes' };
  }
  return { ok: true, cleaned: text.slice(0, 2_000) };
}
