/**
 * Keeping `call_logs` and `leads` in agreement about a recording.
 *
 * WHAT WAS BROKEN
 * Two callbacks wrote to two different tables and neither knew about the other:
 *
 *   - the Vobiz status callback archived the audio and set `leads.voice_recording_url`
 *     (Procolor: 14 leads have a recording, some from today) but NEVER created a `call_logs` row;
 *   - the generic status callback inserted `call_logs` with
 *     `recording_url: formData.get('RecordingUrl')`, which is absent at that moment, so it stored null.
 *
 * The result is exactly what the owner reports: the call-history list is empty, so there is nothing
 * to play, even though the audio is sitting in storage. Procolor has 1,531 leads, 14 recordings, and
 * ZERO `call_logs` rows pointing at any of them.
 *
 * WHAT THIS DOES
 * One function that makes the two agree: find the call log for this call, attach the recording to
 * it, and create the row if the carrier callback never made one.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export interface AttachRecordingInput {
  leadId: string;
  userId: string;
  /** What goes in the column: an R2 key, or a legacy storage path. Never a pre-signed URL. */
  recording: string;
  phoneNumber?: string | null;
  /** When the call started, so a created row sorts correctly. */
  startedAtIso?: string | null;
  durationSeconds?: number | null;
  summary?: string | null;
  callType?: string | null;
}

export interface AttachRecordingResult {
  /** How the row was reconciled. */
  action: 'updated' | 'inserted' | 'skipped';
  callLogId?: string;
  reason?: string;
}

/** Two calls within this window are treated as the same call. */
export const SAME_CALL_WINDOW_MS = 10 * 60 * 1000;

/**
 * Attach a recording to the call log for a call, creating the row when it is missing.
 *
 * Deliberately forgiving: every branch either reconciles or reports, and none throws — a failed
 * bookkeeping step must never lose a recording that is already safely archived.
 */
export async function attachRecordingToCallLog(
  admin: SupabaseClient,
  input: AttachRecordingInput,
): Promise<AttachRecordingResult> {
  const recording = String(input.recording || '').trim();
  if (!recording) return { action: 'skipped', reason: 'no recording to attach' };
  if (!input.leadId || !input.userId) return { action: 'skipped', reason: 'no lead or user' };

  const startedAt = input.startedAtIso ? new Date(input.startedAtIso) : new Date();
  const windowStart = new Date(startedAt.getTime() - SAME_CALL_WINDOW_MS).toISOString();
  const windowEnd = new Date(startedAt.getTime() + SAME_CALL_WINDOW_MS).toISOString();

  // 1. the obvious row: same lead, same call window
  let existing: { id: string; recording_url?: string | null } | null = null;
  try {
    const { data } = await admin
      .from('call_logs')
      .select('id, recording_url, started_at')
      .eq('lead_id', input.leadId)
      .gte('started_at', windowStart)
      .lte('started_at', windowEnd)
      .order('started_at', { ascending: false })
      .limit(1);
    existing = (data?.[0] as any) ?? null;
  } catch (err) {
    return { action: 'skipped', reason: `could not read call_logs: ${(err as Error)?.message}` };
  }

  if (existing?.id) {
    try {
      const { error } = await admin
        .from('call_logs')
        .update({ recording_url: recording })
        .eq('id', existing.id);
      if (error) return { action: 'skipped', callLogId: existing.id, reason: error.message };
      return { action: 'updated', callLogId: existing.id };
    } catch (err) {
      return { action: 'skipped', callLogId: existing.id, reason: (err as Error)?.message };
    }
  }

  // 2. no row at all: the carrier callback never wrote one, which is why the history is empty
  try {
    const { data, error } = await admin
      .from('call_logs')
      .insert({
        user_id: input.userId,
        lead_id: input.leadId,
        phone_number: input.phoneNumber ?? null,
        call_type: input.callType || 'AI_OUTGOING',
        duration: Math.max(0, Math.round(Number(input.durationSeconds) || 0)),
        status: 'CONNECTED',
        recording_url: recording,
        notes: input.summary ? `AI Voice Call: ${String(input.summary).slice(0, 300)}` : 'AI Voice Call completed',
        started_at: startedAt.toISOString(),
      })
      .select('id')
      .maybeSingle();
    if (error) return { action: 'skipped', reason: error.message };
    return { action: 'inserted', callLogId: (data as any)?.id };
  } catch (err) {
    return { action: 'skipped', reason: (err as Error)?.message };
  }
}

/**
 * True when a stored recording value will 403/400 in a browser as-is.
 *
 * A `/object/public/` path into a PRIVATE bucket is the value this bug left behind: it looks public,
 * it is not, and every one of Procolor's 14 saved recordings is exactly this. The read path must
 * resolve it through `playableRecordingUrl` instead of handing it to a player.
 */
