/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Pulling the recording and transcript of a finished Sarvam call.
 *
 * Sarvam keeps the audio behind their analytics service, keyed by the `interaction_id` the webhook
 * carried. We archive it to R2 for the same reason the carrier path does: a customer's call audio
 * belongs in our storage, on our retention rules, reachable by the player the CRM already has.
 *
 * Both helpers are forgiving by design. A missing recording must never lose the call record, and a
 * missing transcript must never lose the recording.
 */

import { storeRecording } from '@/lib/automation/recording-store';
import { getRecording, getTranscript, SarvamApiError } from './client';
import type { SarvamConfig } from './types';

export interface SarvamRecordingResult {
  /** Bare R2 key, or null when nothing could be archived. */
  key: string | null;
  /** Why it failed, when it did. */
  reason?: string;
}

/**
 * Download the call audio and archive it.
 *
 * Retries because a recording is not always ready the instant the webhook fires — the same reason
 * the Vobiz callback polls before giving up.
 */
export async function archiveSarvamRecording(
  config: SarvamConfig,
  interactionId: string,
  opts: { leadId?: string | null; attempts?: number } = {},
): Promise<SarvamRecordingResult> {
  const interaction = String(interactionId || '').trim();
  if (!interaction) return { key: null, reason: 'no interaction id' };

  const attempts = Math.max(1, opts.attempts ?? 3);
  let lastReason = '';

  for (let i = 0; i < attempts; i++) {
    try {
      const audio = await getRecording(config, interaction);
      if (!audio || audio.byteLength === 0) {
        lastReason = 'empty audio';
      } else {
        const safeId = interaction.replace(/[^a-zA-Z0-9._-]/g, '_');
        const stored = await storeRecording({
          leadId: opts.leadId || null,
          filename: `sarvam-${safeId}.wav`,
          body: new Uint8Array(audio),
          contentType: 'audio/wav',
        });
        if (stored?.key) return { key: stored.key };
        lastReason = 'could not archive the recording';
      }
    } catch (err: any) {
      lastReason = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'recording fetch failed';
    }
    // 2 s, then 5 s — enough for a just-ended call to be finalised upstream.
    if (i < attempts - 1) await new Promise((resolve) => setTimeout(resolve, i === 0 ? 2000 : 5000));
  }

  console.warn(`[SARVAM] recording unavailable for interaction ${interaction}: ${lastReason}`);
  return { key: null, reason: lastReason };
}

export interface SarvamTranscriptTurn {
  role: 'agent' | 'user';
  text: string;
}

/**
 * The transcript, in the `[{ role, message }]` shape `leads.voice_call_transcript` already stores for
 * the Gemini path — so the existing CRM transcript viewer renders a Sarvam call unchanged.
 */
export async function fetchSarvamTranscript(
  config: SarvamConfig,
  interactionId: string,
): Promise<Array<{ role: string; message: string }>> {
  const interaction = String(interactionId || '').trim();
  if (!interaction) return [];
  try {
    const data: any = await getTranscript(config, interaction);
    /**
     * The Analytics transcript returns `{ messages: [{ turn_id, role, content, language_name }] }` —
     * verified against a real call. `messages` was missing from the first version of this function,
     * so a call whose webhook carried no transcript would silently store none.
     *
     * This endpoint also gives the ORIGINAL language (`content` in Hindi/Punjabi), which the webhook
     * does not — it only sends the English rendering.
     */
    const turns = Array.isArray(data?.messages)
      ? data.messages
      : Array.isArray(data?.transcript)
        ? data.transcript
        : Array.isArray(data?.interaction_transcript)
          ? data.interaction_transcript
          : Array.isArray(data?.items)
            ? data.items
            : Array.isArray(data)
              ? data
              : [];
    return turns
      .map((turn: any) => {
        const rawRole = String(turn?.role || turn?.speaker || '').toLowerCase();
        // This endpoint says 'assistant' where the webhook says 'agent'.
        const role = rawRole === 'user' ? 'user' : 'agent';
        const message = String(
          turn?.text ?? turn?.en_text ?? turn?.message ?? turn?.content ?? turn?.transcript ?? '',
        ).trim();
        return { role, message };
      })
      .filter((turn: { message: string }) => turn.message);
  } catch (err: any) {
    const reason = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message;
    console.warn(`[SARVAM] transcript unavailable for interaction ${interaction}: ${reason}`);
    return [];
  }
}
