/**
 * WHO A BROADCAST WILL ACTUALLY MESSAGE — one answer, computed one way.
 *
 * THE FAILURE THIS REPLACES
 * Three separate implementations decided who a campaign would message:
 *   - `POST /api/whatsapp/broadcasts` built the recipient rows,
 *   - `POST /api/whatsapp/broadcasts/preview` decided the number shown in the composer,
 *   - `POST /api/audiences/count` decided the number shown in the CRM audience picker.
 * They disagreed. The preview ignored lead-form ads entirely and used AND across every category;
 * the count used OR and offered a hardcoded stage list ("Qualified", "Closed") that does not exist in
 * any real pipeline; the create path required `lead.phone` while the preview counted
 * `custom_fields.whatsapp_number` as a valid number. So a screen could promise 40 people, refuse to
 * launch because none matched, or message 0 while claiming 12.
 *
 * Everything now resolves through `resolveBroadcastAudience`, and the number on the button is the
 * number of people the resolver returns. If the preview says 40, the campaign has 40 recipients.
 *
 * WHAT "MIX AND MATCH" MEANS HERE
 * A rule is a KIND plus the values picked inside it; values within one rule are OR'd (pick three
 * campaigns, get the people in any of them) and rules combine by `match` ('all' by default, 'any'
 * when the owner wants the union). On top of the rules the owner can:
 *   - search a name or a number and add that exact person,
 *   - type or paste phone numbers by hand,
 *   - exclude people who opted out or switched WhatsApp off (on by default),
 *   - exclude a stage ("everyone except Lost").
 *
 * ONE PERSON IS ONE MESSAGE
 * Recipient rows are deduped by phone. The CRM holds the same human several times (a portal lead, a
 * Meta lead and an imported CSV row are three rows and one phone), and the old code queued one
 * message per row — so the same person received the same campaign several times. The duplicate-send
 * gate exists because of exactly that.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { campaignNameOf, customFieldsOf, groupsOf } from '@/lib/audiences/filters';
import { scanAll } from '@/lib/supabase/paged';

/** What a rule can select on. Each kind reads ONE field of a lead, by name. */
export type AudienceRuleKind = 'campaign' | 'form' | 'source' | 'stage' | 'csv' | 'property' | 'group';

export interface AudienceRule {
  kind: AudienceRuleKind;
  /** Values inside a rule are OR'd. */
  values: string[];
}

export interface BroadcastAudience {
  /**
   * How the RULES combine. 'all' = every rule must match (campaign AND stage), 'any' = any rule
   * matches (campaign OR stage). Values inside one rule are always OR'd.
   */
  match?: 'any' | 'all';
  rules?: AudienceRule[];
  /**
   * Who to leave out. Any rule here matching a lead removes them, regardless of `match`: an exclusion
   * is a veto, not another criterion to satisfy. Values inside one exclusion rule are OR'd.
   */
  excludeRules?: AudienceRule[];
  /** Free text: matches a name, an email, or the last digits of a phone. */
  search?: string;
  /** People added by hand from the search results. */
  leadIds?: string[];
  /** Numbers typed or pasted by the owner. Always included, never filtered away. */
  manualNumbers?: string[];
  /** Stages to leave out ("everyone except Lost"). */
  excludeStages?: string[];
  /** Default TRUE: somebody who opted out is never messaged. */
  excludeOptedOut?: boolean;
  /** Default TRUE: a lead with WhatsApp switched off is not messaged. */
  excludeWhatsappOff?: boolean;
  /**
   * The old shape, still accepted so the flow builder and saved audiences keep working.
   * Mapped into rules rather than honoured separately — one code path decides.
   */
  legacy?: {
    targetType?: 'all' | 'custom' | 'audience_group';
    audienceGroupName?: string | null;
    recipientStage?: string | null;
    recipientPropertyId?: string | null;
    recipientCsvAudience?: string | null;
    sources?: string[];
    metaCampaigns?: string[];
    csvAudiences?: string[];
    pipelineStages?: string[];
    propertyIds?: string[];
  };
}

