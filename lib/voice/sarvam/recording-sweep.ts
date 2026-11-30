/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Collecting Sarvam call recordings that were not ready when the webhook fired.
 *
 * MEASURED, NOT ASSUMED
 * ---------------------
 * Sarvam stitches the two sides of a call into one stereo WAV after the call ends. The webhook
 * arrives first: our first three attempts inside the handler (≈2 s, then 5 s, then 5 s) all returned
 * `404 No audio` — and the exact same files were served fine a few minutes later, 1.5 MB and 3.7 MB.
 *
 * So the recording was never missing. It was early. A single callback cannot wait long enough for a
 * stitch without risking Sarvam's delivery timeout, so the fix is a sweep: the existing
 * `/api/cron/recording-sweep` runs every 10 minutes and now has a Sarvam pass alongside the Vobiz
 * one.
 *
 * WHAT MAKES IT SAFE TO RUN FOREVER
 * ---------------------------------
 *   - only leads with NO recording are candidates, so a recovered call stops being one (idempotent);
 *   - the interaction id is stamped on the lead at webhook time, so no search or guessing is needed;
 *   - each attempt increments a counter and gives up after {@link MAX_SWEEPS}, so a call whose audio
 *     genuinely never appears does not get retried for a week;
 *   - per-run caps keep it inside the cron's maxDuration.
 *
 * The audio is archived to R2 like every other recording; the CRM plays it through the same
 * presigned path, so a Sarvam call is not a special case in the UI.
 */

import { storeRecording } from '@/lib/automation/recording-store';
import { attachRecordingToCallLog } from '@/lib/automation/call-log-sync';
import { getRecording, SarvamApiError } from './client';
import { loadSarvamConfig, readBusinessInfo } from './config';
import { readCustomFields } from './payload';

/** Attempts before we stop chasing one call. At every 10 minutes, this is a little over an hour. */
export const MAX_SWEEPS = 7;
/** Downloads per run — each is a fetch plus an upload, so this is the time budget. */
export const MAX_RECOVERIES_PER_RUN = 5;
/** Leads examined per run. */
export const MAX_CANDIDATES = 40;
/** Only calls this recent are worth chasing. */
export const WINDOW_DAYS = 7;

/** The tenant's own business_info, which may carry Sarvam overrides. */
async function ownerBusinessInfo(supabaseAdmin: any, userId: string | null | undefined): Promise<Record<string, any>> {
  if (!userId) return {};
  try {
    const { data } = await supabaseAdmin
      .from('profiles')
      .select('business_info')
      .eq('id', userId)
      .maybeSingle();
    return readBusinessInfo((data as any)?.business_info);
  } catch {
    return {};
  }
}

export interface SweepOutcome {
  leadId: string;
  outcome: 'recovered' | 'not-ready' | 'gave-up' | 'archive-failed' | 'error' | 'skipped';
  detail?: string;
  key?: string;
}

export interface SweepSummary {
  candidates: number;
  considered: number;
  recovered: number;
  results: SweepOutcome[];
  /** True when Sarvam is not configured at all, so the pass was a no-op. */
  notConfigured?: boolean;
  missing?: string[];
}

/**
 * One sweep pass. Never throws: a cron that 500s stops collecting recordings for every account.
 */
