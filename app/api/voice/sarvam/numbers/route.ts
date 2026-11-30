/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Sarvam telephony numbers — the "allot a number" surface.
 *
 * WHAT IS AND IS NOT POSSIBLE, STATED PLAINLY
 *
 * Renting a number is a KYC act: Sarvam requires an Individual/Corporate KYC before a number is
 * provisioned, and their public API has no endpoint for it (their console walks you through it).
 * Nothing here pretends otherwise — `rentAt` deep-links to the page that does it.
 *
 * What we CAN do over the API, and what this route does, is allotment: a number that exists in the
 * workspace is bound to an account's agent by creating an inbound *deployment* for it. Sarvam then
 * answers calls on that number with our agent, and reports each call to our webhook. That is the
 * operational half of "giving a tenant a phone number", and it is the half that has to be scriptable.
 *
 * The numbers we can see are the ones routed through a deployment, because that is the only
 * inventory the public API exposes. `inventorySource` says so, so nobody assumes a rented-but-unrouted
 * number was deleted.
 */

import { NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/voice/sarvam/admin';
import {
  loadSarvamConfig,
  readBusinessInfo,
  webhookTarget,
  SARVAM_CONSOLE,
} from '@/lib/voice/sarvam/config';
import {
  createDeployment,
  deleteDeployment,
  listDeployments,
  SarvamApiError,
  updateDeploymentStatus,
} from '@/lib/voice/sarvam/client';
import { toE164 } from '@/lib/voice/sarvam/payload';
import { resolveAppUrl } from '@/utils/app-url';
import type { SarvamNumberView } from '@/lib/voice/sarvam/types';

/** Which account is being looked at / allotted. Defaults to the caller. */
function targetFrom(req: Request, body?: any): string | null {
  const url = new URL(req.url);
  const fromQuery = url.searchParams.get('impersonate') || url.searchParams.get('tenantId');
  const candidate = fromQuery || body?.tenantId || body?.impersonate || null;
  if (!candidate || candidate === 'null') return null;
  return String(candidate);
}

export async function GET(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  const tenantId = targetFrom(req);
  let tenant: any = null;
  if (tenantId && tenantId !== ctx.caller.id) {
    const { data } = await ctx.admin
      .from('profiles')
      .select('id, business_name, email, business_info')
      .eq('id', tenantId)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: 'Target account not found.' }, { status: 404 });
    tenant = data;
  }

  const accountBi = tenant ? readBusinessInfo(tenant.business_info) : readBusinessInfo(ctx.profile?.business_info);
  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: accountBi });

  const allottedDeploymentId = String(accountBi.sarvam_deployment_id || '').trim() || null;
  const allottedNumber = String(accountBi.sarvam_alotted_number || '').trim() || null;

  const base = {
    configured: resolution.ok,
    missing: resolution.missing,
    language: resolution.config.language,
    connectionId: resolution.config.connectionId,
    agentNumber: resolution.config.agentNumber,
    rentAt: SARVAM_CONSOLE.phoneNumbers,
    inventorySource: 'deployments' as const,
    note:
      'Renting needs KYC and happens in the Sarvam console. Allotment — binding a number to this ' +
      "account's agent — happens here, and every call on that number is posted to this app's webhook.",
    allottedNumber,
    allottedDeploymentId,
    targetName: tenant ? tenant.business_name || tenant.email : null,
  };

  if (!resolution.ok) {
    return NextResponse.json({ success: false, ...base, numbers: [] as SarvamNumberView[] });
  }

  const numbers: SarvamNumberView[] = [];
  let error: string | null = null;
  try {
    const { items } = await listDeployments(resolution.config, { limit: 100 });
    const seen = new Set<string>();
    for (const dep of items) {
      const configs = Array.isArray(dep.connection_configs) ? dep.connection_configs : [];
      for (const conn of configs) {
        const list = Array.isArray(conn?.phone_numbers)
          ? conn.phone_numbers
          : conn?.agent_phone_number
            ? [conn.agent_phone_number]
            : [];
        for (const raw of list) {
          const number = toE164(String(raw));
          if (!number || seen.has(number)) continue;
          seen.add(number);
          numbers.push({
            number,
            connectionId: String(conn?.connection_id || ''),
            deploymentId: String(dep.deployment_id || ''),
            deploymentName: dep.name ? String(dep.name) : null,
            status: dep.status ? String(dep.status) : null,
            direction: dep.channel_direction ? String(dep.channel_direction) : null,
            allottedTo:
              String(dep.deployment_id || '') === String(allottedDeploymentId || '')
                ? base.targetName || 'this account'
                : null,
          });
        }
      }
    }
  } catch (err: any) {
    error = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'Could not list numbers';
  }

  return NextResponse.json({
    success: !error,
    ...base,
    numbers,
    total: numbers.length,
    error,
  });
}

