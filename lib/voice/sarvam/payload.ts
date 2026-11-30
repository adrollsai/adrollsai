/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Turning one lead into one Sarvam call, and one webhook back into lead/call_logs values.
 *
 * THE CONTRACT WE RELY ON
 * We keep one agent in Sarvam and personalise it per call with `agent_variables`. That is the only
 * shape that scales: Sarvam's public API cannot create an agent, so a per-tenant agent is not
 * something the product can do, and it would not be desirable anyway — one agent means one prompt
 * to improve, and the tenant-specific facts arrive as variables.
 *
 * Consequence worth remembering: any variable named here must be DECLARED on the agent in Sarvam,
 * otherwise their validator rejects the call. `docs/sarvam-voice.md` carries the exact variable list
 * and a paste-ready agent prompt that references all of them.
 */

import { normaliseLanguage } from './config';
import { readJsonObject } from '@/lib/flows/json-column';
import type { InstantOutboundBody } from './client';
import type {
  SarvamAttemptWebhook,
  SarvamCallOutcome,
  SarvamConfig,
  SarvamInboundWebhook,
  SarvamWebhookPayload,
  SarvamWebhookRef,
} from './types';

/**
 * E.164, Indian by default.
 *
 * The lead queue stores numbers in every format the CRM has ever received; Sarvam rejects anything
 * that is not E.164 with a 422 at dial time. Normalising here means a real call is not lost to a
 * spacing character.
 */
export function toE164(raw: string | null | undefined): string {
  let digits = String(raw ?? '').replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = `+${digits.slice(1).replace(/\D/g, '')}`;
  else digits = digits.replace(/\D/g, '');
  const bare = digits.replace(/\D/g, '');
  if (digits.startsWith('+')) return `+${bare}`;
  if (bare.length === 10) return `+91${bare}`; // Indian mobile without country code
  if (bare.length === 11 && bare.startsWith('0')) return `+91${bare.slice(1)}`;
  if (bare.length === 12 && bare.startsWith('91')) return `+${bare}`;
  return `+${bare}`;
}

/** Sarvam's `initial_language_name` enum value for whatever the account is set to. */
export function languageNameFor(raw: unknown): string {
  return normaliseLanguage(raw);
}

interface Leadish {
  id?: string;
  name?: string | null;
  phone?: string | null;
  custom_fields?: Record<string, any> | null;
  pipeline_stage?: string | null;
  source?: string | null;
}

interface Profileish {
  id?: string;
  business_name?: string | null;
  industry?: string | null;
  full_name?: string | null;
  contact_number?: string | null;
  mission_statement?: string | null;
  custom_prompt?: string | null;
  custom_domain?: string | null;
  whitelabel_domain?: string | null;
  email?: string | null;
  business_info?: unknown;
}

function firstNonEmpty(...values: unknown[]): string {
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (s) return s;
  }
  return '';
}

/**
 * THE AGENT'S DECLARED VARIABLES — the exact set Sarvam validates against.
 *
 * Verified against the live API: sending a variable the agent does not declare fails the whole call
 * with `422 Agent variables '{"x"}' not found in agent variables of app '…'`. So this list is not
 * documentation, it is the contract, and callers cannot smuggle extra keys past it.
 */
export const SARVAM_AGENT_VARIABLES = [
  'budget',
  'business_name',
  'business_pitch',
  'business_type',
  'call_objective',
  'call_summary',
  'callback_number',
  'campaign_name',
  'disposition',
  'interest_level',
  'lead_id',
  'lead_name',
  'lead_phone',
  'lead_source',
  'lead_stage',
  'next_step',
  'notes',
  'offer',
  'owner_name',
  'summary',
  'timeline',
  'user_name',
  'website',
] as const;

const DECLARED = new Set<string>(SARVAM_AGENT_VARIABLES);

/** Drop anything the agent does not declare, so one stray key cannot fail a live call. */
function onlyDeclared(extra: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!extra) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (DECLARED.has(key)) out[key] = value;
  }
  return out;
}

