/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Read and write the Sarvam configuration, and the voice-engine switch.
 *
 * Two scopes, one route, because they are always edited together on the same screen:
 *
 *   - `platform` — the workspace/agent/number/API key, stored once on the platform super-admin
 *     profile. This is what every account dials through.
 *   - `account`  — the engine choice for one account (and, optionally, an override pointing that
 *     account at a different agent or line).
 *
 * The API key is never returned to the browser. The panel shows a masked fingerprint and a
 * "replace" flow, so reading this endpoint can never leak a credential into a client bundle, a
 * browser devtools session or a screenshot.
 */

import { NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/voice/sarvam/admin';
import {
  invalidatePlatformCache,
  loadSarvamConfig,
  mergeSarvamConfig,
  normaliseLanguage,
  readBusinessInfo,
  resolveVoiceEngine,
  SARVAM_CONSOLE,
} from '@/lib/voice/sarvam/config';
import { SARVAM_FIELD_LABELS } from '@/lib/voice/sarvam/types';

/** Never send a secret to the browser — only enough to recognise which key is installed. */
function maskKey(key: string): string {
  const value = String(key || '').trim();
  if (!value) return '';
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function maskedBag(bi: Record<string, any>) {
  return {
    apiKey: maskKey(bi.sarvam_api_key),
    apiKeySet: Boolean(String(bi.sarvam_api_key || '').trim()),
    orgId: String(bi.sarvam_org_id || ''),
    workspaceId: String(bi.sarvam_workspace_id || ''),
    appId: String(bi.sarvam_app_id || ''),
    appVersion: bi.sarvam_app_version != null ? Number(bi.sarvam_app_version) : null,
    connectionId: String(bi.sarvam_connection_id || ''),
    agentNumber: String(bi.sarvam_agent_number || ''),
    language: String(bi.sarvam_language || ''),
    webhookSecretSet: Boolean(String(bi.sarvam_webhook_secret || '').trim()),
    // The stored webhook config is what makes deliveries HMAC-signed. The signing secret itself is
    // never sent to a browser — only whether one is installed.
    webhookId: String(bi.sarvam_webhook_id || ''),
    webhookSigningSecretSet: Boolean(String(bi.sarvam_webhook_signing_secret || '').trim()),
  };
}

export async function GET(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  const url = new URL(req.url);
  const impersonate = url.searchParams.get('impersonate');
  const targetUserId = impersonate && impersonate !== 'null' ? impersonate : ctx.caller.id;

  let targetProfile: any = null;
  try {
    const { data } = await ctx.admin
      .from('profiles')
      .select('id, role, email, business_name, business_info')
      .eq('id', targetUserId)
      .maybeSingle();
    targetProfile = data;
  } catch {
    targetProfile = null;
  }

  const platformBi = readBusinessInfo(ctx.profile?.business_info);
  const accountBi = readBusinessInfo(targetProfile?.business_info);

  const resolution = mergeSarvamConfig({
    accountBusinessInfo: accountBi,
    platformBusinessInfo: platformBi,
  });

  return NextResponse.json({
    success: true,
    targetUserId,
    targetName: targetProfile?.business_name || targetProfile?.email || null,
    engine: resolveVoiceEngine({ businessInfo: accountBi }),
    resolution: {
      ok: resolution.ok,
      missing: resolution.missing,
      sources: resolution.sources,
      // Enough identity to see *which* agent/line is configured, without any secret.
      agent: resolution.config.appId ? `${resolution.config.appId} · v${resolution.config.appVersion}` : '',
      agentNumber: resolution.config.agentNumber,
      language: resolution.config.language,
      orgId: resolution.config.orgId,
      workspaceId: resolution.config.workspaceId,
      webhook: resolution.config.webhookId ? `config:{resolution.config.webhookId}` : 'inline url (unsigned)',
      signedDeliveries: Boolean(resolution.config.webhookSigningSecret),
    },
    platform: maskedBag(platformBi),
    account: {
      ...maskedBag(accountBi),
      // An account row that leaves a field blank inherits the platform's, which is the normal case.
      inheritsPlatform: true,
    },
    labels: SARVAM_FIELD_LABELS,
    console: SARVAM_CONSOLE,
  });
}

export async function POST(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body.' }, { status: 400 });
  }

  const scope = String(body?.scope || 'platform').toLowerCase();
  if (scope !== 'platform' && scope !== 'account') {
    return NextResponse.json({ error: "scope must be 'platform' or 'account'." }, { status: 400 });
  }

  const targetUserId =
    scope === 'platform'
      ? ctx.caller.id
      : String(body?.impersonate || body?.targetUserId || '').trim() || ctx.caller.id;

  // Which row are we editing, and what is in it now?
  let currentBusinessInfo: unknown = ctx.profile?.business_info;
  if (targetUserId !== ctx.caller.id) {
    try {
      const { data, error } = await ctx.admin
        .from('profiles')
        .select('id, business_info')
        .eq('id', targetUserId)
        .maybeSingle();
      if (error || !data) {
        return NextResponse.json({ error: 'Target account not found.' }, { status: 404 });
      }
      currentBusinessInfo = data.business_info;
    } catch (err: any) {
      return NextResponse.json({ error: err?.message || 'Failed to read target account.' }, { status: 500 });
    }
  }

  const bi = readBusinessInfo(currentBusinessInfo);
  const before = JSON.stringify(bi);

  /** Only overwrite what was actually sent — an empty string clears, `undefined` leaves alone. */
  const setField = (jsonKey: string, value: unknown) => {
    if (value === undefined) return;
    const text = value === null ? '' : String(value).trim();
    if (text) bi[jsonKey] = text;
    else delete bi[jsonKey];
  };

  setField('sarvam_api_key', body?.apiKey);
  setField('sarvam_org_id', body?.orgId);
  setField('sarvam_workspace_id', body?.workspaceId);
  setField('sarvam_app_id', body?.appId);
  setField('sarvam_connection_id', body?.connectionId);
  setField('sarvam_agent_number', body?.agentNumber);
  setField('sarvam_webhook_secret', body?.webhookSecret);

  if (body?.appVersion !== undefined) {
    const version = Number.parseInt(String(body.appVersion), 10);
    if (Number.isFinite(version) && version > 0) bi.sarvam_app_version = version;
    else delete bi.sarvam_app_version;
  }

  if (body?.language !== undefined) {
    const language = normaliseLanguage(body.language);
    if (language) bi.sarvam_language = language;
  }

  if (body?.engine !== undefined) {
    const engine = String(body.engine).toLowerCase();
    if (engine !== 'sarvam' && engine !== 'gemini_live') {
      return NextResponse.json({ error: "engine must be 'sarvam' or 'gemini_live'." }, { status: 400 });
    }
    // Stored on the account that will dial, never on the platform row, so one account can be
    // piloted on Sarvam while every other account stays on Gemini.
    bi.voice_engine = engine;
  }

  if (JSON.stringify(bi) === before) {
    return NextResponse.json({ success: true, changed: false });
  }

  const { error: updErr } = await ctx.admin
    .from('profiles')
    .update({ business_info: JSON.stringify(bi) })
    .eq('id', targetUserId);

  if (updErr) {
    console.error('[SARVAM CONFIG] save failed:', updErr);
    return NextResponse.json({ error: updErr.message }, { status: 500 });
  }

  // The platform row is cached in-process for a minute; drop it so the next dial sees this change.
  invalidatePlatformCache();

  // Report the new state back through the same resolver the dialer uses, so the panel can show
  // "still missing X" the instant the save lands, instead of pretending it is configured.
  const platformBi = targetUserId === ctx.caller.id ? bi : readBusinessInfo(ctx.profile?.business_info);
  const resolution = targetUserId === ctx.caller.id
    ? mergeSarvamConfig({ accountBusinessInfo: {}, platformBusinessInfo: bi })
    : await loadSarvamConfig(ctx.admin, { accountBusinessInfo: bi, platformBusinessInfo: platformBi, forceRefresh: true });

  return NextResponse.json({
    success: true,
    changed: true,
    scope,
    targetUserId,
    engine: resolveVoiceEngine({ businessInfo: bi }),
    resolution: { ok: resolution.ok, missing: resolution.missing, sources: resolution.sources },
  });
}