export interface AudiencePerson {
  /** Present unless the owner typed the number by hand. */
  leadId: string | null;
  name: string;
  /** Digits with the country code, ready for the Graph API. */
  phone: string;
  /** The number as the CRM stores it, so the screen never disagrees with the record. */
  rawPhone: string;
  source: string;
  campaign: string;
  form: string;
  stage: string;
  /** How this person got in: from a rule, from the search box, or typed by hand. */
  via: 'rule' | 'search' | 'picked' | 'manual';
}

export interface AudienceResolution {
  /** The people who will be messaged, one entry per phone number. */
  people: AudiencePerson[];
  /** The first N, for a preview table. */
  sample: AudiencePerson[];
  matched: number;
  /** Rows before deduplication: the CRM's view, not a person's. */
  matchedRows: number;
  duplicates: number;
  skippedNoPhone: number;
  skippedOptedOut: number;
  skippedWhatsappOff: number;
  skippedStage: number;
  manual: number;
  picked: number;
  scanned: number;
  /** True when the account has more leads than the scan ceiling, so counts may be short. */
  capped: boolean;
  /**
   * What the OTHER match mode would have reached.
   *
   * "0 people" is the worst thing a count can say without a reason: it is almost always `match: 'all'`
   * with two campaigns ticked, where no human can be in both. The scan already knows whether each lead
   * satisfied every rule or just one, so the alternate figure is free — and the screen can offer
   * "switch to any: 306 people" instead of leaving the owner staring at a zero.
   */
  alternate?: { match: 'any' | 'all'; matched: number };
  /** Plain words for the confirmation: "3 campaigns, 1 list — 412 people, 96 duplicates removed." */
  summary: string;
  /** Things the owner must know about this audience (a hand-picked contact with no number, …). */
  notes: string[];
}

/**
 * A phone number in the form WhatsApp accepts.
 *
 * The CRM holds numbers in every shape a human or a spreadsheet produced: "+91 98771 32623",
 * "09877132623", "919877132623", a bare ten-digit number, and — from a real import — a number that
 * already carried its country code and was given another one on the way in ("+91 919419893786").
 * Meta answers 131026 "message undeliverable" for a malformed number, which lands in the campaign as a
 * failure the owner cannot explain. So the number is normalised once, by this function, everywhere.
 *
 * Rules, in order: keep digits; drop a leading international prefix; drop a leading trunk zero; a
 * ten-digit number gets the default country code; a number that repeats the country code is collapsed;
 * anything still outside 10–15 digits is not a number we will dial.
 */
export function normaliseWhatsAppPhone(raw: unknown, defaultCountry = '91'): string {
  let digits = String(raw ?? '').replace(/\D/g, '');
  if (!digits) return '';
  // "0091…" is an international dialling prefix, not part of the number.
  digits = digits.replace(/^00+/, '');
  // A leading zero is a national trunk prefix.
  digits = digits.replace(/^0+/, '');
  const cc = defaultCountry.replace(/\D/g, '');

  if (digits.length === 10) digits = `${cc}${digits}`;
  // "91919419893786": country code twice. Collapse to the country code plus the national number.
  while (cc && digits.length === cc.length * 2 + 10 && digits.startsWith(`${cc}${cc}`)) {
    digits = `${cc}${digits.slice(cc.length * 2)}`;
  }
  // "9107973064497": the country code followed by a national number that still carries its trunk
  // zero (91 0797 306 4497). Meta rejects it as undeliverable, so drop the zero.
  if (cc && digits.startsWith(cc)) {
    const national = digits.slice(cc.length);
    const trimmed = national.replace(/^0+/, '');
    if (trimmed && trimmed !== national && trimmed.length >= 10 && trimmed.length <= 12) {
      digits = `${cc}${trimmed}`;
    }
  }
  if (digits.length < 10 || digits.length > 15) return '';
  return digits;
}

/** Lower-case, whitespace-collapsed comparison token — the reason "0 selected" stops happening. */
export function audienceToken(value: unknown): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** A lead row, as far as audience matching is concerned. */
type LeadRow = Record<string, any>;

