import { META_GRAPH_URL } from '@/lib/ads/graph-version'
import { NextResponse } from 'next/server'
import { createClient } from '@/utils/supabase/server'

export async function POST(request: Request) {
    try {
        /**
         * AUTHENTICATE AND AUTHORISE BEFORE READING THE BODY.
         *
         * This used to parse the JSON and validate `adAccountId` first, so an unauthenticated caller
         * got a 400 describing the required fields back — a free schema hint — and the gate only ran
         * afterwards. No action was reachable either way, but the order is wrong on principle: decide
         * who is calling before you do anything with what they sent.
         */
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
        const approval = await requireApprovalFor(adminClient, caller, 'ad_spend');
        if (!approval.ok) {
            return NextResponse.json(
                { error: approval.reason, approvalRequired: true, actionType: 'ad_spend' },
                { status: 403 },
            );
        }
        const user = { id: caller.userId } as { id: string };

        const body = await request.json()
        const { adAccountId, pixelName, impersonateId } = body

        if (!adAccountId) {
            return NextResponse.json({ error: 'adAccountId is required' }, { status: 400 })
        }

        const supabase = await createClient()

        const { data: profile } = await supabase.from('profiles').select('role, facebook_token, agency_id, parent_id').eq('id', user.id).single()
        
        let targetUserId = (profile?.role === 'agent' && (profile?.agency_id || profile?.parent_id)) 
          ? (profile.agency_id || profile.parent_id) 
          : user.id

        if (impersonateId) {
            if (['super_admin', 'agency', 'admin'].includes(profile?.role || '')) {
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

        if (!token) return NextResponse.json({ error: 'No Facebook access token found for target user' }, { status: 400 })

        // 1. Create Pixel on Meta Graph API
        const name = pixelName || 'AdRolls Auto-Generated Pixel'
        const metaRes = await fetch(`${META_GRAPH_URL}/${adAccountId}/adspixels`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                name,
                access_token: token
            })
        })

        const metaData = await metaRes.json()

        if (metaData.error) {
            console.error("[create-pixel API] Meta Graph API error:", metaData.error)
            
            // Gracefully handle "pixel already exists" error by fetching and using the existing pixel
            if (metaData.error.code === 6200 || (metaData.error.message && metaData.error.message.includes('already exists'))) {
                console.log("[create-pixel API] Pixel already exists. Attempting to fetch existing pixels...")
                try {
                    const fetchRes = await fetch(`${META_GRAPH_URL}/${adAccountId}/adspixels?fields=id,name&access_token=${token}`)
                    const fetchData = await fetchRes.json()
                    
                    if (fetchData.data && fetchData.data.length > 0) {
                        const existingPixelId = fetchData.data[0].id
                        console.log(`[create-pixel API] Found existing pixel: ${existingPixelId}. Associating with user profile...`)
                        
                        const { error: updateError } = await supabase
                            .from('profiles')
                            .update({ pixel_id: existingPixelId })
                            .eq('id', targetUserId)

                        if (updateError) {
                            console.error("[create-pixel API] Supabase update error:", updateError)
                            return NextResponse.json({ error: 'Failed to update user profile with existing Pixel ID' }, { status: 500 })
                        }

                        return NextResponse.json({ success: true, pixelId: existingPixelId, note: 'Associated existing pixel' })
                    }
                } catch (fetchErr) {
                    console.error("[create-pixel API] Failed to fetch existing pixels:", fetchErr)
                }
            }
            return NextResponse.json({ error: metaData.error.message || 'Meta API error' }, { status: 400 })
        }

        const newPixelId = metaData.id

        // 2. Save new Pixel ID in target profile database row
        const { error: updateError } = await supabase
            .from('profiles')
            .update({ pixel_id: newPixelId })
            .eq('id', targetUserId)

        if (updateError) {
            console.error("[create-pixel API] Supabase update error:", updateError)
            return NextResponse.json({ error: 'Failed to update user profile with new Pixel ID' }, { status: 500 })
        }

        return NextResponse.json({ success: true, pixelId: newPixelId })
    } catch (e: any) {
        console.error("[create-pixel API] Unexpected error:", e)
        return NextResponse.json({ error: e.message }, { status: 500 })
    }
}
