/**
 * WHAT EACH TEMPLATE PLACEHOLDER IS FILLED WITH.
 *
 * A WhatsApp template body carries placeholders — "Hi {{1}}, your {{2}} viewing is with {{3}}" — and
 * Meta rejects the send (132005) if any of them arrives empty. The composer used to let the owner
 * choose what each one meant, then throw the choice away: the worker filled {{1}} with the name, {{2}}
 * with the project title and {{3}} with the business name, always. So a template whose second
 * placeholder was an offer or a price sent the wrong sentence to every recipient, silently.
 *
 * The choice is now stored on the campaign (`variable_mappings`, migration 22) and read here, in one
 * place, by the worker. The defaults are unchanged, so a campaign created before the column existed
 * keeps sending exactly what it used to.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** The lead fields a placeholder can be mapped to. `value` is what is stored; `label` is what is shown. */
export const TEMPLATE_VARIABLE_FIELDS = [
  { value: 'name', label: 'Lead full name' },
  { value: 'phone', label: 'Lead phone number' },
  { value: 'email', label: 'Lead email address' },
  { value: 'property_title', label: 'Project / listing title' },
  { value: 'business_name', label: 'Your business name' },
  { value: 'csv_audience', label: 'CSV / audience tag' },
  { value: 'pipeline_stage', label: 'Pipeline stage' },
] as const;

export type TemplateVariableField = (typeof TEMPLATE_VARIABLE_FIELDS)[number]['value'];

/** The mapping a campaign gets when the owner chose nothing: the historical behaviour. */
export const LEGACY_VARIABLE_DEFAULTS: Record<string, TemplateVariableField> = {
  '1': 'name',
  '2': 'property_title',
  '3': 'business_name',
};

/** Read whatever was stored, tolerating null, a JSON string, or junk. */
export function readVariableMappings(raw: unknown): Record<string, TemplateVariableField> {
  let value: any = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value || '{}');
    } catch {
      return {};
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, TemplateVariableField> = {};
  for (const [key, field] of Object.entries(value)) {
    const name = String(field ?? '').trim() as TemplateVariableField;
    if (!key.trim()) continue;
    if (!TEMPLATE_VARIABLE_FIELDS.some((entry) => entry.value === name)) continue;
    out[String(key).trim()] = name;
  }
  return out;
}

/** Which field fills placeholder `index` (1-based) for this campaign. */
export function fieldForPlaceholder(
  mappings: Record<string, TemplateVariableField>,
  index: number,
): TemplateVariableField {
  return mappings[String(index)] ?? LEGACY_VARIABLE_DEFAULTS[String(index)] ?? 'business_name';
}

export interface VariableContext {
  lead?: {
    name?: string | null;
    phone?: string | null;
    email?: string | null;
    csv_audience?: string | null;
    pipeline_stage?: string | null;
  } | null;
  propertyTitle?: string | null;
  businessName?: string | null;
}

/**
 * The value one placeholder sends.
 *
 * Never empty: an empty parameter is a 132005 rejection for the whole message, so a missing value
 * falls back to something a person can read rather than to a blank.
 */
export function resolveVariableValue(field: TemplateVariableField, context: VariableContext): string {
  const lead = context.lead ?? {};
  const raw = (() => {
    switch (field) {
      case 'name':
        return lead.name;
      case 'phone':
        return lead.phone;
      case 'email':
        return lead.email;
      case 'property_title':
        return context.propertyTitle;
      case 'business_name':
        return context.businessName;
      case 'csv_audience':
        return String(lead.csv_audience ?? '').split(',')[0];
      case 'pipeline_stage':
        return lead.pipeline_stage;
      default:
        return '';
    }
  })();
  const cleaned = String(raw ?? '')
    // Zero-width and filler characters that some imports carry; Meta treats them as an empty value.
    .replace(/[\u3164\u200B-\u200D\uFEFF]/g, '')
    .trim();
  if (cleaned) return cleaned.slice(0, 300);
  return (context.businessName || 'your business').slice(0, 300);
}

/**
 * Store the mapping the composer chose on the campaign, ignoring anything it cannot use.
 *
 * Separate from the insert so a database that predates migration 22 still creates the campaign: the
 * caller retries without this when the column is missing.
 */
export function variableMappingsForWrite(raw: unknown): Record<string, TemplateVariableField> | null {
  const mappings = readVariableMappings(raw);
  return Object.keys(mappings).length ? mappings : null;
}

/** Does this database have the mapping column yet? */
export async function hasVariableMappingColumn(supabase: SupabaseClient): Promise<boolean> {
  try {
    const { error } = await supabase.from('whatsapp_broadcasts').select('variable_mappings').limit(1);
    return !error;
  } catch {
    return false;
  }
}
