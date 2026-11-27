import {
  campaignNameOf,
  isInGroup,
  normalisePhone,
  type AudienceLead,
} from './filters';

/**
 * Who a campaign actually sends to.
 *
 * The WhatsApp broadcast route had this logic inline, and the Audience Maker had its own near-copy.
 * Both answered "does this lead belong?" — so a group could contain a lead the broadcast then
 * refused (no phone, WhatsApp disabled) while the UI still promised the full count. Here the answer
 * is one function, and the difference between "selected" and "reachable" is reported, not hidden.
 */

export interface AudienceGroupTarget {
  targetType: 'audience_group';
  audienceGroupName: string;
}

export interface CustomTarget {
  targetType: 'custom';
  csvAudiences?: string[];
  sources?: string[];
  pipelineStages?: string[];
  propertyIds?: string[];
  metaCampaigns?: string[];
}

export type AudienceTarget = AudienceGroupTarget | CustomTarget;

export interface RecipientCriteria {
  audienceFilter?: AudienceTarget | null;
  /** The older, single-value filters the UI still sends. */
  recipientStage?: string | null;
  recipientPropertyId?: string | null;
  recipientCsvAudience?: string | null;
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.map((v) => String(v ?? '').trim()).filter(Boolean) : [];
}

/**
 * Does this lead match the audience being targeted?
 *
 * An audience group is matched by TAG (either storage), and a custom target requires every supplied
 * category to match — the UI's rule, kept. No filter at all means every lead, which is why the
 * caller is expected to say the number out loud before anything is sent.
 */
export function matchesAudienceTarget(lead: AudienceLead, criteria: RecipientCriteria): boolean {
  const target = criteria.audienceFilter ?? null;

  if (target?.targetType === 'audience_group') {
    return isInGroup(lead, target.audienceGroupName);
  }

  if (target?.targetType === 'custom') {
    if (list(target.csvAudiences).length) {
      const csvs = String(lead.csv_audience ?? '')
        .split(',')
        .map((s) => s.trim());
      if (!list(target.csvAudiences).some((aud) => csvs.includes(aud))) return false;
    }
    if (list(target.sources).length && !list(target.sources).includes(String(lead.source ?? ''))) return false;
    if (list(target.pipelineStages).length && !list(target.pipelineStages).includes(String(lead.pipeline_stage ?? ''))) return false;
    if (list(target.propertyIds).length && !list(target.propertyIds).includes(String(lead.property_id ?? ''))) return false;
    if (list(target.metaCampaigns).length) {
      const campaign = campaignNameOf(lead);
      if (!campaign || !list(target.metaCampaigns).includes(campaign)) return false;
    }
    return true;
  }

  if (criteria.recipientStage && criteria.recipientStage !== 'All') {
    if (String(lead.pipeline_stage ?? '') !== criteria.recipientStage) return false;
  }
  if (criteria.recipientPropertyId && String(lead.property_id ?? '') !== criteria.recipientPropertyId) return false;
  if (criteria.recipientCsvAudience) {
    // Either storage counts. This used to require the csv list FIRST and only then consider
    // custom_fields, so a lead tagged through custom_fields.audience_groups alone was silently
    // missing from every campaign targeted by the older single-value filter.
    if (!isInGroup(lead, criteria.recipientCsvAudience)) return false;
  }
  return true;
}

export interface SelectionSummary {
  selected: AudienceLead[];
  /** Matched the audience but cannot be messaged — said out loud rather than dropped in silence. */
  unreachable: { id: string; name: string | null; reason: string }[];
  /**
   * The same human, stored as more than one lead row.
   *
   * Reported as a count rather than silently collapsed, because the count is the
   * evidence that the CRM has duplicate leads and someone should merge them.
   */
  duplicates: { id: string; name: string | null; phone: string; sameAs: string }[];
}

/**
 * The identity of a PERSON, as opposed to the identity of a row.
 *
 * Last ten digits: country code and formatting vary between the Meta forms that
 * create these rows, so "+91 82888 35235", "918288835235" and "8288835235" are
 * one person. Ten is India's national length and also what a local number carries
 * when stored without a country code.
 */
function phoneKey(phone: unknown): string {
  return String(phone ?? '').replace(/\D/g, '').slice(-10);
}

/** Select the recipients for a WhatsApp campaign, and say who could not be reached and why. */
export function selectCampaignRecipients(
  leads: AudienceLead[],
  criteria: RecipientCriteria,
  opts: { channel?: 'whatsapp' | 'call'; limit?: number } = {}
): SelectionSummary {
  const channel = opts.channel ?? 'whatsapp';
  const selected: AudienceLead[] = [];
  const unreachable: SelectionSummary['unreachable'] = [];
  const duplicates: SelectionSummary['duplicates'] = [];

  /**
   * ONE MESSAGE PER PERSON, NOT PER ROW.
   *
   * Found on a live account: an owner's own number existed as FORTY lead rows — one
   * human arriving through several Meta forms — and a weekly send messaged four of
   * them in the same minute. Every layer below was individually correct; the only
   * thing wrong was that "who to message" was answered per lead row.
   *
   * So the audience is keyed on the phone, not the id, for both channels: a
   * broadcast to a duplicated number and a dialer run over duplicated rows are the
   * same defect with different hardware.
   */
  const seen = new Map<string, AudienceLead>();

  for (const lead of leads) {
    if (!matchesAudienceTarget(lead, criteria)) continue;
    if (lead.whatsapp_enabled === false) {
      unreachable.push({ id: String(lead.id), name: lead.name ?? null, reason: 'WhatsApp is turned off for this lead' });
      continue;
    }
    const phone = normalisePhone(lead.phone);
    if (!phone) {
      unreachable.push({ id: String(lead.id), name: lead.name ?? null, reason: 'no usable phone number' });
      continue;
    }

    const key = phoneKey(phone);
    const first = key ? seen.get(key) : undefined;
    if (first) {
      duplicates.push({
        id: String(lead.id),
        name: lead.name ?? null,
        phone: String(phone),
        sameAs: String(first.id),
      });
      continue;
    }
    if (key) seen.set(key, lead);

    selected.push(lead);
    // The limit counts reachable PEOPLE, which is what it always meant.
    if (opts.limit && selected.length >= opts.limit) break;
  }

  return { selected, unreachable, duplicates };
}

/** A sentence naming the audience, for a tool result or an approval card. */
export function describeTarget(criteria: RecipientCriteria): string {
  const target = criteria.audienceFilter ?? null;
  if (target?.targetType === 'audience_group') return `the audience group "${target.audienceGroupName}"`;
  if (target?.targetType === 'custom') {
    const parts: string[] = [];
    if (list(target.csvAudiences).length) parts.push(`list ${list(target.csvAudiences).join(' / ')}`);
    if (list(target.sources).length) parts.push(`source ${list(target.sources).join(' / ')}`);
    if (list(target.pipelineStages).length) parts.push(`stage ${list(target.pipelineStages).join(' / ')}`);
    if (list(target.propertyIds).length) parts.push(`property ${list(target.propertyIds).join(' / ')}`);
    if (list(target.metaCampaigns).length) parts.push(`campaign ${list(target.metaCampaigns).join(' / ')}`);
    return parts.length ? parts.join(' AND ') : 'every lead on the account';
  }
  if (criteria.recipientCsvAudience) return `the audience group "${criteria.recipientCsvAudience}"`;
  if (criteria.recipientStage && criteria.recipientStage !== 'All') return `every lead in stage ${criteria.recipientStage}`;
  if (criteria.recipientPropertyId) return `every lead for that property`;
  return 'every lead on the account';
}
