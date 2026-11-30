/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Sarvam engine gate.
 *
 * Proves the parts that can be proved without spending money on a phone call:
 *
 *   1. Phone numbers reach Sarvam as E.164 — a formatted number is a 422 at dial time.
 *   2. Credential precedence is account → platform → env, and a half-filled config reports exactly
 *      which fields are missing instead of dialling into a hole.
 *   3. The outbound body matches their documented contract (singular `connection_config`, a
 *      `user_config.user_phone_number`, correlation ids in `webhook_config.metadata`).
 *   4. Their four statuses map onto the lead/call_logs vocabulary the CRM already understands.
 *   5. The webhook is correlated by metadata, not by phone number, and carries the transcript through.
 *   6. The engine switch is actually wired: the dispatcher branches before the carrier, the settings
 *      route refuses a non-admin, and the panel mounts the card.
 *
 * Run with SARVAM_LIVE=1 to additionally hit the real API (read-only: list deployments) using the
 * configured credentials. That is the only step that needs the network.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { mergeSarvamConfig, normaliseLanguage, resolveVoiceEngine } from '../lib/voice/sarvam/config';
import {
  buildAgentVariables,
  buildGreeting,
  buildInstantOutboundBody,
  correlationFromWebhook,
  isInboundPayload,
  mapAttemptStatus,
  normaliseWebhook,
  summariseOutcome,
  toE164,
} from '../lib/voice/sarvam/payload';
import { verifySarvamSignature } from '../lib/voice/sarvam/signature';
import {
  decideStartingLanguage,
  LANGUAGE_VOICE_GUIDE,
  languagesReadyToStart,
  languageSwitchingGuidance,
  VOICE_BINDING_RULE,
} from '../lib/voice/sarvam/languages';
import { createHmac } from 'node:crypto';
import { SarvamApiError, probeSarvam } from '../lib/voice/sarvam/client';
import type { SarvamConfig } from '../lib/voice/sarvam/types';

let pass = 0;
const failures: string[] = [];
let skipped = 0;

/**
 * Section 2–6 assert precedence, so they must not be contaminated by whatever happens to be in the
 * environment. The real values are snapshotted here and handed back to the live probe in section 10.
 */