/** The last ten digits — every duplicate rule in this codebase matches on them. */
function phoneKeyOf(lead: LeadRow): string {
  const fields = customFieldsOf(lead as any);
  const raw = lead.phone ?? fields?.whatsapp_number ?? fields?.phone_number ?? '';
  return String(raw ?? '').replace(/\D/g, '').slice(-10);
}

const LEAD_COLUMNS =
  'id, name, phone, email, source, ad_name, form_name, csv_audience, pipeline_stage, status, property_id, custom_fields, created_at, whatsapp_enabled, opted_out, last_call_status';

/** The value a rule compares against, for one lead. Kept in one place so preview and send agree. */
export function ruleValueFor(lead: LeadRow, kind: AudienceRuleKind): string[] {
  switch (kind) {
    case 'campaign': {
      const campaign = campaignNameOf(lead as any);
      return campaign ? [audienceToken(campaign)] : [];
    }
    case 'form':
      return lead.form_name ? [audienceToken(lead.form_name)] : [];
    case 'source':
      return lead.source ? [audienceToken(lead.source)] : [];
    case 'stage':
      return [audienceToken(lead.pipeline_stage || lead.status || '')].filter(Boolean);
    case 'csv':
      return String(lead.csv_audience ?? '')
        .split(',')
        .map((part) => audienceToken(part))
        .filter(Boolean);
    case 'property':
      return lead.property_id ? [String(lead.property_id)] : [];
    case 'group':
      return groupsOf(lead as any).map((group) => audienceToken(group));
    default:
      return [];
  }
}

/** Does this lead satisfy one rule? Values inside a rule are OR'd. */
export function leadMatchesRule(lead: LeadRow, rule: AudienceRule): boolean {
  if (!rule.values.length) return true; // an empty rule constrains nothing
  const wanted = new Set(rule.values.map((value) => audienceToken(value)));
  return ruleValueFor(lead, rule.kind).some((value) => wanted.has(value));
}

/** The rules a legacy filter maps onto, so old callers keep working through the new matcher. */
export function rulesFromLegacy(legacy: BroadcastAudience['legacy']): { rules: AudienceRule[]; match: 'any' | 'all' } {
  const rules: AudienceRule[] = [];
  const push = (kind: AudienceRuleKind, values?: (string | null | undefined)[] | null) => {
    const clean = (values ?? []).map((value) => String(value ?? '').trim()).filter(Boolean);
    if (clean.length) rules.push({ kind, values: clean });
  };

  if (legacy?.targetType === 'audience_group') {
    push('group', [legacy.audienceGroupName]);
  }
  push('campaign', legacy?.metaCampaigns);
  push('source', legacy?.sources);
  push('stage', legacy?.pipelineStages);
  push('csv', legacy?.csvAudiences);
  push('property', legacy?.propertyIds);
  // The single-value legacy fields the flow builder sends.
  if (legacy?.recipientStage && legacy.recipientStage !== 'All') push('stage', [legacy.recipientStage]);
  push('property', [legacy?.recipientPropertyId]);
  push('csv', [legacy?.recipientCsvAudience]);
  if (legacy?.targetType === 'audience_group' && !legacy?.audienceGroupName) {
    // A group target with no group is a mistake, not "everyone": match nobody.
    return { rules: [{ kind: 'group', values: ['__no_group_selected__'] }], match: 'all' };
  }
  return { rules, match: 'all' };
}

