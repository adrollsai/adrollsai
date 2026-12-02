import { META_GRAPH_URL } from '@/lib/ads/graph-version'
import { NextResponse } from 'next/server'
import { requireUser, serviceAdmin } from '@/utils/route-auth'
import { logToFile } from '@/utils/logger'

const FB_GRAPH_URL = META_GRAPH_URL

export async function GET(request: Request) {
  /**
   * WHO IS READING, AND CAN THEY READ AT ALL?
   *
   * This route authenticated from the cookie only, so the native app and the agent — both of
   * which can present nothing but a Bearer token — got a flat 401 on the one call the Ads
   * screen is built on. Measured 2 Dec: the app's ads page rendered empty while all 41
   * campaigns sat on the account, and the agent could not read back a single campaign id.
   *
   * `requireUser` resolves the session cookie first and a verified Bearer token second, so
   * both callers now reach the same code. The profile reads below are scoped by an id that
   * comes from that resolved caller, never from the request, which is why the service client
   * is safe here: it is more privileged, not less scoped.
   */
  const caller = await requireUser(request)

  if (!caller) {
    logToFile("[Campaigns API] Unauthorized - no session cookie and no valid Bearer token");
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const user = { id: caller.id, email: caller.email }
  const supabase = serviceAdmin()

  // 2. Get Credentials & Query Parameters
  const url = new URL(request.url)
  const impersonateId = url.searchParams.get('impersonate')
  const datePreset = url.searchParams.get('date_preset') || 'maximum'
  const since = url.searchParams.get('since')
  const until = url.searchParams.get('until')

  let dateParam = `date_preset=${encodeURIComponent(datePreset)}`
  if (since && until) {
    dateParam = `time_range=${encodeURIComponent(JSON.stringify({ since, until }))}`
  }

  // 1.5 Get User Profile for role/hierarchy
  const { data: profile } = await supabase.from('profiles').select('role, facebook_token, agency_id, parent_id').eq('id', user.id).single()
  
  logToFile(`[Campaigns API] Request by User: ${user.id} (${profile?.role}), Impersonating: ${impersonateId}`);

  let targetUserId = (profile?.role === 'agent' && (profile?.agency_id || profile?.parent_id)) 
    ? (profile.agency_id || profile.parent_id) 
    : user.id

  if (impersonateId && impersonateId !== user.id) {
      // Security Check: Who is allowed to impersonate this ID?
      if (['super_admin', 'agency', 'admin', 'agent'].includes(profile?.role || '')) {
          if (profile?.role !== 'super_admin') {
              // 1. Is it their own agency owner? (For staff)
              const isParent = (profile?.agency_id === impersonateId || profile?.parent_id === impersonateId);
              
              // 2. Is it one of their clients?
              const { data: subAccount } = await supabase
                .from('profiles')
                .select('id')
                .eq('id', impersonateId)
                .eq('agency_id', profile?.agency_id || user.id) // Check if they share the same agency root
                .single()

              if (isParent || subAccount) {
                  targetUserId = impersonateId
              } else {
                  logToFile(`[Campaigns API] 403 Unauthorized impersonation (isParent: ${isParent}, subAccount: ${!!subAccount})`);
                  return NextResponse.json({ error: 'Unauthorized impersonation' }, { status: 403 })
              }
          } else {
              targetUserId = impersonateId
          }
      } else {
          logToFile(`[Campaigns API] 403 Unauthorized impersonation (User role ${profile?.role} not allowed)`);
          return NextResponse.json({ error: 'Unauthorized impersonation' }, { status: 403 })
      }
  }

  logToFile(`[Campaigns API] targetUserId resolved to: ${targetUserId}`);

  const { data: targetProfile } = await supabase
    .from('profiles')
    .select('facebook_token, ad_account_id, agency_id, parent_id')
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

  let adAccountId = targetProfile?.ad_account_id;
  if (!adAccountId && (profile?.agency_id || profile?.parent_id)) {
      const { data: parentProfile } = await supabase
          .from('profiles')
          .select('ad_account_id')
          .eq('id', profile.agency_id || profile.parent_id)
          .single()
      adAccountId = parentProfile?.ad_account_id
  }

  logToFile(`[Campaigns API] Token Exists: ${!!token}, Ad Account: ${adAccountId}`);

  if (!token || !adAccountId) {
    logToFile(`[Campaigns API] Returning empty campaigns - missing token or ad account ID`);
    return NextResponse.json({ campaigns: [] }) // Return empty if not connected
  }

  // Format ad account ID with act_ prefix if needed
  const formattedAdAccountId = adAccountId.startsWith('act_') ? adAccountId : `act_${adAccountId}`;

  try {
    // 3. Fetch Campaigns from Meta including all statuses (IN_PROCESS, PENDING_REVIEW, ACTIVE, PAUSED, etc.)
    const effectiveStatuses = JSON.stringify([
      'ACTIVE',
      'PAUSED',
      'PENDING_REVIEW',
      'DISAPPROVED',
      'PREAPPROVED',
      'PENDING_BILLING_INFO',
      'CAMPAIGN_PAUSED',
      'ARCHIVED',
      'IN_PROCESS',
      'WITH_ISSUES'
    ]);

    let allMetaCampaigns: any[] = [];
    let nextUrl: string | null = `${FB_GRAPH_URL}/${formattedAdAccountId}/campaigns?fields=id,name,status,effective_status,objective,start_time,created_time,daily_budget,lifetime_budget,budget_remaining&effective_status=${encodeURIComponent(effectiveStatuses)}&limit=100&access_token=${token}`;

    let pageCount = 0;
    while (nextUrl && pageCount < 5) {
      try {
        const pageRes: Response = await fetch(nextUrl);
        const pageData: any = await pageRes.json();
        if (pageData.data && Array.isArray(pageData.data)) {
          allMetaCampaigns = allMetaCampaigns.concat(pageData.data);
        }
        nextUrl = pageData.paging?.next || null;
        pageCount++;
      } catch {
        break;
      }
    }

    // Fallback without effective_status filter if zero campaigns found
    if (allMetaCampaigns.length === 0) {
      logToFile(`[Campaigns API] Retrying with generic endpoint`);
      const fallbackUrl = `${FB_GRAPH_URL}/${formattedAdAccountId}/campaigns?fields=id,name,status,effective_status,objective,start_time,created_time,daily_budget,lifetime_budget,budget_remaining&limit=100&access_token=${token}`;
      const fallbackRes = await fetch(fallbackUrl);
      const fallbackData = await fallbackRes.json();
      if (fallbackData.data && Array.isArray(fallbackData.data)) {
        allMetaCampaigns = fallbackData.data;
      }
    }

    // Helper to parse insight metrics
    const parseInsight = (ins: any) => {
      if (!ins?.campaign_id) return null;
      const spend = parseFloat(ins.spend || 0);
      const impressions = parseInt(ins.impressions || 0, 10);
      const clicks = parseInt(ins.clicks || 0, 10);
      const ctr = parseFloat(ins.inline_link_click_ctr || ins.ctr || 0);
      const cpc = parseFloat(ins.cpc || 0);
      const cpm = parseFloat(ins.cpm || 0);

      let resultsCount = 0;
      let resultType: 'leads' | 'conversations' | 'results' = 'results';

      if (Array.isArray(ins.actions)) {
        const waAction = ins.actions.find((a: any) => 
          a.action_type === 'onsite_conversion.messaging_conversation_started_7d' ||
          a.action_type === 'onsite_conversion.total_messaging_connection'
        );
        const leadAction = ins.actions.find((a: any) => 
          a.action_type === 'lead' || 
          a.action_type === 'onsite_conversion.lead_grouped' ||
          a.action_type === 'offsite_complete_registration_add_meta_leads' ||
          a.action_type === 'leadgen.other'
        );

        if (leadAction) {
          resultsCount = parseInt(leadAction.value || 0, 10);
          resultType = 'leads';
        } else if (waAction) {
          resultsCount = parseInt(waAction.value || 0, 10);
          resultType = 'conversations';
        }
      }

      const cpl = resultsCount > 0 ? (spend / resultsCount) : null;

      return {
        spend,
        impressions,
        clicks,
        ctr,
        cpc,
        cpm,
        results: resultsCount,
        cpl,
        resultType
      };
    };

    // Find active campaigns
    const activeCampaignIds = allMetaCampaigns
      .filter((c: any) => (c.effective_status || c.status) === 'ACTIVE')
      .map((c: any) => c.id);

    // Build map of campaign insights by campaign_id
    const campaignInsightsMap = new Map<string, any>();

    // Concurrently fetch:
    // 1. Targeted insights specifically for active campaigns (guarantees active campaigns have live non-zero data)
    // 2. Account-wide insights (paged up to 4 pages to cover all historical campaigns in this date range)
    const activeInsightsPromise = activeCampaignIds.length > 0
      ? fetch(`${FB_GRAPH_URL}/${formattedAdAccountId}/insights?level=campaign&fields=campaign_id,spend,impressions,clicks,actions,ctr,cpc,cpm,inline_link_click_ctr&${dateParam}&filtering=${encodeURIComponent(JSON.stringify([{ field: 'campaign.id', operator: 'IN', value: activeCampaignIds }]))}&limit=50&access_token=${token}`)
          .then(r => r.json())
          .catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] });

    const accountInsightsPromise = (async () => {
      let insightsList: any[] = [];
      let pUrl: string | null = `${FB_GRAPH_URL}/${formattedAdAccountId}/insights?level=campaign&fields=campaign_id,spend,impressions,clicks,actions,ctr,cpc,cpm,inline_link_click_ctr&${dateParam}&limit=100&access_token=${token}`;
      let pCount = 0;
      while (pUrl && pCount < 4) {
        try {
          const r: Response = await fetch(pUrl);
          const d: any = await r.json();
          if (d.data && Array.isArray(d.data)) {
            insightsList = insightsList.concat(d.data);
          }
          pUrl = d.paging?.next || null;
          pCount++;
        } catch {
          break;
        }
      }
      return insightsList;
    })();

    const [activeRes, allInsightsList] = await Promise.all([
      activeInsightsPromise,
      accountInsightsPromise
    ]);

    // 1. Ingest account-wide insights
    if (Array.isArray(allInsightsList)) {
      allInsightsList.forEach((ins: any) => {
        const parsed = parseInsight(ins);
        if (parsed && ins.campaign_id) {
          campaignInsightsMap.set(String(ins.campaign_id), parsed);
        }
      });
    }

    // 2. Overlay targeted active insights (ensuring 100% active campaigns take priority)
    if (activeRes?.data && Array.isArray(activeRes.data)) {
      activeRes.data.forEach((ins: any) => {
        const parsed = parseInsight(ins);
        if (parsed && ins.campaign_id) {
          campaignInsightsMap.set(String(ins.campaign_id), parsed);
        }
      });
    }

    const campaignList = allMetaCampaigns.map((c: any) => {
      const ins = campaignInsightsMap.get(String(c.id)) || {
        spend: 0,
        impressions: 0,
        clicks: 0,
        ctr: 0,
        cpc: 0,
        cpm: 0,
        results: 0,
        cpl: null,
        resultType: 'leads'
      };

      return {
        id: c.id,
        name: c.name || 'Untitled Campaign',
        status: c.effective_status || c.status || 'ACTIVE',
        objective: c.objective || 'OUTCOME_LEADS',
        start_time: c.start_time,
        created_time: c.created_time,
        daily_budget: c.daily_budget ? parseFloat(c.daily_budget) : null,
        lifetime_budget: c.lifetime_budget ? parseFloat(c.lifetime_budget) : null,
        budget_remaining: c.budget_remaining ? parseFloat(c.budget_remaining) : null,
        metrics: ins
      };
    });

    // Sort by created_time descending so newly created campaigns show first
    campaignList.sort((a: any, b: any) => {
      const timeA = new Date(a.created_time || a.start_time || 0).getTime();
      const timeB = new Date(b.created_time || b.start_time || 0).getTime();
      return timeB - timeA;
    });

    logToFile(`[Campaigns API] Successfully fetched ${campaignList.length} campaigns with live metrics`);
    return NextResponse.json({ campaigns: campaignList })

  } catch (error: any) {
    logToFile(`[Campaigns API] Catch block error: ${error.message}`);
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
}