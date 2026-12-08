/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Where a finished Sarvam call comes back to.
 *
 * TWO PAYLOAD SHAPES ARRIVE HERE, and they are genuinely different:
 *
 *   outbound attempt  { attempt_id, status, channel_info, interaction_id, webhook_config.metadata }
 *   inbound call      { interaction_id, user_phone_number, agent_phone_number, duration, metadata }
 *
 * An inbound call has no `attempt_id` and no `status` — reaching the deployment *is* the connection.
 * A handler that only understands the outbound shape rejects every inbound call with "missing
 * attempt_id", so both are normalised first (`normaliseWebhook`) and everything downstream is
 * direction-agnostic.
 *
 * What it writes, for either direction:
 *
 *   leads                status, summary, transcript, recording, last_call_*
 *   call_logs            one row per call, with an accurate status
 *   lead_history         the human-readable CALL_JSON timeline entry
 *   credit_transactions  the call charge (connected and not-connected are priced differently)
 *
 * AUTHENTICATION. A delivery that references a stored webhook config is HMAC-signed; the signature
 * is verified against the raw bytes before anything is written. An inline-URL delivery is unsigned
 * by Sarvam's design, and falls back to a shared secret in the query string when one is configured.
 *
 * IDEMPOTENCE. The attempt/interaction id is stamped on the lead, and a repeat delivery
 * short-circuits before billing.
 */

import { NextResponse } from 'next/server';
import { serviceAdmin } from '@/utils/route-auth';
import {
  loadPlatformBusinessInfo,
  loadSarvamConfig,
  mergeSarvamConfig,
  readBusinessInfo,
  sarvamWebhookUrl,
} from '@/lib/voice/sarvam/config';
import {
  isInboundPayload,
  mapAttemptStatus,
  normaliseWebhook,
  readCustomFields,
  summariseOutcome,
} from '@/lib/voice/sarvam/payload';
import { archiveSarvamRecording, fetchSarvamTranscript } from '@/lib/voice/sarvam/analytics';
import { verifySarvamSignature } from '@/lib/voice/sarvam/signature';
import { attachRecordingToCallLog } from '@/lib/automation/call-log-sync';
import { callChargeCredits, failedCallHundredths } from '@/lib/automation/call-billing';
import { deductCredits } from '@/utils/credits';
import { dispatchNextCall } from '@/utils/voice-helper';
import { resolveAppUrl } from '@/utils/app-url';
import type { SarvamWebhookPayload } from '@/lib/voice/sarvam/types';

/** A plain 200 so Sarvam's delivery check (and a human with curl) sees the endpoint is alive. */
export async function GET() {
  return NextResponse.json({
    ok: true,
    endpoint: 'sarvam-call-webhook',
    url: sarvamWebhookUrl(resolveAppUrl()),
    accepts: ['instant outbound attempt payload', 'inbound deployment payload'],
    auth: 'HMAC via Sarvam-Signature when the call referenced a stored webhook config',
  });
}