/** The audience a request asked for, from either the new shape or the legacy one. */
export function readAudience(input: any): BroadcastAudience {
  const source = input && typeof input === 'object' ? input : {};
  const fromLegacy = () => rulesFromLegacy(source.legacy ?? source);
  const rules: AudienceRule[] = Array.isArray(source.rules)
    ? source.rules
        .filter((rule: any) => rule && typeof rule.kind === 'string')
        .map((rule: any) => ({
          kind: rule.kind as AudienceRuleKind,
          values: (Array.isArray(rule.values) ? rule.values : []).map((value: any) => String(value)).filter((value: string) => value.trim()),
        }))
    : [];

  const legacy = rules.length ? { rules, match: (source.match === 'any' ? 'any' : 'all') as 'any' | 'all' } : fromLegacy();

  return {
    match: Array.isArray(source.rules) ? (source.match === 'any' ? 'any' : 'all') : legacy.match,
    rules: Array.isArray(source.rules) ? rules : legacy.rules,
    excludeRules: Array.isArray(source.excludeRules)
      ? source.excludeRules
          .filter((rule: any) => rule && typeof rule.kind === 'string')
          .map((rule: any) => ({
            kind: rule.kind as AudienceRuleKind,
            values: (Array.isArray(rule.values) ? rule.values : []).map((value: any) => String(value)).filter((value: string) => value.trim()),
          }))
          .filter((rule: AudienceRule) => rule.values.length > 0)
      : [],
    search: String(source.search ?? '').trim(),
    leadIds: (Array.isArray(source.leadIds) ? source.leadIds : []).map((id: any) => String(id)).filter(Boolean),
    manualNumbers: (Array.isArray(source.manualNumbers) ? source.manualNumbers : []).map((value: any) => String(value)),
    excludeStages: (Array.isArray(source.excludeStages) ? source.excludeStages : []).map((value: any) => String(value)),
    excludeOptedOut: source.excludeOptedOut !== false,
    excludeWhatsappOff: source.excludeWhatsappOff !== false,
    legacy: source.legacy ?? undefined,
  };
}

/** Human description of what was picked, for the launch confirmation and the audit row. */
export function describeAudience(audience: BroadcastAudience): string {
  const parts: string[] = [];
  const named: Record<AudienceRuleKind, [string, string]> = {
    campaign: ['campaign', 'campaigns'],
    form: ['lead form', 'lead forms'],
    source: ['source', 'sources'],
    stage: ['stage', 'stages'],
    csv: ['list', 'lists'],
    property: ['project', 'projects'],
    group: ['saved audience', 'saved audiences'],
  };
  for (const rule of audience.rules ?? []) {
    if (!rule.values.length) continue;
    const [one, many] = named[rule.kind] ?? ['filter', 'filters'];
    parts.push(`${rule.values.length} ${rule.values.length === 1 ? one : many}`);
  }
  if (audience.search) parts.push(`search "${audience.search}"`);
  if (audience.leadIds?.length) parts.push(`${audience.leadIds.length} hand-picked`);
  if (audience.manualNumbers?.length) parts.push(`${audience.manualNumbers.length} typed numbers`);
  for (const rule of audience.excludeRules ?? []) {
    if (!rule.values.length) continue;
    const [one, many] = named[rule.kind] ?? ['filter', 'filters'];
    parts.push(`minus ${rule.values.length} ${rule.values.length === 1 ? one : many}`);
  }
  if (audience.excludeStages?.length) parts.push(`minus ${audience.excludeStages.length} stage(s)`);
  if (!parts.length) return 'everyone you can reach';
  const joined = parts.join(' + ');
  return (audience.match ?? 'all') === 'any' ? `${joined} (any of them)` : joined;
}

interface ResolveOptions {
  /** Rows to read at most. A campaign is not allowed to scan the whole internet. */
  cap?: number;
  /** How many people to return in `sample`. */
  sampleSize?: number;
}

/**
 * Resolve an audience against the account's leads.
 *
 * Never throws: a read failure comes back as a zero-length result with `capped` false and an error
 * sentence in the summary, because a composer must still render and say "could not read" rather than
 * crash or claim nobody exists.
 */