const SARVAM_ENV_KEYS = [
  'SARVAM_API_KEY',
  'SARVAM_ORG_ID',
  'SARVAM_WORKSPACE_ID',
  'SARVAM_APP_ID',
  'SARVAM_APP_VERSION',
  'SARVAM_CONNECTION_ID',
  'SARVAM_AGENT_NUMBER',
  'SARVAM_LANGUAGE',
] as const;
const envSnapshot: Record<string, string | undefined> = {};
for (const key of SARVAM_ENV_KEYS) {
  envSnapshot[key] = process.env[key];
  delete process.env[key];
}
function restoreEnv() {
  for (const key of SARVAM_ENV_KEYS) {
    const value = envSnapshot[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function check(name: string, condition: boolean, detail?: string) {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failures.push(detail ? `${name} — ${detail}` : name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function eq(name: string, actual: unknown, expected: unknown) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, `expected ${e}, got ${a}`);
}

/**
 * Where to read source assertions from.
 *
 * `process.cwd()` on purpose: this file is bundled to `.tmp-verify-sarvam.cjs` in the repo root and
 * run by `npm run`, so cwd is the repo root. `__dirname` would point at the bundle, and the esbuild
 * output location is an implementation detail we should not encode here.
 */
const REPO = process.cwd();

function readSource(relativePath: string): string {
  try {
    return readFileSync(join(REPO, relativePath), 'utf8');
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ 1. phone numbers */
console.log('\n1. Phone numbers → E.164');
eq('10-digit Indian mobile', toE164('9876543210'), '+919876543210');
eq('spaces and dashes', toE164('+91 98765-43210'), '+919876543210');
eq('already E.164', toE164('+919876543210'), '+919876543210');
eq('leading zero', toE164('09876543210'), '+919876543210');
eq('91 without plus', toE164('919876543210'), '+919876543210');
eq('rejects nothing silently (junk body survives)', toE164('   '), '+');
check('a valid number passes the dial-time guard', /^\+\d{10,15}$/.test(toE164('9876543210')));

/* ------------------------------------------------------------------ 2. engine resolution */
console.log('\n2. Engine selection');
eq('defaults to Gemini Live (no behaviour change)', resolveVoiceEngine({ businessInfo: {} }), 'gemini_live');
eq('string business_info is parsed', resolveVoiceEngine({ businessInfo: '{"voice_engine":"sarvam"}' }), 'sarvam');
eq('object business_info is read', resolveVoiceEngine({ businessInfo: { voice_engine: 'sarvam' } }), 'sarvam');
eq('explicit gemini wins', resolveVoiceEngine({ businessInfo: { voice_engine: 'gemini_live' } }), 'gemini_live');
eq('malformed JSON falls back safely', resolveVoiceEngine({ businessInfo: '{not json' }), 'gemini_live');
process.env.VOICE_ENGINE_DEFAULT = 'sarvam';
eq('env default applies when the account is silent', resolveVoiceEngine({ businessInfo: {} }), 'sarvam');
eq('…but an explicit account choice outranks it', resolveVoiceEngine({ businessInfo: { voice_engine: 'gemini_live' } }), 'gemini_live');
delete process.env.VOICE_ENGINE_DEFAULT;

/* ------------------------------------------------------------------ 3. credential precedence */
console.log('\n3. Credential precedence and readiness');
const platformBi = {
  sarvam_api_key: 'sk_platform',
  sarvam_org_id: 'org-from-platform',
  sarvam_workspace_id: 'ws-from-platform',
  sarvam_app_id: 'agent-from-platform',
  sarvam_app_version: 3,
  sarvam_connection_id: 'conn-from-platform',
  sarvam_agent_number: '+919000000001',
};
const accountBi = { sarvam_api_key: 'sk_account', sarvam_agent_number: '+919000000009' };

const merged = mergeSarvamConfig({ accountBusinessInfo: accountBi, platformBusinessInfo: platformBi });
eq('account key wins', merged.config.apiKey, 'sk_account');
eq('platform fills the gap', merged.config.orgId, 'org-from-platform');
eq('account number wins', merged.config.agentNumber, '+919000000009');
eq('app version is a number', merged.config.appVersion, 3);
check('fully configured reports ok', merged.ok);
eq('sources are reported per field', merged.sources.agentNumber, 'account');

const partial = mergeSarvamConfig({ accountBusinessInfo: {}, platformBusinessInfo: { sarvam_api_key: 'sk_only' } });
check('half-filled config is not ok', !partial.ok);
check('missing names the fields, not the JSON keys', partial.missing.includes('Organisation ID'), partial.missing.join(', '));
check('…and names the agent number', partial.missing.includes('Agent phone number'));
eq('version 0 counts as missing', mergeSarvamConfig({ platformBusinessInfo: { ...platformBi, sarvam_app_version: 0 } }).missing.includes('Agent version'), true);

// Save and restore, rather than delete: the real credentials are snapshotted above and the live
// probe in section 10 needs them back.
const savedKey = process.env.SARVAM_API_KEY;
const savedOrg = process.env.SARVAM_ORG_ID;
process.env.SARVAM_API_KEY = 'sk_from_env';
process.env.SARVAM_ORG_ID = 'org-from-env';
const envOnly = mergeSarvamConfig({});
eq('env is the last resort', envOnly.config.apiKey, 'sk_from_env');
eq('env org id is read', envOnly.config.orgId, 'org-from-env');
if (savedKey === undefined) delete process.env.SARVAM_API_KEY;
else process.env.SARVAM_API_KEY = savedKey;
if (savedOrg === undefined) delete process.env.SARVAM_ORG_ID;
else process.env.SARVAM_ORG_ID = savedOrg;

/* ------------------------------------------------------------------ 4. language mapping */
console.log('\n4. Language mapping');
eq('hinglish → Hindi (their enum)', normaliseLanguage('hinglish'), 'Hindi');
eq('english → English', normaliseLanguage('english'), 'English');
eq('tamil → Tamil', normaliseLanguage('tamil'), 'Tamil');
eq('en-IN → English', normaliseLanguage('en-IN'), 'English');
eq('unknown → Hindi', normaliseLanguage('klingon'), 'Hindi');
eq('empty → Hindi', normaliseLanguage(''), 'Hindi');

/* ------------------------------------------------------------------ 5. variables + body */
console.log('\n5. Outbound payload');
const lead = {
  id: 'lead-1',
  name: 'Ramesh Kumar',
  phone: '9876543210',
  pipeline_stage: 'New',
  source: 'meta_lead_ads',
  custom_fields: { offer: '2BHK at ₹65L' },
};
const profile = {
  id: 'user-1',
  business_name: 'Procolor Film Academy',
  industry: 'Education',
  full_name: 'Rahul Chopra',
  contact_number: '+919999999999',
  custom_domain: 'procolor.example.com',
};

const variables = buildAgentVariables({
  lead,
  profile,
  businessInfo: { business_name: 'Procolor Film Academy' },
  objective: 'Invite them to the open house',
});
eq('lead name is passed', variables.lead_name, 'Ramesh Kumar');
eq('lead phone is E.164', variables.lead_phone, '+919876543210');
eq('business name is passed', variables.business_name, 'Procolor Film Academy');
eq('offer from custom fields is passed', variables.offer, '2BHK at ₹65L');
eq('objective is passed', variables.call_objective, 'Invite them to the open house');
eq('website is derived from the domain', variables.website, 'https://procolor.example.com');
// The agent declares 23 variables; a call missing one is rejected by Sarvam's validator.
const REQUIRED_AGENT_VARIABLES = [
  'budget', 'business_name', 'business_pitch', 'business_type', 'call_objective', 'call_summary',
  'callback_number', 'campaign_name', 'disposition', 'interest_level', 'lead_id', 'lead_name',
  'lead_phone', 'lead_source', 'lead_stage', 'next_step', 'notes', 'offer', 'owner_name',
  'summary', 'timeline', 'user_name', 'website',
];
const missingVars = REQUIRED_AGENT_VARIABLES.filter((name) => !(name in (variables as Record<string, unknown>)));
check('all 23 agent variables are sent', missingVars.length === 0, `missing ${missingVars.join(', ')}`);
check('output variables are sent empty, not omitted', (variables as any).disposition === '' && (variables as any).summary === '');
const withStray = buildAgentVariables({
  lead,
  profile,
  businessInfo: { business_name: 'Procolor Film Academy' },
  extra: { is_test_call: true, budget: '65L' },
});
check('an undeclared variable is dropped before it can fail a live call', !('is_test_call' in withStray));
eq('a declared passthrough variable survives', (withStray as any).budget, '65L');

const greeting = buildGreeting({ lead, businessInfo: { business_name: 'Procolor Film Academy' } });
check('greeting names the lead', String(greeting).includes('Ramesh'), String(greeting));
check('greeting names the business', String(greeting).includes('Procolor'), String(greeting));

// A canned Hinglish opener must not reach a Tamil-speaking lead.
const englishGreeting = buildGreeting({
  lead,
  businessInfo: { business_name: 'Procolor Film Academy' },
  language: 'English',
});
check('English account gets an English opener', String(englishGreeting).startsWith('Hello'), String(englishGreeting));
eq(
  'a Tamil lead gets NO generated opener — the agent opens in its own language',
  buildGreeting({ lead, businessInfo: { business_name: 'Procolor Film Academy' }, language: 'Tamil' }),
  null,
);
eq(
  'an owner-written greeting always wins',
  buildGreeting({
    lead,
    businessInfo: { business_name: 'Procolor Film Academy', voice_greeting: 'Hi from Procolor!' },
    language: 'Tamil',
  }),
  'Hi from Procolor!',
);

const cfg: SarvamConfig = {
  apiKey: 'sk_test',
  orgId: 'org-1',
  workspaceId: 'ws-1',
  appId: 'agent-1',
  appVersion: 2,
  connectionId: 'conn-1',
  agentNumber: '919000000001',
  language: 'Hindi',
  webhookSecret: null,
  webhookId: null,
  webhookSigningSecret: null,
};

const body: any = buildInstantOutboundBody({
  config: cfg,
  lead,
  profile,
  businessInfo: { business_name: 'Procolor Film Academy' },
  campaignId: 'camp-1',
  userId: 'user-1',
  webhookUrl: 'https://app.example.com/api/voice/sarvam/webhook',
});
eq('agent id', body.app_config.app_id, 'agent-1');
eq('agent version', body.app_config.app_version, 2);
eq('SINGULAR connection_config (they reject the plural here)', Boolean(body.app_config.connection_config), true);
check('connection_config is not the deployments plural', body.app_config.connection_configs === undefined);
eq('connection id', body.app_config.connection_config.connection_id, 'conn-1');
eq('agent number normalised', body.app_config.connection_config.agent_phone_number, '+919000000001');
eq('callee is normalised', body.user_config.user_phone_number, '+919876543210');
eq('language override is their enum', body.app_config.app_overrides.initial_language_name, 'Hindi');
eq('lead correlation in metadata', body.webhook_config.metadata.lead_id, 'lead-1');
eq('campaign correlation in metadata', body.webhook_config.metadata.campaign_id, 'camp-1');
eq('owner correlation in metadata', body.webhook_config.metadata.user_id, 'user-1');

/* ------------------------------------------------------------------ 6. status mapping */
console.log('\n6. Status mapping');
for (const [sarvam, expected] of [
  ['connected', { leadStatus: 'completed', callLogStatus: 'CONNECTED', connected: true }],
  ['no_answer', { leadStatus: 'no_answer', callLogStatus: 'NO_ANSWER', connected: false }],
  ['busy', { leadStatus: 'no_answer', callLogStatus: 'NO_ANSWER', connected: false }],
  ['failed', { leadStatus: 'failed', callLogStatus: 'FAILED', connected: false }],
] as const) {
  eq(`${sarvam} → ${expected.leadStatus}`, mapAttemptStatus(sarvam), expected);
}

/* ------------------------------------------------------------------ 7. webhook normalisation */
console.log('\n7. Webhook normalisation');
const connectedPayload: any = {
  attempt_id: 'attempt-abc',
  status: 'connected',
  channel_info: { channel_type: 'v2v', channel_provider: 'vobiz', agent_phone_number: '+919000000001' },
  app_id: 'agent-1',
  app_version: 2,
  duration: 41.7,
  interaction_id: '20260101/abc',
  failure_reason: null,
  final_agent_variables: { disposition: 'Interested', next_step: 'Send brochure' },
  webhook_config: { url: 'https://x', metadata: { lead_id: 'lead-1', user_id: 'user-1', campaign_id: 'camp-1' } },
  interaction_transcript: [
    { role: 'agent', en_text: 'Namaste Ramesh ji' },
    { role: 'user', en_text: 'Haan boliye' },
  ],
};
const outcome = normaliseWebhook(connectedPayload);
eq('attempt id', outcome.attemptId, 'attempt-abc');
eq('correlated lead', outcome.leadId, 'lead-1');
eq('correlated owner', outcome.userId, 'user-1');
eq('correlated campaign', outcome.campaignId, 'camp-1');
eq('connected', outcome.connected, true);
eq('duration', outcome.durationSeconds, 41.7);
eq('transcript roles normalised', outcome.transcript[1].role, 'user');
eq('transcript text kept', outcome.transcript[0].text, 'Namaste Ramesh ji');
eq('agent line captured', outcome.agentPhoneNumber, '+919000000001');
check('summary uses the captured disposition', summariseOutcome(outcome).includes('Interested'), summariseOutcome(outcome));
check('summary uses the next step', summariseOutcome(outcome).includes('Send brochure'));

const missed = normaliseWebhook({
  attempt_id: 'attempt-xyz',
  status: 'no_answer',
  duration: null,
  interaction_id: null,
  webhook_config: { url: 'https://x', metadata: { lead_id: 'lead-2' } },
} as any);
eq('missed call is not connected', missed.connected, false);
check('missed call summary says why', summariseOutcome(missed).toLowerCase().includes('no answer'), summariseOutcome(missed));
eq('missing metadata is null, not "undefined"', correlationFromWebhook({ attempt_id: 'a', status: 'failed' } as any).leadId, null);

/* ------------------------------------------------------------------ 8. error surface */
console.log('\n8. Error handling');
const apiErr = new SarvamApiError('Invalid Parameter', {
  status: 422,
  code: '422',
  details: 'app_config.connection_config.agent_phone_number: Invalid phone number',
});
const operatorMessage = apiErr.toOperatorMessage();
check('operator message carries the status', operatorMessage.includes('422'));
check('operator message carries their detail', operatorMessage.includes('Invalid phone number'));

/* ------------------------------------------------------------------ 8b. inbound payloads */
console.log('\n8b. Inbound payload (a DIFFERENT shape — no attempt_id, no status)');
const inboundPayload: any = {
  app_id: 'Conversatio-3c8b1df3-95df',
  app_version: 4,
  deployment_id: 'pruthviraj--8430b3a7-dfc1',
  interaction_id: '20260828/8448d531-12:47:17-0f1a2cb7',
  user_phone_number: '+917948229484',
  agent_phone_number: '+917965861538',
  duration: 51.58,
  start_datetime: '2026-08-28T07:16:25Z',
  end_datetime: '2026-08-28T07:17:17Z',
  final_agent_variables: { call_outcome: 'interested', follow_up_required: true },
  interaction_transcript: [
    { role: 'agent', en_text: 'Hello, am I speaking with Akul?', indic_text: null },
    { role: 'user', en_text: 'Yes, speaking.', indic_text: null },
  ],
  metadata: { tenant_id: 'user-1', lead_id: 'lead-9' },
};
check('inbound is detected by the absence of attempt_id', isInboundPayload(inboundPayload));
check('an outbound payload is NOT detected as inbound', !isInboundPayload(connectedPayload));
const inboundOutcome = normaliseWebhook(inboundPayload);
eq('inbound keeps the interaction id as its identifier', inboundOutcome.attemptId, inboundPayload.interaction_id);
eq('inbound direction', inboundOutcome.direction, 'inbound');
eq('inbound reached the agent, so it connected', inboundOutcome.connected, true);
eq('inbound status is derived, not read', inboundOutcome.status, 'connected');
eq('caller number captured', inboundOutcome.userPhoneNumber, '+917948229484');
eq('the number dialled is the agent line', inboundOutcome.agentPhoneNumber, '+917965861538');
eq("Sarvam's own start time is used", inboundOutcome.startedAtIso, '2026-08-28T07:16:25Z');
eq('inbound metadata is read from the top level', inboundOutcome.leadId, 'lead-9');
eq('inbound tenant correlation', inboundOutcome.userId, 'user-1');
eq('inbound transcript roles', inboundOutcome.transcript[1].role, 'user');
eq('outbound direction preserved', outcome.direction, 'outbound');

const zeroLengthInbound = normaliseWebhook({ ...inboundPayload, duration: 0 } as any);
eq('a zero-length inbound call is not connected', zeroLengthInbound.connected, false);
eq('…and is mapped to no_answer', zeroLengthInbound.status, 'no_answer');

/* ------------------------------------------------------------------ 8c. signed deliveries */
console.log('\n8c. Webhook signature (HMAC-SHA256 over "<timestamp>.<raw body>")');
const signingSecret = 'whsec_test_secret';
const rawBody = JSON.stringify({ attempt_id: 'a1', status: 'connected', duration: 9.5 });
const nowSeconds = 1_800_000_000;
const goodTimestamp = String(nowSeconds);
const goodSignature = `sha256=${createHmac('sha256', signingSecret).update(`${goodTimestamp}.`).update(rawBody, 'utf8').digest('hex')}`;

check(
  'a correctly signed delivery verifies',
  verifySarvamSignature({
    signingSecret,
    signatureHeader: goodSignature,
    timestampHeader: goodTimestamp,
    rawBody,
    nowSeconds,
  }).ok,
);
check(
  're-serialising the body breaks the signature — which is why raw bytes are used',
  !verifySarvamSignature({
    signingSecret,
    signatureHeader: goodSignature,
    timestampHeader: goodTimestamp,
    rawBody: JSON.stringify(JSON.parse(rawBody), null, 2),
    nowSeconds,
  }).ok,
);
check(
  'a replayed old delivery is refused',
  !verifySarvamSignature({
    signingSecret,
    signatureHeader: goodSignature,
    timestampHeader: String(nowSeconds - 400),
    rawBody,
    nowSeconds,
  }).ok,
);
check(
  'the wrong secret is refused',
  !verifySarvamSignature({
    signingSecret: 'whsec_other',
    signatureHeader: goodSignature,
    timestampHeader: goodTimestamp,
    rawBody,
    nowSeconds,
  }).ok,
);
const unsigned = verifySarvamSignature({ signingSecret, signatureHeader: null, timestampHeader: null, rawBody, nowSeconds });
check('an unsigned delivery is reported as unsigned, not as valid', !unsigned.ok && unsigned.signed === false);
check(
  'a signed delivery with no stored secret is refused',
  !verifySarvamSignature({ signingSecret: null, signatureHeader: goodSignature, timestampHeader: goodTimestamp, rawBody, nowSeconds }).ok,
);

/* ------------------------------------------------------------------ 8d. language → voice binding */
console.log('\n8d. Language binds the voice (the "robotic Punjabi" bug)');
const decide = (input: Record<string, unknown>) =>
  decideStartingLanguage({
    normalise: normaliseLanguage,
    ...(input as any),
  });

eq('an explicit pin wins', decide({ pinned: 'English', leadPreference: 'Punjabi' }).startingLanguage, 'English');
eq(
  "the LEAD's own language outranks the account default",
  decide({ leadPreference: 'Punjabi', accountDefault: 'hinglish' }).startingLanguage,
  'Punjabi',
);
eq(
  'the account default is only a fallback',
  decide({ accountDefault: 'hinglish' }).startingLanguage,
  'Hindi',
);
eq('nothing known → Hindi', decide({}).startingLanguage, 'Hindi');
eq("the source is reported, so a wrong-sounding call is traceable", decide({ leadPreference: 'tamil' }).source, 'lead');
check('Punjabi is flagged as NOT voice-ready', !decide({ leadPreference: 'Punjabi' }).voiceReady);
check('…with a warning that names the cause', String(decide({ leadPreference: 'Punjabi' }).warning).includes('voice'));
check('Hindi is voice-ready', decide({ pinned: 'Hindi' }).voiceReady);
check('English is voice-ready', decide({ pinned: 'English' }).voiceReady);
const ready = languagesReadyToStart();
check('the ready list is not empty', ready.length > 0);
check('the ready list excludes unverified languages', !ready.includes('Punjabi'));
check('every language has a guide entry', (['Hindi', 'English', 'Punjabi', 'Tamil'] as const).every((l) => Boolean(LANGUAGE_VOICE_GUIDE[l])));
check('the binding rule is stated in words an operator can act on', VOICE_BINDING_RULE.includes('STARTING language'));
const guidance = languageSwitchingGuidance();
check('the prompt guidance lists only ready languages', !guidance.includes('Punjabi'));
check('the prompt guidance covers the "asked for another language" case', guidance.toLowerCase().includes('another language'));

/* ------------------------------------------------------------------ 9. wiring */
console.log('\n9. Wiring (source assertions)');
const helper = readSource('utils/voice-helper.ts');
check('dispatcher imports the Sarvam dial path', helper.includes("from '@/lib/voice/sarvam/dial'"));
check('dispatcher resolves the engine', helper.includes('resolveVoiceEngine({ businessInfo: profile?.business_info })'));
const sarvamBranchAt = helper.indexOf("if (voiceEngine === 'sarvam')");
const vobizBranchAt = helper.indexOf('if (useVobiz) {');
check('the Sarvam branch exists', sarvamBranchAt > 0);
check('Sarvam is chosen BEFORE the carrier branch', sarvamBranchAt > 0 && vobizBranchAt > 0 && sarvamBranchAt < vobizBranchAt);
check('the Bluesquare demo line is never silently rewired', helper.includes('(options?.forceBluesquareDid || options?.useBluesquareDid)'));
check(
  'the engine is resolved before the concurrency gate, so Vobiz channel capacity cannot throttle Sarvam',
  helper.indexOf('resolveVoiceEngine') > 0 && helper.indexOf('resolveVoiceEngine') < helper.indexOf('const maxConcurrent'),
);
check('Sarvam has its own concurrency ceiling', helper.includes('SARVAM_MAX_CONCURRENCY'));

const settingsRoute = readSource('app/api/voice/settings/route.ts');
check('settings route returns voice_engine', settingsRoute.includes('voice_engine:'));
check('settings route enforces super-admin on the engine', settingsRoute.includes("callerEmail === 'rchopra489@gmail.com'"));
check('settings route reports a rejected engine instead of pretending', settingsRoute.includes('voice_engine_rejected'));

const adminGuard = readSource('lib/voice/sarvam/admin.ts');
check('the guard exists', adminGuard.includes('requirePlatformAdmin'));
check('the guard refuses non-admins with 403', adminGuard.includes('status: 403'));

for (const route of [
  'app/api/voice/sarvam/config/route.ts',
  'app/api/voice/sarvam/status/route.ts',
  'app/api/voice/sarvam/numbers/route.ts',
  'app/api/voice/sarvam/test-call/route.ts',
]) {
  const src = readSource(route);
  check(`${route} is super-admin only`, src.includes('requirePlatformAdmin'));
}

const webhookRoute = readSource('app/api/voice/sarvam/webhook/route.ts');
check('webhook writes call_logs', webhookRoute.includes("from('call_logs')"));
check('webhook writes leads', webhookRoute.includes("from('leads')"));
check('webhook records history', webhookRoute.includes("from('lead_history')"));
check('webhook charges credits through the shared tariff', webhookRoute.includes('callChargeCredits'));
check('webhook is idempotent per attempt', webhookRoute.includes('sarvam_webhook_attempt_id'));
check('webhook advances the call queue', webhookRoute.includes('dispatchNextCall'));

const webhookRouteSrc = readSource('app/api/voice/sarvam/webhook/route.ts');
const dialSrc = readSource('lib/voice/sarvam/dial.ts');
check('the dial path honours the outbound test-mode guard', dialSrc.includes('outboundRecipient(lead.phone)'));
check('…and refuses rather than dialling when the guard has no test number', dialSrc.includes('refusing to dial'));
check('…and sends the GUARDED number as the callee', dialSrc.includes('lead: { ...lead, phone: dialTo }'));
check('the dial path never writes the label into the uuid column', !dialSrc.includes("last_called_by: 'AI Caller'"));
check('the webhook verifies signatures before writing', webhookRouteSrc.includes('verifySarvamSignature'));
check('the webhook reads RAW bytes, not parsed JSON, for the signature', webhookRouteSrc.includes('await req.text()'));
check('the webhook handles inbound as well as outbound', webhookRouteSrc.includes('isInboundPayload'));
check('an inbound call is matched to a lead by the caller number', webhookRouteSrc.includes('userPhoneNumber'));
check('an inbound call does not advance the outbound dialer', webhookRouteSrc.includes("outcome.direction === 'outbound'"));
const webhookConfigRoute = readSource('app/api/voice/sarvam/webhook-config/route.ts');
check('the webhook-config route exists', webhookConfigRoute.length > 0);
check('it is super-admin only', webhookConfigRoute.includes('requirePlatformAdmin'));
check('it rotates in place instead of creating a second config', webhookConfigRoute.includes('updateWebhookConfig'));
check('the signing secret is never returned to the browser', !webhookConfigRoute.includes('signingSecret,') && !webhookConfigRoute.includes('signingSecret }'));
const numbersSrc = readSource('app/api/voice/sarvam/numbers/route.ts');
check('deployments prefer the SIGNED webhook config', numbersSrc.includes('webhookTarget(resolution.config'));
const analyticsSrc = readSource('lib/voice/sarvam/analytics.ts');
check('the transcript fallback understands the analytics `messages` shape', analyticsSrc.includes('data?.messages'));
check('…and maps `assistant` to agent', analyticsSrc.includes("rawRole === 'user' ? 'user' : 'agent'"));
const bodySrc = readSource('lib/voice/sarvam/payload.ts');
check(
  'an instant outbound call sends a raw webhook url (the API rejects webhook_id here with 422)',
  bodySrc.includes('url: input.webhookUrl') && !bodySrc.includes('webhook_id: input.config.webhookId'),
);

/* the DEMO page can dial any number through either engine */
const demoRoute = readSource('app/api/voice/demo-call/route.ts');
check('the demo route accepts an engine choice', demoRoute.includes('engine = ') || demoRoute.includes("engine,"));
check('it has a Sarvam branch', demoRoute.includes("String(engine).toLowerCase() === 'sarvam'"));
check('the demo passes the script as the agent objective', demoRoute.includes('objective: customPrompt'));
check('the demo passes the greeting as the bot message', demoRoute.includes('greeting: initialGreeting'));
check(
  'the demo dials the number as typed (a human pressed call)',
  demoRoute.includes('allowAnyRecipient: true'),
);
const demoPage = readSource('app/dashboard/ai-call-demo/page.tsx');
check('the demo page renders an engine toggle', demoPage.includes('setDemoEngine') && demoPage.includes('Sarvam'));
check('the demo page sends the engine with the request', demoPage.includes('engine: demoEngine'));
check('the demo page sends the starting language for Sarvam', demoPage.includes('language: demoLanguage'));

/**
 * `allowAnyRecipient` is a deliberate, narrow bypass of the test-mode guard. It must appear in the
 * demo route and nowhere else, or automated outreach could ring real customers during testing.
 */
const sourcesWithBypass: string[] = [];
for (const relative of [
  'lib/voice/sarvam/dial.ts',
  'utils/voice-helper.ts',
  'app/api/voice/sarvam/test-call/route.ts',
  'app/api/voice/call/route.ts',
  'app/api/voice/campaign/start/route.ts',
  'app/api/voice/sarvam/numbers/route.ts',
]) {
  const src = readSource(relative);
  if (src.includes('allowAnyRecipient: true')) sourcesWithBypass.push(relative);
}
check(
  'the guard bypass is used ONLY by the demo route',
  sourcesWithBypass.length === 0,
  sourcesWithBypass.join(', '),
);

/* recordings that arrive late are collected by the 10-minute cron */
const sweepSrc = readSource('lib/voice/sarvam/recording-sweep.ts');
check('a Sarvam recording sweep exists', sweepSrc.length > 0);
check('…it only chases calls with no recording (idempotent)', sweepSrc.includes("is('voice_recording_url', null)"));
check('…it finds the call by the stamped interaction id', sweepSrc.includes('sarvam_interaction_id'));
check('…it gives up after a bounded number of attempts', sweepSrc.includes('MAX_SWEEPS'));
check('…and it attaches to the existing call log', sweepSrc.includes('attachRecordingToCallLog'));
const sweepCron = readSource('app/api/cron/recording-sweep/route.ts');
check('the existing 10-minute cron runs the Sarvam pass', sweepCron.includes('sweepSarvamRecordings'));
check('…and a Sarvam failure cannot stop the Vobiz pass', sweepCron.includes('Sarvam pass failed'));
check('the webhook stamps a sweep counter when the audio is not ready yet', webhookRouteSrc.includes('sarvam_recording_sweeps'));

const card = readSource('components/voice/SarvamEngineCard.tsx');
check('the panel card exists', card.length > 0);
check('the card gates on the CALLER, not the target', card.includes("supabase.auth.getUser()") && card.includes('isSuperAdmin'));
check('the card offers both engines', card.includes('Gemini 3.1 Flash Live') && card.includes('Sarvam Samvaad'));
const agentSettings = readSource('components/VoiceAgentSettings.tsx');
check('the card is mounted in the Voice Agent section', agentSettings.includes('<SarvamEngineCard userId={userId} />'));

/* ------------------------------------------------------------------ 10. optional live probe */
async function liveProbe() {
  console.log('\n10. Live API probe (SARVAM_LIVE=1)');
  restoreEnv();

  const live = mergeSarvamConfig({});
  const credentialsPresent = Boolean(live.config.apiKey && live.config.orgId && live.config.workspaceId);

  if (!credentialsPresent) {
    skipped += 1;
    console.log(`  ○ skipped — no platform credentials in the environment (missing ${live.missing.join(', ')}).`);
    console.log('     Set SARVAM_API_KEY / SARVAM_ORG_ID / SARVAM_WORKSPACE_ID, or save them in the panel.');
    return;
  }

  // Authentication is provable with just a key + org + workspace. An agent or a rented line is a
  // configuration state, not a code defect — report it, do not fail the gate over it.
  const probe = await probeSarvam(live.config);
  check('Sarvam authenticates and answers', probe.ok, probe.detail || probe.error || '');
  if (probe.ok) {
    console.log(`     workspace has ${probe.deployments ?? 0} deployment(s)`);
    if (!live.ok) {
      skipped += 1;
      console.log(`  ○ agent/line not configured yet — still missing ${live.missing.join(', ')}.`);
      console.log('     No agent has been created in this workspace, so a call cannot be placed from here.');
    }
  }
}

/* ------------------------------------------------------------------ run */
(async () => {
  if (String(process.env.SARVAM_LIVE || '') === '1') {
    await liveProbe();
  }

  console.log(`\n${pass} passed, ${failures.length} failed${skipped ? `, ${skipped} skipped` : ''}`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
  console.log('Sarvam engine gate: OK');
})();