export function needsSignedResolution(stored?: string | null): boolean {
  const v = String(stored || '').trim();
  if (!v) return false;
  if (!/^https?:\/\//i.test(v)) return true; // a bare R2 key
  return /\/storage\/v1\/object\/public\//i.test(v) && /supabase\.co/i.test(v);
}

/** The carrier's verdict on a call, in the three values `call_logs.status` actually holds. */
export type CallOutcome = 'CONNECTED' | 'NOT_CONNECTED' | 'MISSED';

/**
 * Map a Vobiz `CallStatus` (or our own `voice_call_status`) onto `call_logs.status`.
 *
 * The three values are not invented: they are the only ones in the table (CONNECTED 724,
 * NOT_CONNECTED 265, MISSED 11), and `app/api/crm/call-logs/route.ts` upper-cases and defaults to
 * CONNECTED, so a fourth value would quietly render as connected.
 */
export function outcomeFromCarrierStatus(status: string): CallOutcome {
  const s = String(status || '').toLowerCase().trim();
  if (['completed', 'answer', 'answered', 'in-progress', 'connected', 'hangup', 'stopped'].includes(s)) return 'CONNECTED';
  if (['busy', 'no-answer', 'no_answer', 'timeout', 'rejected'].includes(s)) return 'NOT_CONNECTED';
  if (['failed', 'cancel', 'cancelled', 'canceled'].includes(s)) return 'NOT_CONNECTED';
  return 'NOT_CONNECTED';
}

export interface LogCallOutcomeInput {
  leadId: string;
  userId: string;
  /** The carrier's status string, or our own. */
  status: string;
  phoneNumber?: string | null;
  durationSeconds?: number | null;
  startedAtIso?: string | null;
  callType?: string | null;
  summary?: string | null;
  /**
   * The carrier's call id, when we have it. Recorded in `notes` because `call_logs` has no column for
   * it and the recording sweep needs to find these rows again after the callback has given up.
   */
  callUuid?: string | null;
}

/**
 * A CALL THAT HAPPENED MUST APPEAR IN THE CALL HISTORY, RECORDING OR NO RECORDING.
 *
 * THE BUG THIS FIXES — and it is the one that made the product look dead
 * ---------------------------------------------------------------------
 * In `app/api/voice/vobiz/status-callback/route.ts` the call_logs write lived INSIDE `if
 * (recordingUrl)`. Every consequence follows from that one nesting:
 *
 *   - Blue Square's calls were answered, billed (1.6-3.05 credits each, in the runtime log) and
 *     retried on schedule — and left ZERO `call_logs` rows. The newest row for that account is
 *     27 Oct, which is why the owner's agent reported "a dial has not happened; call_logs = 0" and
 *     why the handoff says calling has been dead for 34 days. It had not been dead. It was
 *     INVISIBLE. Measured on 30 Nov: 178 call_logs rows for ten tenants, 0 for Blue Square, while
 *     its leads were being dialled every five minutes and one connected for 8 seconds.
 *   - It is not only Blue Square. A no-answer, a busy line, a rejected call and a call shorter than
 *     the carrier takes to publish audio all produce no recording, so none of them can ever appear
 *     in the history. Most calls are exactly those. The history was a list of the calls that got
 *     through, shown to owners as a complete record.
 *   - And Blue Square's recording fetch fails outright (see `fetchVobizCallRecording`), so even its
 *     CONNECTED calls were dropped.
 *
 * A recording is an optional ATTACHMENT to a call. The call itself is the row.
 */
export async function logCallOutcome(
  admin: SupabaseClient,
  input: LogCallOutcomeInput,
): Promise<AttachRecordingResult> {
  if (!input.leadId || !input.userId) return { action: 'skipped', reason: 'no lead or user' };

  const startedAt = input.startedAtIso ? new Date(input.startedAtIso) : new Date();
  const windowStart = new Date(startedAt.getTime() - SAME_CALL_WINDOW_MS).toISOString();
  const windowEnd = new Date(startedAt.getTime() + SAME_CALL_WINDOW_MS).toISOString();

  // Same-call detection, same window as the recording path, so a callback that arrives twice (Vobiz
  // sends several: '', 'recording', 'completed') cannot multiply the history.
  let existing: { id: string } | null = null;
  try {
    const { data } = await admin
      .from('call_logs')
      .select('id')
      .eq('lead_id', input.leadId)
      .gte('started_at', windowStart)
      .lte('started_at', windowEnd)
      .order('started_at', { ascending: false })
      .limit(1);
    existing = (data?.[0] as any) ?? null;
  } catch (err) {
    return { action: 'skipped', reason: `could not read call_logs: ${(err as Error)?.message}` };
  }

  const outcome = outcomeFromCarrierStatus(input.status);
  const duration = Math.max(0, Math.round(Number(input.durationSeconds) || 0));

  if (existing?.id) {
    try {
      const { error } = await admin
        .from('call_logs')
        .update({ status: outcome, duration })
        .eq('id', existing.id);
      if (error) return { action: 'skipped', callLogId: existing.id, reason: error.message };
      return { action: 'updated', callLogId: existing.id };
    } catch (err) {
      return { action: 'skipped', callLogId: existing.id, reason: (err as Error)?.message };
    }
  }

  const notes = [
    input.summary ? `AI Voice Call: ${String(input.summary).slice(0, 240)}` : null,
    input.callUuid ? `carrier call ${input.callUuid}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  try {
    const { data, error } = await admin
      .from('call_logs')
      .insert({
        user_id: input.userId,
        lead_id: input.leadId,
        phone_number: input.phoneNumber ?? null,
        call_type: input.callType || 'AI_OUTGOING',
        duration,
        status: outcome,
        recording_url: null,
        notes: notes || 'AI Voice Call',
        started_at: startedAt.toISOString(),
      })
      .select('id')
      .maybeSingle();
    if (error) return { action: 'skipped', reason: error.message };
    return { action: 'inserted', callLogId: (data as any)?.id };
  } catch (err) {
    return { action: 'skipped', reason: (err as Error)?.message };
  }
}
