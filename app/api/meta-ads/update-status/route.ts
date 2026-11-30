import { META_GRAPH_URL } from '@/lib/ads/graph-version'
// adrollsai/adrollsai/adrollsai-adrollsai-version3/app/api/meta-ads/update-status/route.ts

import { NextResponse } from 'next/server'
import { createClient } from '@/utils/supabase/server'

const FB_GRAPH_URL = META_GRAPH_URL

export async function POST(request: Request) {
  const supabase = await createClient()
  
  // 1. Auth Check
  const { createClient: createAdminClient } = await import('@supabase/supabase-js');
  const adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { persistSession: false } }
  );
  const { resolveActionCaller, requireApprovalFor } = await import('@/lib/agent/engine/approval-guard');
  const caller = await resolveActionCaller(request, adminClient);
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  
  // A browser session is the owner clicking; a Bearer caller (the agent) must hold a grant.
  // Without this, the route was cookie-only: the agent could not pause a campaign or change a
  // budget even WITH approval, while anything holding a cookie could.
  const approval = await requireApprovalFor(adminClient, caller, 'ad_spend');
  if (!approval.ok) {
    return NextResponse.json(
      { error: approval.reason, approvalRequired: true, actionType: 'ad_spend' },
      { status: 403 },
    );
  }
  const user = { id: caller.userId } as { id: string };

  const url = new URL(request.url)
  const impersonateId = url.searchParams.get('impersonate')

  const { campaignId, newStatus } = await request.json()

  if (!campaignId || !newStatus) {
      return NextResponse.json({ error: 'Missing campaignId or status' }, { status: 400 })
  }

  // 2. Get credentials (supporting impersonation)
  const { data: profile } = await supabase.from('profiles').select('role, facebook_token, agency_id, parent_id').eq('id', user.id).single()
  
  let targetUserId = (profile?.role === 'agent' && (profile?.agency_id || profile?.parent_id)) 
    ? (profile.agency_id || profile.parent_id) 
    : user.id

  if (impersonateId && impersonateId !== user.id) {
      if (['super_admin', 'agency', 'admin', 'agent'].includes(profile?.role || '')) {
          if (profile?.role !== 'super_admin') {
              const isParent = (profile?.agency_id === impersonateId || profile?.parent_id === impersonateId);
              const { data: subAccount } = await supabase
                .from('profiles')
                .select('id')
                .eq('id', impersonateId)
                .eq('agency_id', profile?.agency_id || user.id)
                .single()

              if (isParent || subAccount) {
                  targetUserId = impersonateId
              } else {
                  return NextResponse.json({ error: 'Unauthorized impersonation' }, { status: 403 })
              }
          } else {
              targetUserId = impersonateId
          }
      } else {
          return NextResponse.json({ error: 'Unauthorized impersonation' }, { status: 403 })
      }
  }

  const { data: targetProfile } = await supabase
    .from('profiles')
    .select('facebook_token, agency_id, parent_id')
    .eq('id', targetUserId)
    .single()

  let token = targetProfile?.facebook_token
  if (!token) {
      token = profile?.facebook_token
  }

  if (!token && (profile?.agency_id || profile?.parent_id)) {
      const { data: parentProfile } = await supabase
          .from('profiles')
          .select('facebook_token')
          .eq('id', profile.agency_id || profile.parent_id)
          .single()
      token = parentProfile?.facebook_token
  }

  if (!token) {
    return NextResponse.json({ error: 'No Facebook token found for this account' }, { status: 400 })
  }

  try {
    // 3. Send Update to Meta
    const response = await fetch(`${FB_GRAPH_URL}/${campaignId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            status: newStatus, // 'ACTIVE' or 'PAUSED'
            access_token: token
        })
    });

    const data = await response.json();

    if (data.error) {
        throw new Error(data.error.message);
    }

    return NextResponse.json({ success: true })

  } catch (error: any) {
    console.error("Update Status Error:", error);
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}