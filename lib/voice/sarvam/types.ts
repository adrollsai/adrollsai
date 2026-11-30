/**
 * Sarvam Voice Agents (Samvaad) — shared types.
 *
 * The product has two voice engines behind one switch:
 *
 *   - `gemini_live` — the existing pipeline: our carrier (Vobiz/Bluesquare/Twilio) dials, our
 *     Cloud Run bridge holds a Gemini Live audio session, and the agent's words are Gemini's.
 *   - `sarvam`      — Sarvam runs the whole call: their telephony connection dials, their
 *     ASR + LLM + TTS hold the conversation, and they hand us the outcome on a webhook.
 *
 * Nothing in the rest of the app should need to know which of the two ran; both produce the same
 * `TriggerOutboundResult` and write the same lead/call_logs columns. That is the whole point of
 * this module.
 */

/** Which engine answers the phone for an account. Stored per account in `business_info.voice_engine`. */
export type VoiceEngine = 'gemini_live' | 'sarvam';

export const VOICE_ENGINE_DEFAULT: VoiceEngine = 'gemini_live';

/** Languages the Sarvam agent can start a call in. Their enum, not ours. */
export const SARVAM_LANGUAGES = [
  'Hindi',
  'English',
  'Bengali',
  'Gujarati',
  'Kannada',
  'Malayalam',
  'Tamil',
  'Telugu',
  'Punjabi',
  'Sanskrit',
  'Odia',
  'Marathi',
  'Assamese',
] as const;

export type SarvamLanguage = (typeof SARVAM_LANGUAGES)[number];

/**
 * Everything needed to place a call through Sarvam.
 *
 * `appId`/`appVersion` identify the agent they run for us; `connectionId`/`agentNumber` identify
 * the telephony line it dials from. All six come from the Sarvam workspace, never invented here.
 */
export interface SarvamConfig {
  apiKey: string;
  orgId: string;
  workspaceId: string;
  appId: string;
  appVersion: number;
  connectionId: string;
  agentNumber: string;
  language: SarvamLanguage;
  webhookSecret: string | null;
  /**
   * A stored webhook config (`webhook_id`) is preferred over an inline `url`, because a stored
   * config is the only way Sarvam SIGNS a delivery: `Sarvam-Signature` = HMAC-SHA256 over
   * `"<timestamp>.<raw body>"`. With an inline URL every delivery is unsigned, and the server is
   * taking it on trust — which is exactly the kind of thing that is fine in a demo and wrong in
   * production.
   */
  webhookId: string | null;
  /** Returned once, when the webhook config is created. Never by list/get/update. */
  webhookSigningSecret: string | null;
}

/** Where each field came from — surfaced in the admin panel so a misconfiguration is obvious. */
export type SarvamConfigSource = 'account' | 'platform' | 'env';

export interface SarvamConfigResolution {
  /** The resolved config. Fields may be empty strings when nothing supplied them. */
  config: SarvamConfig;
  /** Field name → where its value came from. */
  sources: Record<string, SarvamConfigSource>;
  /** The required fields that are still empty. Empty array means ready to dial. */
  missing: string[];
  /** True when `missing` is empty. */
  ok: boolean;
}

/** Human labels for the missing-field list, so the panel can say what to fix. */
export const SARVAM_FIELD_LABELS: Record<string, string> = {
  apiKey: 'API key',
  orgId: 'Organisation ID',
  workspaceId: 'Workspace ID',
  appId: 'Agent ID',
  appVersion: 'Agent version',
  connectionId: 'Telephony connection ID',
  agentNumber: 'Agent phone number',
};

/**
 * A webhook target. Sarvam accepts EXACTLY ONE of `url` and `webhook_id` — a stored config
 * (`webhook_id`) is preferred because only that makes the delivery HMAC-signed.
 */
export type SarvamWebhookRef =
  | { url: string; metadata?: Record<string, unknown> | null }
  | { webhook_id: string; metadata?: Record<string, unknown> | null };
/**
 * A finished OUTBOUND attempt, as Sarvam posts it to the webhook we set on an instant call.
 * `attempt_id` and `status` are the two fields that identify this shape.
 */
export interface SarvamAttemptWebhook {
  attempt_id: string;
  status: 'connected' | 'no_answer' | 'busy' | 'failed' | (string & {});
  channel_info?: {
    channel_type?: string;
    channel_provider?: string;
    agent_phone_number?: string;
  } | null;
  app_id?: string;
  app_version?: number;
  duration?: number | null;
  interaction_id?: string | null;
  failure_reason?: string | null;
  final_agent_variables?: Record<string, unknown> | null;
  webhook_config?: { url?: string; metadata?: Record<string, unknown> | null } | null;
  interaction_transcript?: Array<{ role?: string; en_text?: string; indent_text?: string; text?: string; indic_text?: string }> | null;
}

/**
 * A finished INBOUND call, as Sarvam posts it to a deployment's webhook.
 *
 * A DIFFERENT SHAPE, and it matters: there is no `attempt_id` and no `status` here — a call that
 * reached an inbound deployment by definition connected, and the identifier is `interaction_id`.
 * Metadata sits at the top level rather than inside `webhook_config`. Treating this as outbound
 * silently rejects every inbound call, which is exactly the bug this type exists to prevent.
 */
export interface SarvamInboundWebhook {
  interaction_id: string;
  deployment_id?: string;
  app_id?: string;
  app_version?: number;
  user_phone_number?: string;
  agent_phone_number?: string;
  duration?: number | null;
  start_datetime?: string | null;
  end_datetime?: string | null;
  final_agent_variables?: Record<string, unknown> | null;
  output_agent_variables?: Record<string, unknown> | null;
  interaction_transcript?: Array<{ role?: string; en_text?: string; indic_text?: string; text?: string }> | null;
  /** Custom metadata from the webhook configuration, at the top level for inbound. */
  metadata?: Record<string, unknown> | null;
}

/** Either webhook shape. */
export type SarvamWebhookPayload = SarvamAttemptWebhook | SarvamInboundWebhook;

/** Normalised webhook, which is what the rest of the app consumes. */
export interface SarvamCallOutcome {
  /** Outbound: the attempt id. Inbound: the interaction id, because there is no attempt. */
  attemptId: string;
  interactionId: string | null;
  status: SarvamAttemptWebhook['status'];
  connected: boolean;
  direction: 'outbound' | 'inbound';
  durationSeconds: number | null;
  failureReason: string | null;
  agentPhoneNumber: string | null;
  /** The other party's number, when Sarvam states it explicitly (inbound only). */
  userPhoneNumber: string | null;
  /** When the call started, ISO. Used so the call_logs row sorts to the real time. */
  startedAtIso: string | null;
  finalVariables: Record<string, unknown>;
  transcript: Array<{ role: string; text: string }>;
  leadId: string | null;
  userId: string | null;
  campaignId: string | null;
}

/** Result contract shared with the Vobiz/Twilio path — `callSid` carries the Sarvam attempt id. */
export interface TriggerOutboundResult {
  success: boolean;
  error?: string;
  callSid?: string;
  scheduled?: boolean;
  scheduledTime?: Date;
}

/** A number that exists in the Sarvam workspace and is routed to an agent. */
export interface SarvamNumberView {
  number: string;
  connectionId: string;
  deploymentId: string | null;
  deploymentName: string | null;
  status: string | null;
  direction: string | null;
  allottedTo: string | null;
}