/** Everything the agent is allowed to know about this call. Keys are snake_case on purpose. */
export function buildAgentVariables(input: {
  lead: Leadish;
  profile: Profileish;
  businessInfo: Record<string, any>;
  campaignName?: string | null;
  objective?: string | null;
  extra?: Record<string, unknown>;
}): Record<string, unknown> {
  const { lead, profile, businessInfo } = input;
  const cf = lead.custom_fields && typeof lead.custom_fields === 'object' ? lead.custom_fields : {};
  const businessName = firstNonEmpty(profile.business_name, businessInfo.business_name, 'your business');
  const domain = firstNonEmpty(profile.custom_domain, profile.whitelabel_domain);

  return {
    // who is being called
    lead_id: lead.id || '',
    lead_name: firstNonEmpty(lead.name, cf.name, 'there'),
    lead_phone: toE164(lead.phone),
    lead_stage: firstNonEmpty(lead.pipeline_stage),
    lead_source: firstNonEmpty(lead.source, cf.source),

    // who is calling
    business_name: businessName,
    business_type: firstNonEmpty(profile.industry, businessInfo.industry, businessInfo.business_type),
    owner_name: firstNonEmpty(profile.full_name, businessInfo.owner_name),
    business_pitch: firstNonEmpty(profile.mission_statement, businessInfo.mission_statement, businessInfo.description),
    website: domain ? `https://${domain.replace(/^https?:\/\//, '')}` : firstNonEmpty(businessInfo.website),
    callback_number: firstNonEmpty(profile.contact_number, businessInfo.contact_number),

    // why we are calling
    call_objective: firstNonEmpty(input.objective, cf.call_objective, 'understand what they are looking for and offer to help'),
    campaign_name: firstNonEmpty(input.campaignName),
    offer: firstNonEmpty(cf.offer, businessInfo.current_offer, businessInfo.offer),

    /**
     * THE AGENT'S OWN VARIABLE CONTRACT — all 23 names, sent on every call.
     *
     * These are exactly the variables declared on the agent in Sarvam (the Instant-outbound recipe in
     * Deploy with code prints them). Nine of them are OUTPUT variables the agent fills during the
     * conversation: budget, timeline, disposition, interest_level, next_step, summary, notes,
     * call_summary. They are sent as empty strings because Sarvam validates the full set and echoes
     * the answered values back in `final_agent_variables` on the webhook.
     *
     * Sending only the 14 we can populate is what would make a call fail validation with a message
     * naming a variable we never passed.
     */
    user_name: firstNonEmpty(businessInfo.owner_name, profile.full_name, businessName),
    budget: firstNonEmpty(cf.budget),
    timeline: firstNonEmpty(cf.timeline),
    disposition: '',
    interest_level: '',
    next_step: '',
    summary: '',
    notes: '',
    call_summary: '',

    // Anything the caller wanted passed through — filtered to the declared set, because Sarvam
    // fails the entire call for a single undeclared key.
    ...onlyDeclared(input.extra),
  };
}

/**
 * The opening line.
 *
 * Sarvam's `initial_bot_message` overrides the agent's own greeting for this call. It is set only
 * when we actually have something better than the agent's default — an empty override would make
 * the agent open with silence, which sounds like a dropped call.
 */
export function buildGreeting(input: {
  lead: Leadish;
  businessInfo: Record<string, any>;
  explicit?: string | null;
  /** Sarvam's language enum value, e.g. 'Hindi'. Defaults to Hindi. */
  language?: string | null;
}): string | null {
  const explicit = firstNonEmpty(input.explicit, input.businessInfo.voice_greeting);
  if (explicit) return explicit;

  // A canned Hinglish opener sent to a Tamil lead is worse than no opener: the agent would have to
  // recover from a sentence in the wrong language. Only the two languages we can write by hand are
  // generated here; otherwise the agent opens in its own configured language, naming the lead.
  const language = String(input.language || 'Hindi');
  if (language !== 'Hindi' && language !== 'English') return null;

  const name = firstNonEmpty(input.lead.name);
  const business = firstNonEmpty(input.businessInfo.business_name, 'our team');
  if (language === 'English') {
    return name
      ? `Hello ${name.split(' ')[0]}, this is ${business} calling. Is this a good time for two minutes?`
      : `Hello, this is ${business} calling. Is this a good time for two minutes?`;
  }
  return name
    ? `Namaste ${name.split(' ')[0]}, main ${business} se baat kar rahi hoon. Do minute hain aapke paas?`
    : `Namaste, main ${business} se baat kar rahi hoon. Do minute hain aapke paas?`;
}