/**
 * Allot a number to an account: create (or reuse) an inbound deployment binding that number to the
 * resolved agent, then record it on the account so the panel and the dialer agree.
 */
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

  const rawNumber = String(body?.number || '').trim();
  if (!rawNumber) return NextResponse.json({ error: 'Which phone number? Pass `number`.' }, { status: 400 });
  const number = toE164(rawNumber);
  if (!/^\+\d{10,15}$/.test(number)) {
    return NextResponse.json({ error: `"${rawNumber}" is not a valid E.164 phone number.` }, { status: 400 });
  }

  const tenantId = targetFrom(req, body) || ctx.caller.id;
  let tenant: any = null;
  if (tenantId !== ctx.caller.id) {
    const { data } = await ctx.admin
      .from('profiles')
      .select('id, business_name, email, business_info')
      .eq('id', tenantId)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: 'Target account not found.' }, { status: 404 });
    tenant = data;
  }

  const accountBi = readBusinessInfo(tenant ? tenant.business_info : ctx.profile?.business_info);
  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: accountBi });
  if (!resolution.ok) {
    return NextResponse.json(
      { error: `Sarvam is not ready — missing ${resolution.missing.join(', ')}.` },
      { status: 400 },
    );
  }

  const connectionId = String(body?.connectionId || resolution.config.connectionId || '').trim();
  if (!connectionId) {
    return NextResponse.json({ error: 'A telephony connection id is required to allot a number.' }, { status: 400 });
  }

  const label = tenant?.business_name || tenant?.email || 'Nobogent';
  const deploymentName = (String(body?.deploymentName || '').trim() || `Nobogent · ${label}`).slice(0, 50);

  try {
    const deployment = await createDeployment(resolution.config, {
      name: deploymentName,
      app_id: resolution.config.appId,
      app_version: resolution.config.appVersion,
      connection_configs: [{ connection_id: connectionId, phone_numbers: [number] }],
      description: `Allotted from the Nobogent app to ${label}`.slice(0, 150),
      webhook_config: {
        // A stored webhook config makes Sarvam SIGN every delivery; an inline URL does not.
        ...webhookTarget(resolution.config, resolveAppUrl()),
        metadata: { tenant_id: tenantId, source: 'nobogent-allotment' },
      },
    });

    const deploymentId = String((deployment as any)?.deployment_id || '').trim();

    // Record it on the account, so "which line does this tenant answer on" is answerable without
    // asking Sarvam, and so releasing it later is a single click.
    const nextBi = {
      ...accountBi,
      sarvam_deployment_id: deploymentId || undefined,
      sarvam_alotted_number: number,
    };
    await ctx.admin
      .from('profiles')
      .update({ business_info: JSON.stringify(nextBi) })
      .eq('id', tenantId);

    return NextResponse.json({
      success: true,
      number,
      connectionId,
      deploymentId,
      deploymentName,
      tenantId,
      live: true,
      note: 'Inbound calls on this number are now answered by the Sarvam agent and reported to this app.',
    });
  } catch (err: any) {
    const message = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'Allotment failed';
    console.error('[SARVAM NUMBERS] allot failed:', message);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

/**
 * Release an allotment.
 *
 * Pauses the deployment first, then deletes it: deleting a live inbound deployment while it is
 * taking calls is the one way to drop a caller mid-sentence. The number itself is NOT released back
 * to Sarvam (that is a billing action in their console) — this only stops us routing it.
 */
export async function DELETE(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  const url = new URL(req.url);
  const tenantId = targetFrom(req) || ctx.caller.id;

  let tenant: any = null;
  if (tenantId !== ctx.caller.id) {
    const { data } = await ctx.admin
      .from('profiles')
      .select('id, business_info')
      .eq('id', tenantId)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: 'Target account not found.' }, { status: 404 });
    tenant = data;
  }
  const accountBi = readBusinessInfo(tenant ? tenant.business_info : ctx.profile?.business_info);

  const deploymentId = String(url.searchParams.get('deploymentId') || accountBi.sarvam_deployment_id || '').trim();
  if (!deploymentId) {
    return NextResponse.json({ error: 'No allotment to release for this account.' }, { status: 400 });
  }

  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: accountBi });
  if (!resolution.ok) {
    return NextResponse.json(
      { error: `Sarvam is not ready — missing ${resolution.missing.join(', ')}.` },
      { status: 400 },
    );
  }

  const warnings: string[] = [];
  try {
    await updateDeploymentStatus(resolution.config, deploymentId, 'paused');
  } catch (err: any) {
    warnings.push(
      `Could not pause the deployment first: ${err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message}`,
    );
  }
  try {
    await deleteDeployment(resolution.config, deploymentId);
  } catch (err: any) {
    const message = err instanceof SarvamApiError ? err.toOperatorMessage() : err?.message || 'delete failed';
    return NextResponse.json({ error: `Could not delete deployment ${deploymentId}: ${message}`, warnings }, { status: 400 });
  }

  const nextBi = { ...accountBi };
  delete nextBi.sarvam_deployment_id;
  delete nextBi.sarvam_alotted_number;
  await ctx.admin
    .from('profiles')
    .update({ business_info: JSON.stringify(nextBi) })
    .eq('id', tenantId);

  return NextResponse.json({
    success: true,
    releasedDeploymentId: deploymentId,
    tenantId,
    warnings,
    note: 'Routing removed. The number itself stays rented in the Sarvam console until it is released there.',
  });
}