export async function sweepSarvamRecordings(supabaseAdmin: any): Promise<SweepSummary> {
  const results: SweepOutcome[] = [];

  const since = new Date(Date.now() - WINDOW_DAYS * 24 * 3600 * 1000).toISOString();

  // Candidates: a Sarvam call that connected, has no recording yet, and still carries its
  // interaction id. `custom_fields` is TEXT holding JSON, so this is a substring match.
  const { data: leadRows, error } = await supabaseAdmin
    .from('leads')
    .select('id, user_id, phone, voice_call_status, voice_recording_url, last_call_at, custom_fields')
    .eq('voice_call_status', 'completed')
    .is('voice_recording_url', null)
    .not('phone', 'is', null)
    .gte('last_call_at', since)
    .like('custom_fields', '%sarvam_interaction_id%')
    .order('last_call_at', { ascending: false })
    .limit(MAX_CANDIDATES);

  if (error) {
    console.error('[sarvam-recording-sweep] candidate query failed:', error.message);
    return { candidates: 0, considered: 0, recovered: 0, results: [{ leadId: '-', outcome: 'error', detail: error.message }] };
  }

  const leads = (leadRows ?? []) as any[];
  if (!leads.length) return { candidates: 0, considered: 0, recovered: 0, results };

  // Readiness is decided once, from the first candidate's account (account → platform → env). The
  // per-lead resolution happens inside the loop, because a tenant may point at its own agent/line.
  const firstOwner = await ownerBusinessInfo(supabaseAdmin, (leads[0] as any).user_id);
  const resolution = await loadSarvamConfig(supabaseAdmin, { accountBusinessInfo: firstOwner }).catch(() => null);
  if (!resolution || !resolution.ok) {
    return {
      candidates: leads.length,
      considered: 0,
      recovered: 0,
      results,
      notConfigured: true,
      missing: resolution?.missing ?? ['Sarvam configuration'],
    };
  }

  let recovered = 0;
  let considered = 0;

  for (const lead of leads) {
    if (recovered >= MAX_RECOVERIES_PER_RUN) break;

    const fields = readCustomFields(lead.custom_fields);
    const interactionId = String(fields.sarvam_interaction_id || '').trim();
    if (!interactionId) {
      results.push({ leadId: lead.id, outcome: 'skipped', detail: 'no interaction id' });
      continue;
    }

    const sweeps = Number(fields.sarvam_recording_sweeps || 0);
    if (sweeps >= MAX_SWEEPS) {
      results.push({ leadId: lead.id, outcome: 'gave-up', detail: `${sweeps} attempts` });
      continue;
    }

    considered += 1;

    try {
      // Resolved per lead: a tenant that overrides the agent or line has its own recordings.
      const perLead = await loadSarvamConfig(supabaseAdmin, {
        accountBusinessInfo: await ownerBusinessInfo(supabaseAdmin, lead.user_id),
      });
      const config = perLead.ok ? perLead.config : resolution.config;

      const audio = await getRecording(config, interactionId);
      if (!audio || audio.byteLength < 1024) {
        await bumpSweepCount(supabaseAdmin, lead.id, fields, sweeps);
        results.push({ leadId: lead.id, outcome: 'not-ready', detail: `empty (${audio?.byteLength ?? 0} bytes)` });
        continue;
      }

      const stored = await storeRecording({
        leadId: lead.id,
        filename: `sarvam_${interactionId.replace(/[^a-zA-Z0-9._-]/g, '_')}.wav`,
        body: new Uint8Array(audio),
        contentType: 'audio/wav',
      });
      if (!stored?.key) {
        await bumpSweepCount(supabaseAdmin, lead.id, fields, sweeps);
        results.push({ leadId: lead.id, outcome: 'archive-failed' });
        continue;
      }

      await supabaseAdmin.from('leads').update({ voice_recording_url: stored.key }).eq('id', lead.id);

      // Reconciles the existing call_logs row (the webhook created one) rather than adding a second.
      const callLog = await attachRecordingToCallLog(supabaseAdmin, {
        leadId: lead.id,
        userId: lead.user_id,
        recording: stored.key,
        phoneNumber: lead.phone,
        startedAtIso: lead.last_call_at,
        summary: null,
      });

      recovered += 1;
      results.push({ leadId: lead.id, outcome: 'recovered', key: stored.key, detail: callLog.action });
      console.log(
        `[sarvam-recording-sweep] recovered ${interactionId} -> lead ${lead.id} (${stored.key}, call log ${callLog.action})`,
      );
    } catch (err: any) {
      const detail = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'unknown error';
      // 404 "No audio" is the normal not-ready answer, not a failure worth shouting about.
      const notReady = err instanceof SarvamApiError && err.status === 404;
      if (!notReady) console.warn(`[sarvam-recording-sweep] ${interactionId}: ${detail}`);
      await bumpSweepCount(supabaseAdmin, lead.id, fields, sweeps);
      results.push({ leadId: lead.id, outcome: notReady ? 'not-ready' : 'error', detail });
    }
  }

  return { candidates: leads.length, considered, recovered, results };
}

/**
 * Record one more failed attempt.
 *
 * Written through `readCustomFields` + a fresh object, because `custom_fields` is a TEXT column: a
 * blind `{...}` write would drop every key the call had already accumulated.
 */
async function bumpSweepCount(supabaseAdmin: any, leadId: string, fields: Record<string, any>, sweeps: number) {
  try {
    await supabaseAdmin
      .from('leads')
      .update({ custom_fields: { ...fields, sarvam_recording_sweeps: sweeps + 1 } })
      .eq('id', leadId);
  } catch (err: any) {
    console.warn('[sarvam-recording-sweep] could not record the attempt:', err?.message);
  }
}