/** Assemble the POST body for one call. */
export function buildInstantOutboundBody(input: {
  config: SarvamConfig;
  lead: Leadish;
  profile: Profileish;
  businessInfo: Record<string, any>;
  campaignName?: string | null;
  campaignId?: string | null;
  userId?: string | null;
  objective?: string | null;
  greeting?: string | null;
  language?: string | null;
  extraVariables?: Record<string, unknown>;
  webhookUrl: string;
  /** Pre-resolved target; defaults to the inline URL when absent. */
  webhookRef?: SarvamWebhookRef;
}): InstantOutboundBody {
  const variables = buildAgentVariables({
    lead: input.lead,
    profile: input.profile,
    businessInfo: input.businessInfo,
    campaignName: input.campaignName,
    objective: input.objective,
    extra: input.extraVariables,
  });

  const languageName = languageNameFor(input.language || input.config.language);
  const greeting = buildGreeting({
    lead: input.lead,
    businessInfo: input.businessInfo,
    explicit: input.greeting,
    language: languageName,
  });

  return {
    app_config: {
      app_id: input.config.appId,
      app_version: input.config.appVersion,
      app_type: 'agent',
      connection_config: {
        connection_id: input.config.connectionId,
        agent_phone_number: toE164(input.config.agentNumber),
      },
      agent_variables: variables,
      app_overrides: {
        ...(greeting ? { initial_bot_message: greeting } : {}),
        initial_language_name: languageName,
      },
    },
    user_config: { user_phone_number: toE164(input.lead.phone) },
    /**
     * INSTANT OUTBOUND TAKES A RAW `url`, NOT A `webhook_id` — verified against the live API:
     * sending `webhook_id` here returns 422 `webhook_config.url: Field required`. Stored webhook
     * configs (and therefore signed deliveries) are a deployments/campaigns feature only.
     *
     * So instant calls are authenticated by the secret carried in the URL instead, and the webhook
     * route enforces it (`?secret=`). Correlation rides in metadata either way, because the number
     * alone cannot tell two leads apart when a family shares one phone.
     */
    webhook_config: {
      url: input.webhookUrl,
      metadata: {
        lead_id: input.lead.id || null,
        user_id: input.userId || null,
        campaign_id: input.campaignId || null,
      },
    },
  };
}

/**
 * `leads.custom_fields` is a TEXT column that holds JSON, so PostgREST hands it back as a STRING.
 *
 * Reading it as an object (`lead.custom_fields?.x`) silently yields undefined, and re-writing an
 * object built from "{}" then DROPS every key that was already there. Both failures are invisible:
 * the write succeeds, the row just quietly loses its bookkeeping. Always read through this.
 *
 * Delegates to `lib/flows/json-column.ts`, which the flow condition evaluators use too — one
 * definition of "what is in this column", because there is one column.
 */
export function readCustomFields(raw: unknown): Record<string, any> {
  return readJsonObject(raw);
}

/* ---------------------------------------------------------------------------------------------
 * Webhook → our rows
 * ------------------------------------------------------------------------------------------- */

/** Sarvam's four statuses collapsed onto the `leads.voice_call_status` vocabulary the UI reads. */
export function mapAttemptStatus(status: string): {
  leadStatus: 'completed' | 'no_answer' | 'failed';
  callLogStatus: 'CONNECTED' | 'NO_ANSWER' | 'FAILED';
  connected: boolean;
} {
  const s = String(status || '').toLowerCase();
  if (s === 'connected') return { leadStatus: 'completed', callLogStatus: 'CONNECTED', connected: true };
  if (s === 'no_answer' || s === 'busy') return { leadStatus: 'no_answer', callLogStatus: 'NO_ANSWER', connected: false };
  return { leadStatus: 'failed', callLogStatus: 'FAILED', connected: false };
}

/** Read the three correlation ids out of whichever metadata slot this shape uses. */
export function correlationFromWebhook(payload: SarvamWebhookPayload): {
  leadId: string | null;
  userId: string | null;
  campaignId: string | null;
} {
  // Outbound echoes our config under `webhook_config.metadata`; inbound puts it at the top level.
  const meta = (readMetadata(payload) || {}) as Record<string, any>;
  const pick = (key: string): string | null => {
    const v = meta?.[key];
    return v == null || v === '' ? null : String(v);
  };

  return {
    leadId: pick('lead_id'),
    // A deployment we created carries 	enant_id; a call we placed carries user_id. Both mean
    // "which account this call belongs to", so either is accepted here rather than only one.
    userId: pick('user_id') || pick('tenant_id'),
    campaignId: pick('campaign_id'),
  };
}

function readMetadata(payload: SarvamWebhookPayload): Record<string, unknown> | null {
  const attempt = payload as SarvamAttemptWebhook;
  const inbound = payload as SarvamInboundWebhook;
  const fromConfig = attempt?.webhook_config?.metadata;
  if (fromConfig && typeof fromConfig === 'object') return fromConfig as Record<string, unknown>;
  if (inbound?.metadata && typeof inbound.metadata === 'object') return inbound.metadata;
  return null;
}

/** Outbound shapes carry `attempt_id`; inbound shapes carry only `interaction_id`. */
export function isInboundPayload(payload: SarvamWebhookPayload): boolean {
  const attemptId = (payload as SarvamAttemptWebhook)?.attempt_id;
  return !attemptId;
}

