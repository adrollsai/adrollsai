/**
 * A live health check for the Sarvam connection, for the admin panel.
 *
 * Separate from the config route because this one leaves the building: it makes a real call to
 * Sarvam. Keeping the two apart means opening the panel is fast and offline-safe, while the
 * "Test connection" button tells the truth about credentials, workspace and agent.
 */

import { NextResponse } from 'next/server';
import { requirePlatformAdmin, PLATFORM_OWNER_EMAIL } from '@/lib/voice/sarvam/admin';
import { loadSarvamConfig, readBusinessInfo, resolveVoiceEngine } from '@/lib/voice/sarvam/config';
import { listCampaigns, listDeployments, probeSarvam } from '@/lib/voice/sarvam/client';

export async function GET(req: Request) {
  const guard = await requirePlatformAdmin(req);
  if (!guard.ok) return guard.response;
  const { ctx } = guard;

  const url = new URL(req.url);
  const impersonate = url.searchParams.get('impersonate');

  let accountBi: unknown = ctx.profile?.business_info;
  let targetName: string | null = null;
  if (impersonate && impersonate !== 'null' && impersonate !== ctx.caller.id) {
    const { data } = await ctx.admin
      .from('profiles')
      .select('id, business_name, email, business_info')
      .eq('id', impersonate)
      .maybeSingle();
    if (!data) return NextResponse.json({ error: 'Target account not found.' }, { status: 404 });
    accountBi = data.business_info;
    targetName = data.business_name || data.email || null;
  }

  const resolution = await loadSarvamConfig(ctx.admin, { accountBusinessInfo: accountBi });
  const engine = resolveVoiceEngine({ businessInfo: readBusinessInfo(accountBi) });

  if (!resolution.ok) {
    return NextResponse.json({
      success: false,
      configured: false,
      missing: resolution.missing,
      engine,
      message: `Sarvam is not ready — missing ${resolution.missing.join(', ')}.`,
      platformOwnerEmail: PLATFORM_OWNER_EMAIL,
    });
  }

  const probe = await probeSarvam(resolution.config);

  // The probe answers "can we authenticate"; these two answer "is there anything in the workspace".
  // Both are cheap and both fail independently, so neither is allowed to sink the response.
  let deployments: { total: number; names: string[] } | null = null;
  let campaigns: number | null = null;
  if (probe.ok) {
    try {
      const res = await listDeployments(resolution.config, { limit: 10 });
      deployments = {
        total: res.total,
        names: res.items.map((d) => String(d.name || d.deployment_id || '')).filter(Boolean).slice(0, 10),
      };
    } catch {
      deployments = null;
    }
    try {
      campaigns = (await listCampaigns(resolution.config, { limit: 5 })).length;
    } catch {
      campaigns = null;
    }
  }

  return NextResponse.json({
    success: true,
    configured: true,
    authenticated: probe.ok,
    engine,
    targetName,
    agent: `${resolution.config.appId} · v${resolution.config.appVersion}`,
    agentNumber: resolution.config.agentNumber,
    connectionId: resolution.config.connectionId,
    language: resolution.config.language,
    orgId: resolution.config.orgId,
    workspaceId: resolution.config.workspaceId,
    sources: resolution.sources,
    deployments,
    campaigns,
    error: probe.ok ? null : probe.error,
    errorDetail: probe.ok ? null : probe.detail ?? null,
    status: probe.ok ? 200 : probe.status ?? 0,
    hint: probe.ok
      ? null
      : probe.status === 401
        ? 'Sarvam answers 401 both for a bad key AND for an unknown org/workspace id — check the IDs before rotating the key.'
        : (probe.detail || probe.error || null),
  });
}