export async function resolveBroadcastAudience(
  supabase: SupabaseClient,
  userId: string,
  audience: BroadcastAudience,
  opts: ResolveOptions = {},
): Promise<AudienceResolution> {
  const sampleSize = Math.max(1, opts.sampleSize ?? 50);
  const rules = (audience.rules ?? []).filter((rule) => rule.values.length > 0);
  const excludeRules = (audience.excludeRules ?? []).filter((rule) => rule.values.length > 0);
  const excludeStages = new Set((audience.excludeStages ?? []).map((stage) => audienceToken(stage)).filter(Boolean));
  const mode = audience.match ?? 'all';

  const empty = (error?: string): AudienceResolution => ({
    people: [],
    sample: [],
    matched: 0,
    matchedRows: 0,
    duplicates: 0,
    skippedNoPhone: 0,
    skippedOptedOut: 0,
    skippedWhatsappOff: 0,
    skippedStage: 0,
    manual: 0,
    picked: 0,
    scanned: 0,
    capped: false,
    summary: error ? `Could not read this account: ${error}` : 'Nobody matches this audience yet.',
    notes: [],
  });

  let rows: LeadRow[] = [];
  let capped = false;
  try {
    const scan = await scanAll<LeadRow>(
      () =>
        (supabase as any)
          .from('leads')
          .select(LEAD_COLUMNS)
          .eq('user_id', userId)
          .order('created_at', { ascending: false }),
      { cap: opts.cap ?? 60_000 },
    );
    if (scan.error && scan.rows.length === 0) return empty(scan.error);
    rows = scan.rows;
    capped = scan.capped;
  } catch (error: any) {
    return empty(String(error?.message ?? error));
  }

  const pickedIds = new Set((audience.leadIds ?? []).map(String));
  const search = audienceToken(audience.search);
  const searchDigits = String(audience.search ?? '').replace(/\D/g, '');

  let matchedRows = 0;
  let skippedNoPhone = 0;
  let skippedOptedOut = 0;
  let skippedWhatsappOff = 0;
  let skippedStage = 0;
  let skippedExcluded = 0;
  let picked = 0;
  const pickedNoPhoneNames: string[] = [];
  /** The people the OTHER match mode would have reached, deduped by phone. */
  const alternatePhones = new Set<string>();

  const candidates: { person: AudiencePerson; key: string }[] = [];
  const addCandidate = (lead: LeadRow, via: AudiencePerson['via']) => {
    const fields = customFieldsOf(lead as any);
    const rawPhone = String(lead.phone ?? fields?.whatsapp_number ?? fields?.phone_number ?? '');
    const phone = normaliseWhatsAppPhone(rawPhone);

    if (audience.excludeOptedOut !== false && lead.opted_out === true) {
      skippedOptedOut++;
      return;
    }
    if (audience.excludeWhatsappOff !== false && lead.whatsapp_enabled === false) {
      skippedWhatsappOff++;
      return;
    }
    if (!phone) {
      // A hand-picked person with no number is a mistake worth reporting, not a silent drop.
      skippedNoPhone++;
      if (via === 'picked') pickedNoPhoneNames.push(String(lead.name ?? 'a contact'));
      return;
    }
    candidates.push({
      person: {
        leadId: String(lead.id),
        name: String(lead.name ?? '').trim() || 'Unnamed contact',
        phone,
        rawPhone: rawPhone || phone,
        source: String(lead.source ?? ''),
        campaign: String(campaignNameOf(lead as any) ?? ''),
        form: String(lead.form_name ?? ''),
        stage: String(lead.pipeline_stage || lead.status || ''),
        via,
      },
      key: phone,
    });
  };

  for (const lead of rows) {
    const isPicked = pickedIds.has(String(lead.id));

    // An explicit pick always gets in; the rules do not have to agree.
    if (isPicked) {
      matchedRows++;
      picked++;
      addCandidate(lead, 'picked');
      continue;
    }

    // Search narrows whatever else was chosen, so it never widens the audience on its own.
    if (search) {
      const haystack = audienceToken(`${lead.name ?? ''} ${lead.email ?? ''}`);
      const phoneDigits = String(lead.phone ?? '').replace(/\D/g, '');
      const hit = haystack.includes(search) || (searchDigits.length >= 3 && phoneDigits.includes(searchDigits));
      if (!hit) continue;
    }

    if (excludeStages.size) {
      const stage = audienceToken(lead.pipeline_stage || lead.status || '');
      if (excludeStages.has(stage)) {
        skippedStage++;
        continue;
      }
    }

    /**
     * EXCLUSIONS ARE A VETO, NOT A CRITERION.
     *
     * "everyone from these campaigns except my existing customers" is one thought, and it must not be
     * satisfiable by switching AND to OR — an exclusion removes a person no matter which rule would
     * have included them.
     */
    if (excludeRules.length && excludeRules.some((rule) => leadMatchesRule(lead, rule))) {
      skippedExcluded++;
      continue;
    }

    /**
     * ONE PASS, BOTH ANSWERS.
     *
     * The scan is the expensive part, so while the lead is in hand we work out whether it satisfies
     * every rule AND whether it satisfies any. That is what makes "0 people — but 306 would match if you
     * switched to any" possible, which is the difference between a dead end and a decision.
     */
    if (!rules.length) {
      matchedRows++;
      addCandidate(lead, search ? 'search' : 'rule');
      continue;
    }

    const perRule = rules.map((rule) => leadMatchesRule(lead, rule));
    const satisfiesAll = perRule.every(Boolean);
    const satisfiesAny = perRule.some(Boolean);
    const included = mode === 'any' ? satisfiesAny : satisfiesAll;
    const alternate = mode === 'any' ? satisfiesAll : satisfiesAny;

    if (alternate && !included) {
      const key = phoneKeyOf(lead);
      if (key && !alternatePhones.has(key)) alternatePhones.add(key);
    }
    if (!included) continue;

    matchedRows++;
    addCandidate(lead, search ? 'search' : 'rule');
  }

  // Typed numbers: always included, deduped against the leads below.
  let manual = 0;
  for (const raw of audience.manualNumbers ?? []) {
    const phone = normaliseWhatsAppPhone(raw);
    if (!phone) continue;
    manual++;
    candidates.push({
      person: {
        leadId: null,
        name: 'Added by number',
        phone,
        rawPhone: String(raw).trim(),
        source: 'Typed number',
        campaign: '',
        form: '',
        stage: '',
        via: 'manual',
      },
      key: phone,
    });
  }

  // ONE PERSON, ONE MESSAGE.
  const seen = new Map<string, AudiencePerson>();
  let duplicates = 0;
  for (const { person, key } of candidates) {
    const existing = seen.get(key);
    if (existing) {
      duplicates++;
      // Prefer the row that carries a name; a lead record beats "Added by number".
      if ((existing.name === 'Unnamed contact' || existing.name === 'Added by number') && person.name !== 'Unnamed contact') {
        seen.set(key, { ...person, via: existing.via === 'manual' ? 'manual' : person.via });
      }
      continue;
    }
    seen.set(key, person);
  }

  const people = Array.from(seen.values());
  const summaryParts = [
    `${people.length} ${people.length === 1 ? 'person' : 'people'} will be messaged`,
  ];
  if (duplicates) summaryParts.push(`${duplicates} duplicate ${duplicates === 1 ? 'number' : 'numbers'} collapsed`);
  if (skippedNoPhone) summaryParts.push(`${skippedNoPhone} without a usable number`);
  if (skippedOptedOut) summaryParts.push(`${skippedOptedOut} opted out`);
  if (skippedWhatsappOff) summaryParts.push(`${skippedWhatsappOff} with WhatsApp switched off`);
  if (skippedStage) summaryParts.push(`${skippedStage} in an excluded stage`);
  if (skippedExcluded) summaryParts.push(`${skippedExcluded} left out on purpose`);
  if (manual) summaryParts.push(`${manual} typed by hand`);
  if (capped) summaryParts.push('count may be short (large account)');

  const notes: string[] = [];
  if (pickedNoPhoneNames.length) {
    notes.push(
      `${pickedNoPhoneNames.slice(0, 3).join(', ')}${pickedNoPhoneNames.length > 3 ? ` and ${pickedNoPhoneNames.length - 3} more` : ''} ` +
        `${pickedNoPhoneNames.length === 1 ? 'has' : 'have'} no usable number and will be skipped.`,
    );
  }

  return {
    people,
    sample: people.slice(0, sampleSize),
    matched: people.length,
    matchedRows,
    duplicates,
    skippedNoPhone,
    skippedOptedOut,
    skippedWhatsappOff,
    skippedStage,
    manual,
    picked,
    scanned: rows.length,
    capped,
    ...(rules.length && alternatePhones.size
      ? { alternate: { match: mode === 'all' ? ('any' as const) : ('all' as const), matched: alternatePhones.size } }
      : {}),
    summary: summaryParts.join(' · '),
    notes,
  };
}