function transcriptOf(payload: SarvamWebhookPayload): Array<{ role: string; text: string }> {
  const rows = Array.isArray(payload?.interaction_transcript) ? payload.interaction_transcript : [];
  return rows
    .map((turn: any) => ({
      role: String(turn?.role || '').toLowerCase() === 'user' ? 'user' : 'agent',
      // Inbound turns carry both `en_text` and `indic_text`; prefer the English rendering so the CRM
      // shows one consistent column regardless of the language the call happened in.
      text: String(turn?.en_text ?? turn?.text ?? turn?.indic_text ?? '').trim(),
    }))
    .filter((turn: { text: string }) => turn.text);
}

/**
 * One shape for everything downstream, whatever Sarvam sends.
 *
 * Both documented payloads are handled: the outbound attempt (with `status`) and the inbound
 * interaction (with no status at all). An inbound call that reached the deployment connected — the
 * only way to arrive here is that the phone was answered — so its status is derived, never assumed
 * to be a failure.
 */
export function normaliseWebhook(payload: SarvamWebhookPayload): SarvamCallOutcome {
  const inbound = isInboundPayload(payload);
  const attempt = payload as SarvamAttemptWebhook;
  const inboundPayload = payload as SarvamInboundWebhook;
  const { leadId, userId, campaignId } = correlationFromWebhook(payload);

  const rawDuration = inbound ? inboundPayload?.duration : attempt?.duration;
  const duration = rawDuration == null ? null : Number(rawDuration);
  const durationSeconds = Number.isFinite(duration as number) ? (duration as number) : null;

  const status = inbound
    ? durationSeconds && durationSeconds > 0
      ? 'connected'
      : 'no_answer'
    : attempt?.status;

  const mapped = mapAttemptStatus(String(status || ''));
  const variables =
    (attempt?.final_agent_variables && typeof attempt.final_agent_variables === 'object'
      ? attempt.final_agent_variables
      : inboundPayload?.final_agent_variables && typeof inboundPayload.final_agent_variables === 'object'
        ? inboundPayload.final_agent_variables
        : inboundPayload?.output_agent_variables && typeof inboundPayload.output_agent_variables === 'object'
          ? inboundPayload.output_agent_variables
          : {}) as Record<string, unknown>;

  const interactionId = inbound ? inboundPayload?.interaction_id : attempt?.interaction_id;

  return {
    // Inbound has no attempt id; the interaction id is the only identifier it has, and using it
    // keeps `leads.voice_call_id` populated for both shapes.
    attemptId: String((inbound ? inboundPayload?.interaction_id : attempt?.attempt_id) || '').trim(),
    interactionId: interactionId ? String(interactionId) : null,
    status: String(status || 'failed'),
    connected: mapped.connected,
    direction: inbound ? 'inbound' : 'outbound',
    durationSeconds,
    failureReason: inbound ? null : attempt?.failure_reason ? String(attempt.failure_reason) : null,
    agentPhoneNumber: inbound
      ? inboundPayload?.agent_phone_number
        ? String(inboundPayload.agent_phone_number)
        : null
      : attempt?.channel_info?.agent_phone_number
        ? String(attempt.channel_info.agent_phone_number)
        : null,
    userPhoneNumber: inboundPayload?.user_phone_number ? String(inboundPayload.user_phone_number) : null,
    startedAtIso: inboundPayload?.start_datetime ? String(inboundPayload.start_datetime) : null,
    finalVariables: variables,
    transcript: transcriptOf(payload),
    leadId,
    userId,
    campaignId,
  };
}

/**
 * A one-line summary for `leads.voice_call_summary` and the CRM's call note.
 *
 * Written from what actually came back — the disposition the agent captured plus its own summary if
 * it set one, and the failure reason when it failed. It never invents an outcome.
 */
export function summariseOutcome(outcome: SarvamCallOutcome): string {
  if (!outcome.connected) {
    const why = outcome.failureReason || String(outcome.status || 'not connected').replace(/_/g, ' ');
    return `Call not connected (${why}).`;
  }
  const vars = outcome.finalVariables || {};
  const interesting = ['disposition', 'call_outcome', 'outcome', 'interest_level', 'next_step', 'summary', 'notes'];
  const parts: string[] = [];
  for (const key of interesting) {
    const value = (vars as Record<string, unknown>)[key];
    if (value == null) continue;
    const text = String(value).trim();
    if (text) parts.push(text);
  }
  if (parts.length) return parts.join(' — ').slice(0, 600);
  const seconds = outcome.durationSeconds ? Math.round(outcome.durationSeconds) : null;
  return seconds ? `Call connected, ${seconds}s.` : 'Call connected.';
}
