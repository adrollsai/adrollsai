/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * The Sarvam dial path.
 *
 * This is the sibling of `triggerVobizOutboundCall` in `utils/vobiz-helper.ts`, and it deliberately
 * has the same shape, the same lead-side effects and the same return contract — so
 * `triggerOutboundCall` can choose between them without any caller noticing which ran.
 *
 * What is different, and why:
 *
 *   - There is no answer URL, no pipeline choice, no bridge warmup and no caller-ID pool. Sarvam
 *     owns the media path end to end, so the only decisions left are which agent and which line.
 *   - The call is asynchronous: the POST returns an `attempt_id` immediately and the conversation
 *     happens afterwards. The outcome arrives on `/api/voice/sarvam/webhook`.
 *   - Because of that, `leads.voice_call_id` gets the attempt id now (so a stuck `calling` row can be
 *     traced to a Sarvam attempt) and is not treated as the finished call.
 */

import { resolveAppUrl } from '@/utils/app-url';
import { outboundRecipient } from '@/lib/automation/test-mode';
import { createInstantOutbound, SarvamApiError } from './client';
import { loadSarvamConfig, normaliseLanguage, readBusinessInfo, resolveVoiceEngine, sarvamWebhookUrl } from './config';
import { decideStartingLanguage } from './languages';
import { buildInstantOutboundBody, readCustomFields, toE164 } from './payload';
import type { TriggerOutboundResult } from './types';

export interface SarvamCallParams {
  leadId: string;
  profileId: string;
  campaignId?: string | null;
  /** What this call is for, in the owner's words — passed to the agent as a variable. */
  objective?: string | null;
  /** Overrides the agent's opening line for this call only. */
  greeting?: string | null;
  language?: string | null;
  extraVariables?: Record<string, unknown>;
  /** Skips the "voice engine is sarvam" check — used by the admin test call. */
  force?: boolean;
  /**
   * Dial the number exactly as given, ignoring `OUTBOUND_TEST_MODE`.
   *
   * This exists for ONE caller: the demo page, where a human types a prospect's number and presses
   * call. That is a dialer, not automated outreach — the same distinction the existing Vobiz demo
   * path makes by dialling `toPhone` directly. Anything automated (the queue, campaigns, the agent's
   * calling tools) must NOT pass this, or a test run could ring real customers.
   */
  allowAnyRecipient?: boolean;
}

function log(message: string, extra?: Record<string, unknown>) {
  if (extra) console.log(`[SARVAM] ${message}`, extra);
  else console.log(`[SARVAM] ${message}`);
}

function warn(message: string, extra?: Record<string, unknown>) {
  if (extra) console.warn(`[SARVAM] ${message}`, extra);
  else console.warn(`[SARVAM] ${message}`);
}

/**
 * Place one Sarvam call for one lead.
 *
 * Every exit path leaves the lead row in a state the UI can explain: `calling` with an attempt id,
 * or `failed` with the reason attached. It never leaves a lead silently un-dialled.
 */
