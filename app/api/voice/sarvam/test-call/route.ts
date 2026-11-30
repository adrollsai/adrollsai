/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * "Ring my phone, Sarvam" — the admin panel's one-click proof.
 *
 * This is the only place a call can be placed without a lead, and it exists because every other
 * verification method is weaker: a passing API probe proves the key works, not that the agent and
 * the telephony line are wired to each other. One real call proves all three.
 *
 * It respects the repo-wide outbound safety rule: `outboundRecipient()` swaps in
 * `OUTBOUND_TEST_NUMBER` whenever `OUTBOUND_TEST_MODE=true`, so a test can never ring a customer.
 */

import { NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/voice/sarvam/admin';
import { loadSarvamConfig, readBusinessInfo, webhookTarget } from '@/lib/voice/sarvam/config';
import { createInstantOutbound, SarvamApiError } from '@/lib/voice/sarvam/client';
import { buildAgentVariables, buildGreeting, languageNameFor, toE164 } from '@/lib/voice/sarvam/payload';
import { outboundRecipient, isOutboundTestMode } from '@/lib/automation/test-mode';
import { resolveAppUrl } from '@/utils/app-url';

/** The founder's own line — the same number the outbound gates in this repo use. */
const DEFAULT_TEST_NUMBER = '+918288835235';

export async function POST(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const requested = String(body?.phone || DEFAULT_TEST_NUMBER).trim();
  const routed = outboundRecipient(requested) || requested;
  const phone = toE164(routed);
  if (!/^\+\d{10,15}$/.test(phone)) {
    return NextResponse.json({ error: `"${requested}" is not a valid phone number to call.` }, { status: 400 });
  }

  const accountBi = readBusinessInfo(ctx.profile?.business_info);
  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: accountBi });
  if (!resolution.ok) {
    return NextResponse.json(
      {
        error: `Sarvam is not ready — missing ${resolution.missing.join(', ')}.`,
        missing: resolution.missing,
      },
      { status: 400 },
    );
  }

  const profileForCall = {
    businesstitle: undefined,
    business_name: 'Nobogent',
    industry: 'AI sales and marketing for real estate',
    full_name: 'Nobogent',
    mission_statement: 'Nobogent is the AI sales and marketing department for real estate businesses.',
    ...(body?.businessName ? { business_name: String(body.businessName) } : {}),
  };

  const language = languageNameFor(body?.language || resolution.config.language);
  const greeting = buildGreeting({
    lead: { name: String(body?.leadName || 'Test Caller') },
    businessInfo: { business_name: profileForCall.business_name },
    explicit: body?.greeting || null,
    language,
  });

  const variables = buildAgentVariables({
    lead: { id: 'test-call', name: String(body?.leadName || 'Test Caller'), phone },
    profile: profileForCall as any,
    businessInfo: {
      business_name: profileForCall.business_name,
      business_type: profileForCall.industry,
      contact_number: '',
    },
    objective:
      String(body?.objective || '').trim() ||
      'This is a verification call placed from the Nobogent admin panel. Introduce yourself, confirm the line is clear and the audio works, then end politely.',
    extra: { is_test_call: true },
  });

  try {
    const attempt = await createInstantOutbound(resolution.config, {
      app_config: {
        app_id: resolution.config.appId,
        app_version: resolution.config.appVersion,
        app_type: 'agent',
        connection_config: {
          connection_id: resolution.config.connectionId,
          agent_phone_number: toE164(resolution.config.agentNumber),
        },
        agent_variables: variables,
        app_overrides: {
          ...(greeting ? { initial_bot_message: greeting } : {}),
          initial_language_name: language,
        },
      },
      user_config: { user_phone_number: phone },
      webhook_config: {
        ...webhookTarget(resolution.config, resolveAppUrl()),
        metadata: { test_call: true, user_id: ctx.caller.id, created_from: 'admin-panel' },
      },
    });

    return NextResponse.json({
      success: true,
      attemptId: attempt.attempt_id,
      called: phone,
      from: toE164(resolution.config.agentNumber),
      agent: `${resolution.config.appId} · v${resolution.config.appVersion}`,
      language,
      greeting,
      testMode: isOutboundTestMode(),
      note: 'Sarvam is dialling now. The call transcript and recording arrive on the webhook when it ends.',
    });
  } catch (err: any) {
    const message = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'Test call failed';
    console.error('[SARVAM TEST CALL] failed:', message);
    return NextResponse.json({ error: message, status: (err as SarvamApiError)?.status ?? 0 }, { status: 400 });
  }
}