/** Last 10 digits, so +91 98765 43210, 9876543210 and +919876543210 all match. */
function phoneKey(raw: string | null | undefined): string {
  const digits = String(raw || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

/**
 * A DOOR THAT OPENS ONCE — the receipt that stops a retried delivery being a second call.
 *
 * Sarvam retries callbacks. Measured on one account: the same attempt arrived three times,
 * about twelve seconds apart, and each delivery wrote a `call_logs` row AND a credit row —
 * 73 duplicate rows in 384 (19%), with 37.6% of billable call seconds phantom.
 *
 * The lead's `custom_fields.sarvam_webhook_attempt_id` stamp was supposed to prevent this,
 * but it is a read-then-write on a TEXT+JSON column: two deliveries both read the lead
 * before either had written the stamp, so both saw "not applied". A PRIMARY KEY cannot
 * race with itself, so the receipt lives in `processed_webhook_messages`, which already
 * exists for exactly this purpose (Meta webhooks use it too).
 *
 * Returns true when this is the FIRST delivery. At-most-once is the right bias for
 * billing; the caller releases the receipt if the handler throws, so a crash does not
 * swallow a real call.
 */
async function claimWebhookEvent(admin: any, key: string): Promise<'first' | 'duplicate' | 'unavailable'> {
  const messageId = key.slice(0, 200);
  const { error } = await admin.from('processed_webhook_messages').insert({ message_id: messageId });
  if (!error) return 'first';
  if (String((error as any).code || '') === '23505') return 'duplicate';
  // Table missing or unreadable: do not block a real call over the dedupe table.
  console.warn('[SARVAM WEBHOOK] could not write a dedupe receipt:', (error as any).message);
  return 'unavailable';
}

async function releaseWebhookEvent(admin: any, key: string): Promise<void> {
  await admin
    .from('processed_webhook_messages')
    .delete()
    .eq('message_id', key.slice(0, 200))
    .then(() => null, () => null);
}

export async function POST(req: Request) {
  const admin = serviceAdmin();

  // Raw bytes first: the signature is over the body as sent, not over re-serialised JSON.
  const rawBody = await req.text();

  // Resolved, not read raw: the secret may live on the platform profile OR in env (which is how a
  // deploy is configured), and the resolver applies that precedence in one place.
  const platformBi = await loadPlatformBusinessInfo(admin).catch(() => ({}));
  const webhookSecrets = mergeSarvamConfig({ platformBusinessInfo: platformBi }).config;
  const signingSecret = webhookSecrets.webhookSigningSecret;

  const signature = verifySarvamSignature({
    signingSecret,
    signatureHeader: req.headers.get('sarvam-signature'),
    timestampHeader: req.headers.get('sarvam-timestamp'),
    rawBody,
  });

  if (signature.signed && !signature.ok) {
    console.warn('[SARVAM WEBHOOK] rejected a signed delivery:', signature.reason);
    return NextResponse.json({ error: `Signature check failed: ${signature.reason}` }, { status: 401 });
  }

  // Unsigned delivery from an inline-URL config: a shared secret is the only check available.
  if (!signature.signed) {
    const expected = String(webhookSecrets.webhookSecret || '').trim();
    if (expected) {
      const url = new URL(req.url);
      const supplied = String(url.searchParams.get('secret') || req.headers.get('x-sarvam-secret') || '').trim();
      if (supplied !== expected) {
        return NextResponse.json({ error: 'Bad webhook secret.' }, { status: 401 });
      }
    }
  }

  let payload: SarvamWebhookPayload;
  try {
    payload = JSON.parse(rawBody) as SarvamWebhookPayload;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const inbound = isInboundPayload(payload);
  const outcome = normaliseWebhook(payload);
  if (!outcome.attemptId) {
    return NextResponse.json({ error: 'Missing attempt_id / interaction_id.' }, { status: 400 });
  }

  const payloadMeta = ((payload as any)?.webhook_config?.metadata || (payload as any)?.metadata || {}) as Record<string, any>;
  const isTestCall =
    Boolean(payloadMeta?.test_call) || Boolean((outcome.finalVariables as any)?.is_test_call);

  /**
   * ONE DELIVERY, ONE CALL. Claimed before any write, released if the handler throws.
   */
  const receiptKey = `sarvam:call:${outcome.attemptId}`;
  const claim = await claimWebhookEvent(admin, receiptKey);
  if (claim === 'duplicate') {
    console.log('[SARVAM WEBHOOK] duplicate delivery ignored', { attemptId: outcome.attemptId });
    return NextResponse.json({
      ok: true,
      stored: false,
      reason: 'Duplicate delivery — already applied.',
      attemptId: outcome.attemptId,
    });
  }

  try {
    return await handlerBody({ admin, outcome, inbound, isTestCall, payloadMeta, payload, signature });
  } catch (err) {
    // The work did not land, so let Sarvam's retry try again rather than swallow the call.
    if (claim === 'first') await releaseWebhookEvent(admin, receiptKey);
    throw err;
  }
}

/**
 * The work, after authentication. Split out so the entry point above reads as exactly what it is:
 * verify, parse, normalise, then act.
 */
async function handlerBody(input: {
  admin: any;
  outcome: ReturnType<typeof normaliseWebhook>;
  inbound: boolean;
  isTestCall: boolean;
  payloadMeta: Record<string, any>;
  payload: SarvamWebhookPayload;
  signature: { ok: boolean; signed: boolean };
}) {
  const { admin, outcome, isTestCall, payloadMeta, signature } = input;

  // --- who is this call about? -----------------------------------------------------
  let lead: any = null;
  if (outcome.leadId) {
    const { data } = await admin
      .from('leads')
      .select('id, user_id, name, phone, custom_fields, source, voice_campaign_id')
      .eq('id', outcome.leadId)
      .maybeSingle();
    lead = data || null;
  }
  if (!lead) {
    const { data } = await admin
      .from('leads')
      .select('id, user_id, name, phone, custom_fields, source, voice_campaign_id')
      .eq('voice_call_id', outcome.attemptId)
      .maybeSingle();
    lead = data || null;
  }
  if (!lead && outcome.direction === 'inbound' && outcome.userPhoneNumber) {
    // An inbound caller identifies themselves by dialling, so matching on the number is correct here
    // — scoped to the tenant the deployment belongs to, newest lead first.
    const tenantId = String(payloadMeta?.tenant_id || outcome.userId || '').trim();
    let query = admin
      .from('leads')
      .select('id, user_id, name, phone, custom_fields, source, voice_campaign_id')
      .ilike('phone', `%${phoneKey(outcome.userPhoneNumber)}%`)
      .order('created_at', { ascending: false })
      .limit(1);
    if (tenantId) query = query.eq('user_id', tenantId);
    const { data } = await query;
    lead = (data && data[0]) || null;
  }

  const tenantFromMetadata = String(payloadMeta?.tenant_id || outcome.userId || '').trim();

  if (!lead) {
    // A test call, or an inbound call from someone who is not a lead: log it, charge nothing, and
    // never invent a lead row to hang it on.
    console.log('[SARVAM WEBHOOK] no lead for this call', {
      attemptId: outcome.attemptId,
      direction: outcome.direction,
      status: outcome.status,
      testCall: isTestCall,
      tenant: tenantFromMetadata || null,
    });
    return NextResponse.json({
      ok: true,
      stored: false,
      reason: 'No lead matched this call — logged only.',
      attemptId: outcome.attemptId,
      direction: outcome.direction,
      status: outcome.status,
    });
  }

  const userId = String(outcome.userId || lead.user_id || tenantFromMetadata || '').trim();
  // TEXT column holding JSON — must be parsed, or the idempotency key below never matches.
  const existingFields = readCustomFields(lead.custom_fields);
  if (String(existingFields.sarvam_webhook_attempt_id || '') === outcome.attemptId) {
    return NextResponse.json({
      ok: true,
      stored: false,
      reason: 'Duplicate delivery — already applied.',
      attemptId: outcome.attemptId,
    });
  }

  const mapped = mapAttemptStatus(outcome.status);
  const summary = summariseOutcome(outcome);
  const durationSeconds = outcome.durationSeconds == null ? null : Math.max(0, Math.round(outcome.durationSeconds));
  // Prefer Sarvam's own start time when it states one (inbound does), otherwise derive it.
  const startedAtIso =
    outcome.startedAtIso || new Date(Date.now() - (durationSeconds ? durationSeconds * 1000 : 0)).toISOString();
  const calledNumber = String(lead.phone || outcome.userPhoneNumber || '').trim();

  // --- 1. the lead ----------------------------------------------------------------
  /**
   * TWO COLUMN TYPES THAT FAIL THE WHOLE UPDATE IF YOU GET THEM WRONG.
   *
   * `leads.last_called_by` is a uuid (a user id) — writing the label "AI Caller" returns
   * 22P02 and the entire update is rolled back, silently losing the status, the summary and the
   * transcript with it. An AI call has no human caller, so the column is left alone.
   *
   * `leads.voice_call_id` is a uuid too. A Sarvam outbound `attempt_id` is a uuid and fits; an
   * inbound `interaction_id` looks like "20261129/abc-123" and does NOT. Rather than break the
   * write, a non-uuid id is kept in `custom_fields.sarvam_attempt_id`, where it is equally findable.
   */
  const attemptIdAsUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(outcome.attemptId)
    ? outcome.attemptId
    : null;
  const leadUpdate: Record<string, unknown> = {
    voice_call_status: mapped.leadStatus,
    last_call_at: startedAtIso,
    last_call_status: mapped.connected ? 'connected' : mapped.leadStatus,
    ...(attemptIdAsUuid ? { voice_call_id: attemptIdAsUuid } : {}),
    voice_call_summary: summary,
    custom_fields: {
      ...existingFields,
      voice_engine: 'sarvam',
      sarvam_direction: outcome.direction,
      sarvam_attempt_id: outcome.attemptId,
      sarvam_interaction_id: outcome.interactionId,
      sarvam_webhook_attempt_id: outcome.attemptId,
      sarvam_status: outcome.status,
      ...(outcome.failureReason ? { sarvam_failure_reason: outcome.failureReason } : {}),
    },
    notes: `[🎙️ ${outcome.direction === 'inbound' ? 'Inbound' : 'Voice'} Call - ${new Date().toLocaleString('en-IN')}]: ${summary}`.slice(0, 1000),
  };
  if (outcome.transcript.length) {
    leadUpdate.voice_call_transcript = outcome.transcript.map((turn) => ({
      role: turn.role,
      message: turn.text,
    }));
  }

  const { error: leadErr } = await admin.from('leads').update(leadUpdate).eq('id', lead.id);
  if (leadErr) console.error('[SARVAM WEBHOOK] lead update failed:', leadErr);

  // --- 2. recording and transcript ------------------------------------------------
  let recordingKey: string | null = null;
  let transcript = outcome.transcript;

  if (mapped.connected && outcome.interactionId && userId) {
    const { data: ownerProfile } = await admin
      .from('profiles')
      .select('business_info')
      .eq('id', userId)
      .maybeSingle();
    const resolution = await loadSarvamConfig(admin, {
      accountBusinessInfo: readBusinessInfo(ownerProfile?.business_info),
    });

    if (resolution.ok) {
      if (!transcript.length) {
        const fetched = await fetchSarvamTranscript(resolution.config, outcome.interactionId);
        if (fetched.length) {
          transcript = fetched.map((turn) => ({ role: turn.role, text: turn.message }));
          await admin.from('leads').update({ voice_call_transcript: fetched }).eq('id', lead.id);
        }
      }
      const archived = await archiveSarvamRecording(resolution.config, outcome.interactionId, {
        leadId: lead.id,
      });
      recordingKey = archived.key;
      if (recordingKey) {
        await admin.from('leads').update({ voice_recording_url: recordingKey }).eq('id', lead.id);
      } else {
        /**
         * Not an error — a timing fact. Sarvam stitches the call audio after it ends, so the webhook
         * is always early (measured: 404 "No audio" here, the same file served fine minutes later).
         * Stamping a sweep counter is what lets the 10-minute cron go back for it, and gives up after
         * a handful of attempts rather than chasing one call forever.
         */
        try {
          await admin
            .from('leads')
            .update({
              custom_fields: {
                ...existingFields,
                sarvam_interaction_id: outcome.interactionId,
                sarvam_recording_sweeps: 0,
              },
            })
            .eq('id', lead.id);
        } catch (err: any) {
          console.warn('[SARVAM WEBHOOK] could not stamp the recording sweep:', err?.message);
        }
      }
    }
  }

  // --- 3. call_logs ---------------------------------------------------------------
  const isDemoish =
    isTestCall ||
    Boolean(existingFields.skip_credit_deduction) ||
    Boolean(existingFields.is_test_call) ||
    Boolean(existingFields.is_demo_call) ||
    String(lead.source || '') === 'AI Call Demo';

  let callLogId: string | null = null;
  if (recordingKey) {
    const attached = await attachRecordingToCallLog(admin, {
      leadId: lead.id,
      userId,
      recording: recordingKey,
      phoneNumber: calledNumber,
      startedAtIso,
      durationSeconds,
      summary,
    });
    callLogId = attached.callLogId ?? null;
  }
  if (!callLogId) {
    const { data: inserted, error: clErr } = await admin
      .from('call_logs')
      .insert({
        user_id: userId,
        lead_id: lead.id,
        phone_number: calledNumber,
        call_type: outcome.direction === 'inbound' ? 'AI_INBOUND' : 'AI_OUTGOING',
        duration: durationSeconds || 0,
        status: mapped.callLogStatus,
        recording_url: recordingKey,
        notes: `Sarvam AI ${outcome.direction} call${outcome.failureReason ? `: ${outcome.failureReason}` : ''}: ${summary}`.slice(0, 300),
        started_at: startedAtIso,
      })
      .select('id')
      .maybeSingle();
    if (clErr) console.error('[SARVAM WEBHOOK] call_logs insert failed:', clErr);
    callLogId = (inserted as any)?.id ?? null;
  }

  // --- 4. history -----------------------------------------------------------------
  try {
    await admin.from('lead_history').insert({
      lead_id: lead.id,
      action_type: 'REMARK',
      description: `🎙️ CALL_JSON:${JSON.stringify({
        engine: 'sarvam',
        direction: outcome.direction,
        summary,
        recording_url: recordingKey,
        transcript: transcript.map((turn) => ({ role: turn.role, message: turn.text })),
        attempt_id: outcome.attemptId,
        interaction_id: outcome.interactionId,
        status: outcome.status,
        duration_seconds: durationSeconds,
        failure_reason: outcome.failureReason,
        final_variables: outcome.finalVariables,
      })}`.slice(0, 8000),
    });
  } catch (err: any) {
    console.warn('[SARVAM WEBHOOK] history insert failed:', err?.message);
  }

  // --- 5. billing -----------------------------------------------------------------
  // Same tariff as the Gemini path. Test and demo calls are never charged.
  //
  // CHARGED ONCE PER ATTEMPT, keyed by `sarvam-call:<attempt_id>`. The receipt above
  // already blocks a duplicate delivery, and this ref is the second lock: it lives in the
  // database (unique index on credit_transactions.ref), so it also covers a delivery that
  // races the first one, a replayed payload from a proxy, and any future caller that
  // forgets the receipt. `deductCredits` treats "already applied" as success.
  let charged = 0;
  if (!isDemoish && userId) {
    const charge = mapped.connected ? callChargeCredits(durationSeconds || 0) : failedCallHundredths() / 100;
    if (charge > 0) {
      try {
        const ok = await deductCredits(
          admin,
          userId,
          charge,
          'calling',
          mapped.connected
            ? `AI ${outcome.direction} call (Sarvam) — ${durationSeconds || 0}s with ${calledNumber}`
            : `AI call attempt (Sarvam) — not connected (${outcome.status})`,
          { ref: `sarvam-call:${outcome.attemptId}` }
        );
        if (ok) charged = charge;
      } catch (err: any) {
        console.warn('[SARVAM WEBHOOK] credit deduction failed:', err?.message);
      }
    }
  }

  // --- 6. keep the queue moving ---------------------------------------------------
  // Only an outbound outcome frees a campaign slot; an inbound call must not advance the dialer.
  if (outcome.direction === 'outbound') {
    try {
      await dispatchNextCall(admin, userId);
    } catch (err: any) {
      console.warn('[SARVAM WEBHOOK] dispatchNextCall failed:', err?.message);
    }
  }

  console.log('[SARVAM WEBHOOK] applied', {
    leadId: lead.id,
    attemptId: outcome.attemptId,
    direction: outcome.direction,
    status: outcome.status,
    durationSeconds,
    signing: signature.signed ? 'verified' : 'unsigned',
    recording: Boolean(recordingKey),
    callLogId,
    charged,
  });

  return NextResponse.json({
    ok: true,
    stored: true,
    leadId: lead.id,
    direction: outcome.direction,
    attemptId: outcome.attemptId,
    interactionId: outcome.interactionId,
    status: outcome.status,
    durationSeconds,
    signature: signature.signed ? 'verified' : 'unsigned',
    recording: recordingKey ? 'archived' : mapped.connected ? 'unavailable' : 'not-applicable',
    chargedCredits: charged,
  });
}