export async function triggerSarvamOutboundCall(
  supabaseAdmin: any,
  params: SarvamCallParams,
): Promise<TriggerOutboundResult> {
  const { leadId, profileId, campaignId } = params;

  try {
    const { data: lead, error: leadErr } = await supabaseAdmin
      .from('leads')
      .select('id, user_id, name, phone, custom_fields, pipeline_stage, source')
      .eq('id', leadId)
      .maybeSingle();

    if (leadErr || !lead) {
      return { success: false, error: 'Lead not found.' };
    }
    if (!lead.phone) {
      return { success: false, error: 'Lead has no phone number.' };
    }

    const effectiveProfileId = lead.user_id || profileId;
    const { data: profile, error: profErr } = await supabaseAdmin
      .from('profiles')
      .select('id, email, business_name, industry, full_name, contact_number, mission_statement, custom_domain, whitelabel_domain, business_info, voice_name')
      .eq('id', effectiveProfileId)
      .maybeSingle();

    if (profErr || !profile) {
      return { success: false, error: 'Failed to fetch the account voice configuration.' };
    }

    const businessInfo = readBusinessInfo(profile.business_info);

    // The engine check lives here as well as at the dispatcher: a campaign started before the switch
    // flipped must not quietly keep dialling through the new engine.
    if (!params.force && resolveVoiceEngine({ businessInfo }) !== 'sarvam') {
      return { success: false, error: 'This account is not switched to the Sarvam voice engine.' };
    }

    const resolution = await loadSarvamConfig(supabaseAdmin, { accountBusinessInfo: businessInfo });
    if (!resolution.ok) {
      return {
        success: false,
        error: `Sarvam is not fully configured — missing ${resolution.missing.join(', ')}.`,
      };
    }

    // A campaign row carries the script/greeting the owner wrote; take it from there when present.
    let campaignName: string | null = null;
    if (campaignId) {
      try {
        const { data: campaign } = await supabaseAdmin
          .from('voice_campaigns')
          .select('id, name, custom_prompt, audience_filter')
          .eq('id', campaignId)
          .maybeSingle();
        campaignName = campaign?.name ?? null;
        const filter = campaign?.audience_filter;
        const filterObj = typeof filter === 'string' ? safeJson(filter) : filter || {};
        if (!params.greeting && typeof filterObj?.greeting === 'string') params.greeting = filterObj.greeting;
        if (!params.language && typeof filterObj?.language === 'string') params.language = filterObj.language;
        if (!params.objective && typeof campaign?.custom_prompt === 'string' && campaign.custom_prompt.trim()) {
          params.objective = campaign.custom_prompt.trim().slice(0, 400);
        }
      } catch {
        /* a missing campaign must not stop the call */
      }
    }

    /**
     * THE STARTING LANGUAGE DECIDES THE VOICE (see lib/voice/sarvam/languages.ts).
     *
     * Sarvam picks the speaker from the starting language and keeps it for the whole call, so this
     * one choice is what a Punjabi-speaking lead experiences. Precedence: an explicit per-call pin,
     * then what the lead's own record says, then the scenario's language, then the account default.
     */
    const leadFields = readCustomFields(lead.custom_fields);
    const scenarioLanguage = (() => {
      try {
        // The same scenario map the Gemini path uses, so both engines start in the same language.
        const raw = businessInfo?.voice_scenarios;
        const map = typeof raw === 'object' && raw ? (raw as Record<string, any>) : {};
        const anyLanguage = Object.values(map)
          .map((entry: any) => (entry && typeof entry === 'object' ? entry.language : null))
          .find((value: unknown) => typeof value === 'string' && value.trim());
        return typeof anyLanguage === 'string' ? anyLanguage : null;
      } catch {
        return null;
      }
    })();

    const languageDecision = decideStartingLanguage({
      pinned: params.language,
      leadPreference: firstString(leadFields.preferred_language, leadFields.language, leadFields.customer_language),
      scenarioLanguage,
      accountDefault: businessInfo?.default_calling_language,
      normalise: normaliseLanguage,
    });

    if (languageDecision.warning) {
      warn('language/voice mismatch — call will still be placed', {
        leadId: lead.id,
        startingLanguage: languageDecision.startingLanguage,
        source: languageDecision.source,
        warning: languageDecision.warning,
      });
    } else {
      log('starting language', {
        leadId: lead.id,
        startingLanguage: languageDecision.startingLanguage,
        source: languageDecision.source,
        voice: 'documented native voice',
      });
    }

    /**
     * THE OUTBOUND GUARD, applied like every other channel.
     *
     * `lib/automation/test-mode.ts` is the repo's single choke point: while OUTBOUND_TEST_MODE is on,
     * every recipient is swapped for OUTBOUND_TEST_NUMBER so a test can never ring a customer. This
     * path read `lead.phone` directly, which made Sarvam the one channel that could dial a real
     * person during testing — exactly the failure that rule exists to prevent.
     */
    // A human-typed demo dial bypasses the test-mode swap; everything else goes through it.
    const guardedPhone = params.allowAnyRecipient ? lead.phone : outboundRecipient(lead.phone);
    if (!guardedPhone) {
      return {
        success: false,
        error: 'Outbound test mode is on but OUTBOUND_TEST_NUMBER is not set — refusing to dial.',
      };
    }
    const dialTo = toE164(guardedPhone);
    if (dialTo !== toE164(lead.phone)) {
      warn('OUTBOUND TEST MODE — recipient swapped', { leadPhone: lead.phone, dialled: dialTo });
    }

    const body = buildInstantOutboundBody({
      config: resolution.config,
      language: languageDecision.startingLanguage,
      lead: { ...lead, phone: dialTo },
      profile: {
        ...profile,
        business_info: profile.business_info,
      },
      businessInfo: { ...businessInfo, business_name: businessInfo.business_name || profile.business_name },
      campaignName,
      campaignId: campaignId || null,
      userId: effectiveProfileId,
      objective: params.objective,
      greeting: params.greeting,
      extraVariables: params.extraVariables,
      webhookUrl: sarvamWebhookUrl(resolveAppUrl(), { secret: resolution.config.webhookSecret }),
    });

    // Mark the lead as dialling BEFORE the request, so a crash mid-flight is visible as a stuck
    // `calling` row rather than a lead that looks untouched.
    // TEXT column holding JSON: parse it, or every dial wipes the lead's existing bookkeeping.
    const existingFields = readCustomFields(lead.custom_fields);
    await supabaseAdmin
      .from('leads')
      .update({
        voice_call_status: 'calling',
        voice_call_summary: null,
        voice_call_transcript: null,
        voice_recording_url: null,
        last_call_at: new Date().toISOString(),
        last_call_status: 'calling',
        custom_fields: { ...existingFields, voice_engine: 'sarvam' },
      })
      .eq('id', lead.id);

    log('placing call', {

      leadId: lead.id,
      to: dialTo,
      from: toE164(resolution.config.agentNumber),
      app: `${resolution.config.appId}@v${resolution.config.appVersion}`,
      language: languageDecision.startingLanguage,
      languageSource: languageDecision.source,
    });

    let attempt: { attempt_id: string };
    try {
      attempt = await createInstantOutbound(resolution.config, body);
    } catch (err: any) {
      const message =
        err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'Sarvam call failed';
      warn('call rejected', { leadId: lead.id, message });
      await supabaseAdmin
        .from('leads')
        .update({ voice_call_status: 'failed', last_call_status: 'failed' })
        .eq('id', lead.id);
      await history(supabaseAdmin, lead.id, `🎙️ Sarvam call could not be placed: ${message}`.slice(0, 900));
      return { success: false, error: message };
    }

    await supabaseAdmin
      .from('leads')
      .update({
        voice_call_id: attempt.attempt_id,
        custom_fields: { ...existingFields, voice_engine: 'sarvam', sarvam_attempt_id: attempt.attempt_id },
      })
      .eq('id', lead.id);

    await history(
      supabaseAdmin,
      lead.id,
      `🎙️ AI call placed via Sarvam (attempt ${attempt.attempt_id}) from ${toE164(resolution.config.agentNumber)}.`,
    );

    log('call placed', { leadId: lead.id, attemptId: attempt.attempt_id });
    return { success: true, callSid: attempt.attempt_id };
  } catch (err: any) {
    console.error('[SARVAM] Error initiating call:', err);
    return { success: false, error: err?.message || 'Internal error' };
  }
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    const text = String(value ?? '').trim();
    if (text) return text;
  }
  return null;
}

function safeJson(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function history(supabaseAdmin: any, leadId: string, description: string) {
  try {
    await supabaseAdmin.from('lead_history').insert({ lead_id: leadId, action_type: 'REMARK', description });
  } catch {
    /* history is best-effort; never fail a call over it */
  }
}
