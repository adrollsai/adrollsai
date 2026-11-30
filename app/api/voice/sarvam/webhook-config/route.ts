/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Registering (or rotating) the signed webhook Sarvam delivers call results to.
 *
 * WHY THIS EXISTS
 * Setting a raw `url` on a call works, but Sarvam does not sign those deliveries — anyone who finds
 * the endpoint can POST a fabricated "connected" call, and a fabricated call writes a lead, a
 * `call_logs` row and a credit charge. A *stored* webhook config signs every delivery with
 * HMAC-SHA256, which `/api/voice/sarvam/webhook` verifies before writing anything.
 *
 * The signing secret is returned exactly once, by Sarvam, on create. It is stored in the platform
 * `business_info` and never returned to the browser — the panel only learns that it is installed.
 *
 * Rotation inherits the documented constraint: a webhook config referenced by a live campaign or
 * deployment cannot be deleted (HTTP 409). This route therefore UPDATES the URL in place when a
 * config already exists, rather than creating a second one.
 */

import { NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/voice/sarvam/admin';
import { invalidatePlatformCache, loadSarvamConfig, readBusinessInfo, sarvamWebhookUrl } from '@/lib/voice/sarvam/config';
import {
  createWebhookConfig,
  listWebhookConfigs,
  SarvamApiError,
  updateWebhookConfig,
} from '@/lib/voice/sarvam/client';
import { resolveAppUrl } from '@/utils/app-url';

const CONFIG_NAME = 'Nobogent call results';

export async function GET(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  const bi = readBusinessInfo(ctx.profile?.business_info);
  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: bi });

  const base = {
    url: sarvamWebhookUrl(resolveAppUrl()),
    webhookId: String(bi.sarvam_webhook_id || '') || null,
    signingSecretInstalled: Boolean(String(bi.sarvam_webhook_signing_secret || '').trim()),
    signed: Boolean(String(bi.sarvam_webhook_signing_secret || '').trim()),
    name: CONFIG_NAME,
  };

  if (!resolution.ok) {
    return NextResponse.json({ success: false, ...base, configs: [], missing: resolution.missing });
  }

  let configs: any[] = [];
  let error: string | null = null;
  try {
    configs = (await listWebhookConfigs(resolution.config)).map((c) => ({
      webhook_id: c.webhook_id,
      name: c.name,
      url: c.url,
      // Sarvam never returns the secret again — only the create response carries it.
      signed: true,
    }));
  } catch (err: any) {
    error = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'Could not list webhook configs';
  }

  return NextResponse.json({ success: !error, ...base, configs, error });
}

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

  const bi = readBusinessInfo(ctx.profile?.business_info);
  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: bi });
  if (!resolution.ok) {
    return NextResponse.json(
      { error: `Sarvam is not ready — missing ${resolution.missing.join(', ')}.` },
      { status: 400 },
    );
  }

  const url = String(body?.url || sarvamWebhookUrl(resolveAppUrl())).trim();
  if (!/^https:\/\//i.test(url)) {
    return NextResponse.json({ error: 'Sarvam requires an HTTPS webhook URL.' }, { status: 400 });
  }

  const existingId = String(bi.sarvam_webhook_id || '').trim();

  try {
    let webhookId = existingId;
    let signingSecret = '';

    if (existingId) {
      // Keep the same config so every deployment already referencing it follows the new URL, and so
      // the existing signing secret stays valid.
      await updateWebhookConfig(resolution.config, existingId, { name: CONFIG_NAME, url });
    } else {
      const created = await createWebhookConfig(resolution.config, { name: CONFIG_NAME, url });
      webhookId = String(created.webhook_id || '').trim();
      signingSecret = String(created.signing_secret || '').trim();
      if (!webhookId) {
        return NextResponse.json({ error: 'Sarvam created the webhook but returned no id.' }, { status: 400 });
      }
    }

    const nextBi: Record<string, any> = { ...bi, sarvam_webhook_id: webhookId };
    // Only overwrite the secret when Sarvam handed us a fresh one — never blank a working one.
    if (signingSecret) nextBi.sarvam_webhook_signing_secret = signingSecret;

    const { error: updErr } = await ctx.admin
      .from('profiles')
      .update({ business_info: JSON.stringify(nextBi) })
      .eq('id', ctx.caller.id);
    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 500 });
    }
    invalidatePlatformCache();

    return NextResponse.json({
      success: true,
      webhookId,
      url,
      rotated: Boolean(existingId),
      // The secret itself never leaves the server. This flag is what the panel may show.
      signingSecretInstalled: Boolean(signingSecret) || Boolean(bi.sarvam_webhook_signing_secret),
      note: signingSecret
        ? 'Registered. Every delivery from now on is HMAC-signed and verified before it is written.'
        : 'Updated in place. The existing signing secret still applies.',
    });
  } catch (err: any) {
    const message = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'Could not register the webhook';
    const status = (err as SarvamApiError)?.status === 429
      ? 'This workspace already holds the maximum of 5 webhook configs.'
      : message;
    console.error('[SARVAM WEBHOOK CONFIG] failed:', message);
    return NextResponse.json({ error: status }, { status: 400 });
  }
}
