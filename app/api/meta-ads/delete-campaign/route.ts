import { META_GRAPH_URL } from '@/lib/ads/graph-version'
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

const FB_GRAPH_URL = META_GRAPH_URL;

export async function POST(request: Request) {
    try {
        const supabase = await createClient();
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
        const approval = await requireApprovalFor(adminClient, caller, 'delete_data');
        if (!approval.ok) {
          return NextResponse.json(
            { error: approval.reason, approvalRequired: true, actionType: 'delete_data' },
            { status: 403 },
          );
        }
        const user = { id: caller.userId } as { id: string };

        const body = await request.json();
        const { campaignId } = body;
        if (!campaignId) return NextResponse.json({ error: 'Missing Campaign ID' }, { status: 400 });

        const url = new URL(request.url);
        const impersonateId = url.searchParams.get('impersonate');

        const { data: profile } = await supabase.from('profiles').select('role, facebook_token, agency_id, parent_id').eq('id', user.id).single();
        let targetUserId = (profile?.role === 'agent' && (profile?.agency_id || profile?.parent_id)) 
            ? (profile.agency_id || profile.parent_id) 
            : user.id;

        if (impersonateId && ['super_admin', 'agency', 'admin'].includes(profile?.role || '')) {
            if (profile?.role !== 'super_admin') {
                const isParent = (profile?.agency_id === impersonateId || profile?.parent_id === impersonateId);
                const { data: subAccount } = await supabase
                    .from('profiles')
                    .select('id')
                    .eq('id', impersonateId)
                    .eq('agency_id', profile?.agency_id || user.id)
                    .single();

                if (isParent || subAccount) {
                    targetUserId = impersonateId;
                } else {
                    return NextResponse.json({ error: 'Unauthorized impersonation' }, { status: 403 });
                }
            } else {
                targetUserId = impersonateId;
            }
        }

        const { data: targetProfile } = await supabase
            .from('profiles')
            .select('facebook_token')
            .eq('id', targetUserId)
            .single();

        let token = targetProfile?.facebook_token;
        if (!token) {
            token = profile?.facebook_token;
        }

        if (!token && (profile?.agency_id || profile?.parent_id)) {
            const { data: parentProfile } = await supabase
                .from('profiles')
                .select('facebook_token')
                .eq('id', profile.agency_id || profile.parent_id)
                .single();
            token = parentProfile?.facebook_token;
        }

        if (!token) {
            return NextResponse.json({ error: 'Meta Ad Account not fully connected.' }, { status: 400 });
        }

        console.log(`[Delete Campaign] Requesting delete for campaign ${campaignId} under target user ${targetUserId}`);

        const fbUrl = `${FB_GRAPH_URL}/${campaignId}?access_token=${token}`;
        const response = await fetch(fbUrl, { method: 'DELETE' });
        const data = await response.json();

        if (data.error) {
            console.error("[Delete Campaign] Meta API Error:", data.error);
            throw new Error(data.error.message || "Failed to delete campaign on Meta");
        }

        return NextResponse.json({ success: true, message: 'Campaign deleted successfully.' });

    } catch (error: any) {
        console.error("[Delete Campaign] Error:", error.message);
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
