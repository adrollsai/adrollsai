import { NextResponse } from 'next/server'
import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';
import { createClient } from '@supabase/supabase-js'
import { sendAdminMultiChannelNotification } from '@/utils/notification-helper'
import { triggerWelcomeDrip, sendInstantFormCatalogMessage } from '@/utils/whatsapp/drips'
import { triggerOutboundCall } from '@/utils/voice-helper'
import { isIndianPhoneNumber } from '@/utils/phone-validation'
import { matchesCampaignRule } from '@/utils/campaign-matcher'
import { ensureMetaPageSubscribed, ensureWabaSubscribed } from '@/utils/meta-subscription'
import { decideReopenOwner } from '@/lib/crm/reopen-owner'

export const dynamic = 'force-dynamic'
export const fetchCache = 'force-no-store'
export const revalidate = 0
export const maxDuration = 300

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  {
    auth: { persistSession: false },
    global: { fetch: fetch }
  }
)

async function getNextRoundRobinAgent(supabase: any, agentIds: string[]): Promise<string | null> {
  if (!agentIds || agentIds.length === 0) return null;
  if (agentIds.length === 1) return agentIds[0];

  const { data: lastLeads } = await supabase
    .from('leads')
    .select('assigned_to, created_at')
    .in('assigned_to', agentIds)
    .order('created_at', { ascending: false })
    .limit(100);

  const agentLastAssigned: Record<string, number> = agentIds.reduce((acc: any, id: string) => { acc[id] = 0; return acc; }, {});
  if (lastLeads) {
    lastLeads.forEach((l: any) => {
      if (l.assigned_to && agentIds.includes(l.assigned_to) && agentLastAssigned[l.assigned_to] === 0) {
        agentLastAssigned[l.assigned_to] = new Date(l.created_at).getTime();
      }
    });
  }

  let selectedAgent = agentIds[0];
  let oldestTime = Infinity;
  for (const agentId of agentIds) {
    const time = agentLastAssigned[agentId];
    if (time === 0) return agentId;
    if (time < oldestTime) {
      oldestTime = time;
      selectedAgent = agentId;
    }
  }
  return selectedAgent;
}

export async function GET(request: Request) {
  return handleSync(request);
}

export async function POST(request: Request) {
  return handleSync(request);
}

async function handleSync(request: Request) {
  const diagnostics: Record<string, any> = {
    timestamp: new Date().toISOString(),
    profilesProcessed: 0,
    formsScanned: 0,
    newLeadsInserted: 0,
    reopenedLeads: 0,
    errors: []
  };

  try {
    const url = new URL(request.url);
    const authHeader = request.headers.get('Authorization');
    const cronSecret = url.searchParams.get('cronSecret') || (authHeader ? authHeader.replace('Bearer ', '') : null);

// FAIL-CLOSED CRON AUTH.
        //
        // This used to be `if (process.env.CRON_SECRET && cronSecret && cronSecret !== process.env.CRON_SECRET)`,
        // which skipped the check entirely when the secret was unset AND when the caller simply carried
        // no Authorization header — so an unauthenticated GET passed even with the secret configured. On a
        // route that debits a card or messages every customer, "skipped" is the whole vulnerability.
        //
        // `cronAuthGuard` answers 503 when nothing is configured, 401 when the secret is missing or wrong,
        // and accepts both CRON_SECRET and CRON_SECRET_NEXT so a rotation does not 401 every cron job.
        {
            const denied = cronAuthGuard(request);
            if (denied) return denied as unknown as Response;
        }

    // 1. Fetch all active profiles with connected Meta Pages
    const { data: profiles, error: profileErr } = await supabaseAdmin
      .from('profiles')
      .select('id, email, business_name, selected_page_id, selected_page_token, facebook_token, ad_account_id, enable_distribution, auto_call_new_leads, agency_id, parent_id, business_info, whatsapp_waba_id, whatsapp_access_token')
      .or('and(selected_page_id.not.is.null,selected_page_token.not.is.null),business_info.ilike.%selected_pages%');

    if (profileErr || !profiles || profiles.length === 0) {
      return NextResponse.json({ success: true, message: 'No profiles with connected pages found', diagnostics });
    }

    diagnostics.profilesProcessed = profiles.length;

    // Process profiles in parallel batches of 5
    const BATCH_SIZE = 5;
    for (let i = 0; i < profiles.length; i += BATCH_SIZE) {
      const batch = profiles.slice(i, i + BATCH_SIZE);
      await Promise.allSettled(batch.map(async (profile) => {
        // Sync ALL pages explicitly connected to this profile (primary selected_page_id + secondary selected_pages in business_info)
        const pagesMap = new Map<string, string>();
        if (profile.selected_page_id && (profile.selected_page_token || profile.facebook_token)) {
          pagesMap.set(String(profile.selected_page_id), profile.selected_page_token || profile.facebook_token);
        }

        try {
          const bInfo = typeof profile.business_info === 'string' ? JSON.parse(profile.business_info) : (profile.business_info || {});
          if (Array.isArray(bInfo.selected_pages)) {
            for (const sp of bInfo.selected_pages) {
              if (sp.id && (sp.access_token || profile.facebook_token)) {
                pagesMap.set(String(sp.id), sp.access_token || profile.facebook_token);
              }
            }
          }
        } catch (e) {}

        if (pagesMap.size === 0) return;

        // Auto-heal page webhook subscription on Meta with token refresh
        await ensureMetaPageSubscribed(supabaseAdmin, profile).catch(() => {});

        // Auto-heal WABA webhook subscription on Meta
        if (profile.whatsapp_waba_id) {
          await ensureWabaSubscribed(profile.whatsapp_waba_id, profile.whatsapp_access_token).catch(() => {});
        }

        try {
          // 1. Fetch Leadgen Forms across ALL user pages with full pagination
          const formsList: any[] = [];
          for (const [pId, pToken] of pagesMap.entries()) {
            let formsUrl: string | null = `https://graph.facebook.com/v20.0/${pId}/leadgen_forms?fields=id,name,status,created_time&limit=100&access_token=${pToken}`;
            while (formsUrl && formsList.length < 500) {
              try {
                const formsRes: any = await fetch(formsUrl, { signal: AbortSignal.timeout(8000) });
                if (!formsRes.ok) break;
                const formsData: any = await formsRes.json();
                if (formsData.data && formsData.data.length > 0) {
                  formsList.push(...formsData.data.map((f: any) => ({ ...f, _pageToken: pToken })));
                }
                formsUrl = formsData.paging?.next || null;
              } catch (e) {
                break;
              }
            }
          }

          diagnostics.formsScanned += formsList.length;
          const allowedFormIds = new Set<string>(formsList.map((f: any) => String(f.id)));

          // 2. Fetch Automations, Group Distribution Rules, and DB Campaigns for this profile
          const targetOwnerIds = [profile.id, profile.agency_id, profile.parent_id].filter(Boolean);
          const [{ data: groupAutomations }, { data: campAutomations }, { data: userProps }, { data: dbUserCampaigns }] = await Promise.all([
            supabaseAdmin.from('automations').select('*').in('user_id', targetOwnerIds).like('title', 'Group-Distribution:%').eq('is_active', true),
            supabaseAdmin.from('automations').select('*').in('user_id', targetOwnerIds).like('title', 'Campaign-Assignment:%').eq('is_active', true),
            supabaseAdmin.from('properties').select('id, title, image_url, images').in('user_id', targetOwnerIds),
            supabaseAdmin.from('campaigns').select('id, name').in('user_id', targetOwnerIds)
          ]);

          const idToName: Record<string, string> = {};
          const nameToId: Record<string, string> = {};
          dbUserCampaigns?.forEach((c: any) => {
            if (c.id && c.name) {
              idToName[c.id] = c.name;
              nameToId[c.name] = c.id;
            }
          });
          const campaignsMap = { idToName, nameToId };

          // Fetch workspace member IDs for deduplication
          const { data: workspaceMembers } = await supabaseAdmin
            .from('profiles')
            .select('id')
            .or(`parent_id.eq.${profile.id},agency_id.eq.${profile.id},id.eq.${profile.id}`);
          const workspaceTeamIds = Array.from(new Set((workspaceMembers || []).map((p: any) => p.id)));
          if (workspaceTeamIds.length === 0) workspaceTeamIds.push(profile.id);

          // 4. Also collect any active ads directly from Ad Account if available (STRICTLY scoped to profile's connected pages)
          const activeAdForms = new Set<string>();
          if (profile.ad_account_id && profile.facebook_token && pagesMap.size > 0) {
            try {
              const adRes = await fetch(`https://graph.facebook.com/v20.0/${profile.ad_account_id}/ads?fields=id,name,status,effective_status,campaign_id,campaign{id,name},creative{object_story_spec,effective_object_story_id}&effective_status=['ACTIVE']&limit=50&access_token=${profile.facebook_token}`, {
                signal: AbortSignal.timeout(6000)
              });
              if (adRes.ok) {
                const adData = await adRes.json();
                if (adData.data) {
                  // Direct fetch for leads from active ads
                  for (const ad of adData.data) {
                    // STRICT ISOLATION GUARD: Verify ad belongs to one of the profile's connected Pages
                    const spec = ad.creative?.object_story_spec;
                    const adPageId = spec?.page_id || 
                      (ad.creative?.effective_object_story_id ? ad.creative.effective_object_story_id.split('_')[0] : null);

                    if (adPageId && !pagesMap.has(String(adPageId))) {
                      console.log(`[Meta Leads Sync Security] Skipping ad ${ad.id} (${ad.name}): Ad page (${adPageId}) does not match any profile connected page`);
                      continue;
                    }

                    try {
                      const adLeadsRes = await fetch(`https://graph.facebook.com/v20.0/${ad.id}/leads?fields=id,created_time,field_data,form_id,ad_id,ad_name,campaign_id,campaign_name&limit=25&access_token=${profile.facebook_token}`, {
                        signal: AbortSignal.timeout(6000)
                      });
                      if (adLeadsRes.ok) {
                        const adLeadsData = await adLeadsRes.json();
                        if (adLeadsData.data && adLeadsData.data.length > 0) {
                          await processFbLeadsBatch(adLeadsData.data, ad.name, ad.campaign?.name || '', ad.campaign_id || ad.campaign?.id || null);
                        }
                      }
                    } catch (e) {}
                  }
                }
              }
            } catch (adErr) {}
          }

          // 5. Helper to process any batch of Meta leads
          async function processFbLeadsBatch(fbLeads: any[], fallbackFormOrAdName: string, fallbackCampName = '', fallbackCampId: string | null = null, formIdParam?: string) {
            if (!fbLeads || fbLeads.length === 0) return;

            // Batch check which leads already exist in DB by facebook_lead_id
            const leadIds = fbLeads.map((l: any) => l.id).filter(Boolean);
            const { data: existingRecords } = await supabaseAdmin
              .from('leads')
              .select('facebook_lead_id')
              .in('facebook_lead_id', leadIds);
            const existingLeadIdSet = new Set(existingRecords?.map((r: any) => r.facebook_lead_id) || []);

            for (const fbLead of fbLeads) {
              const leadgenId = fbLead.id;
              if (!leadgenId) continue;

              // STRICT TENANT ISOLATION GUARD: Verify that this lead form belongs to this profile's selected Page
              const effectiveFormId = formIdParam || fbLead.form_id;
              if (effectiveFormId && allowedFormIds.size > 0 && !allowedFormIds.has(String(effectiveFormId))) {
                console.warn(`[Meta Leads Sync Security] BLOCKED foreign lead ${leadgenId} from form ${effectiveFormId} which does not belong to profile ${profile.id} (Page: ${profile.selected_page_id})`);
                continue;
              }

              // Check if already in DB by facebook_lead_id
              if (existingLeadIdSet.has(leadgenId)) {
                continue; // Already processed
              }

              // Extract Name, Phone, Email, Custom Fields
              let name = '', phone = '', email = '', city = '';
              const customFields: Record<string, any> = {};
              let firstName = '', lastName = '';

              fbLead.field_data?.forEach((field: any) => {
                if (!field.name || !field.values || field.values.length === 0) return;
                const fieldName = field.name.toLowerCase().trim();
                const fieldValue = (typeof field.values[0] === 'string' ? field.values[0] : String(field.values[0] || '')).trim();
                if (!fieldValue) return;

                if (
                  fieldName.includes('full_name') || 
                  fieldName.includes('fullname') || 
                  fieldName === 'name' || 
                  fieldName.includes('your_name') || 
                  fieldName.includes('your name') ||
                  fieldName.includes('customer_name') ||
                  fieldName.includes('prospect_name') ||
                  fieldName.includes('user_name') ||
                  fieldName.includes('client_name')
                ) {
                  name = fieldValue;
                } else if (
                  fieldName.includes('first_name') || 
                  fieldName.includes('firstname') || 
                  fieldName.includes('first name') || 
                  fieldName === 'fname'
                ) {
                  firstName = fieldValue;
                } else if (
                  fieldName.includes('last_name') || 
                  fieldName.includes('lastname') || 
                  fieldName.includes('last name') || 
                  fieldName === 'lname'
                ) {
                  lastName = fieldValue;
                } else if (fieldName.includes('email') || fieldName.includes('e-mail')) {
                  email = fieldValue;
                } else if (
                  (fieldName.includes('phone') || 
                  fieldName.includes('mobile') || 
                  fieldName.includes('contact') || 
                  fieldName.includes('whatsapp') || 
                  fieldName.includes('tel')) &&
                  !fieldName.includes('verified')
                ) {
                  phone = fieldValue;
                } else if (fieldName === 'city') {
                  city = fieldValue;
                } else {
                  customFields[field.name] = fieldValue;
                }
              });

              if ((!name || name.toLowerCase() === 'unknown' || name.toLowerCase() === 'lead') && (firstName || lastName)) {
                name = `${firstName} ${lastName}`.trim();
              }

              // Check customFields for first_name / full_name
              if (!name || name.toLowerCase() === 'unknown' || name.toLowerCase() === 'lead') {
                const cfFirst = customFields['first_name'] || customFields['firstName'] || customFields['First Name'] || '';
                const cfLast = customFields['last_name'] || customFields['lastName'] || customFields['Last Name'] || '';
                const cfFull = customFields['full_name'] || customFields['fullName'] || customFields['Full Name'] || customFields['name'] || customFields['Name'] || '';
                if (cfFull) {
                  name = cfFull.trim();
                } else if (cfFirst || cfLast) {
                  name = `${cfFirst} ${cfLast}`.trim();
                }
              }

              if (!name || name.toLowerCase() === 'unknown' || name.toLowerCase() === 'lead') {
                if (email) {
                  const emailUser = email.split('@')[0].replace(/[._-]/g, ' ');
                  name = emailUser.charAt(0).toUpperCase() + emailUser.slice(1);
                } else if (phone) {
                  name = `Lead (${phone})`;
                } else {
                  name = `Meta Lead #${leadgenId.slice(-4)}`;
                }
              }

              const formName = fbLead.form_name || fallbackFormOrAdName || 'Meta Form';
              const campaignName = fbLead.campaign_name || fallbackCampName || '';
              const campaignId = fbLead.campaign_id || fallbackCampId || null;
              const adName = fbLead.ad_name || '';
              const adCampaignString = adName ? `${campaignName || formName} / ${adName}` : (campaignName || formName);
              const formId = fbLead.form_id || formIdParam || null;

              // Attribution & Property Matching
              let matchedPropertyId: string | null = null;
              let matchedPropertyTitle = '';
              if (userProps && userProps.length > 0) {
                const searchStr = `${campaignName} ${adCampaignString} ${formName}`.toLowerCase();
                const matched = userProps.find((p: any) => p.title && searchStr.includes(p.title.toLowerCase().trim()));
                if (matched) {
                  matchedPropertyId = matched.id;
                  matchedPropertyTitle = matched.title;
                }
              }

              customFields.meta_ad_origin = {
                ad_id: fbLead.ad_id || '',
                ad_name: adName || formName,
                campaign_id: campaignId || '',
                campaign_name: campaignName || formName,
                headline: matchedPropertyTitle || adCampaignString,
                body: `Submitted via form: ${formName}`,
                image_url: '',
                video_url: '',
                source_url: fbLead.ad_id ? `https://www.facebook.com/ads/library/?id=${fbLead.ad_id}` : 'https://www.facebook.com/ads/library/',
                product_name: matchedPropertyTitle || null,
                product_id: matchedPropertyId || null
              };
              if (city) customFields.city = city;

              // Evaluate Assignment: Group-Distribution First, then Campaign-Assignment, then Round Robin
              let assignedAgentId: string | null = null;

              // 1. Group-Distribution
              if (groupAutomations && groupAutomations.length > 0) {
                for (const aut of groupAutomations) {
                  try {
                    const parsedGroup = JSON.parse(aut.description || '{}');
                    const groupCampaigns: string[] = Array.isArray(parsedGroup.campaigns) ? parsedGroup.campaigns : [];
                    const groupCampaignIds: string[] = Array.isArray(parsedGroup.campaign_ids) ? parsedGroup.campaign_ids : [];
                    const groupFormIds: string[] = Array.isArray(parsedGroup.form_ids) ? parsedGroup.form_ids : [];
                    const groupMembers: any[] = Array.isArray(parsedGroup.members) ? parsedGroup.members : [];
                    const activeMembers = groupMembers.filter((m: any) => m.is_active !== false);

                    if (activeMembers.length > 0 && (groupCampaigns.length > 0 || groupCampaignIds.length > 0 || groupFormIds.length > 0)) {
                      const leadCtx = {
                        campaignId,
                        campaignName,
                        adName,
                        formName,
                        formId,
                        adCampaignString,
                        source: 'Facebook'
                      };

                      // 1. Exact ID match (Highest deterministic priority)
                      const matchesById = (campaignId && groupCampaignIds.includes(String(campaignId))) ||
                                          (formId && groupFormIds.includes(String(formId)));

                      // 2. Fallback to name rule matcher
                      const matchesByRule = groupCampaigns.length > 0 && groupCampaigns.some(gc => matchesCampaignRule(gc, leadCtx, campaignsMap));

                      if (matchesById || matchesByRule) {
                        const weightedPool: any[] = [];
                        activeMembers.forEach(m => {
                          for (let i = 0; i < Math.max(1, m.weight || 1); i++) {
                            weightedPool.push(m);
                          }
                        });

                        let currentIdx = 0;
                        if (parsedGroup.last_assigned_user_id) {
                          const lastIdx = weightedPool.findIndex(m => m.userId === parsedGroup.last_assigned_user_id);
                          if (lastIdx !== -1) {
                            currentIdx = (lastIdx + 1) % weightedPool.length;
                          }
                        }

                        const selectedMember = weightedPool[currentIdx];
                        assignedAgentId = selectedMember.userId;

                        parsedGroup.last_assigned_user_id = selectedMember.userId;
                        parsedGroup.last_assigned_user_name = selectedMember.name;
                        parsedGroup.last_assigned_at = new Date().toISOString();

                        const updatedGroupJson = JSON.stringify(parsedGroup);
                        aut.description = updatedGroupJson;

                        await supabaseAdmin
                          .from('automations')
                          .update({ description: updatedGroupJson })
                          .eq('id', aut.id);

                        break;
                      }
                    }
                  } catch (e) {}
                }
              }

              // 2. Campaign-Assignment Rule
              if (!assignedAgentId && campAutomations && campAutomations.length > 0) {
                const ruleTitle = `Campaign-Assignment: ${adCampaignString}`;
                const ruleTitleCamp = `Campaign-Assignment: ${campaignName}`;
                const ruleTitleForm = `Campaign-Assignment: ${formName}`;
                const matchedAut = campAutomations.find(a => a.title === ruleTitle || a.title === ruleTitleCamp || a.title === ruleTitleForm);
                if (matchedAut) {
                  try {
                    const agentIds = JSON.parse(matchedAut.description || '[]');
                    if (agentIds && agentIds.length > 0) {
                      assignedAgentId = await getNextRoundRobinAgent(supabaseAdmin, agentIds);
                    }
                  } catch (e) {}
                }
              }
              // Check Duplicate Phone Number or Email across entire workspace to Reopen Existing Lead
              let existingLead: any = null;
              const cleanPhoneDigits = phone ? phone.replace(/\D/g, '').slice(-10) : '';
              if (cleanPhoneDigits && cleanPhoneDigits.length >= 7) {
                const { data: existingByPhone } = await supabaseAdmin
                  .from('leads')
                  .select('*')
                  .in('user_id', workspaceTeamIds)
                  .ilike('phone', `%${cleanPhoneDigits}%`)
                  .order('created_at', { ascending: false })
                  .limit(1);

                if (existingByPhone && existingByPhone.length > 0) {
                  existingLead = existingByPhone[0];
                }
              }

              if (!existingLead && email && email.includes('@')) {
                const { data: existingByEmail } = await supabaseAdmin
                  .from('leads')
                  .select('*')
                  .in('user_id', workspaceTeamIds)
                  .ilike('email', email.trim())
                  .order('created_at', { ascending: false })
                  .limit(1);

                if (existingByEmail && existingByEmail.length > 0) {
                  existingLead = existingByEmail[0];
                }
              }

              if (existingLead) {
                let cf = existingLead.custom_fields || {};
                if (typeof cf === 'string') { try { cf = JSON.parse(cf); } catch (e) { cf = {}; } }

                // 1. Gather all previously processed facebook_lead_ids for this lead
                const allFbLeadIds: string[] = Array.isArray(cf.all_facebook_lead_ids)
                  ? cf.all_facebook_lead_ids.map(String)
                  : (existingLead.facebook_lead_id ? [String(existingLead.facebook_lead_id)] : []);

                // 2. Duplicate submission check: if this leadgenId has ALREADY been recorded, skip!
                if (leadgenId && (allFbLeadIds.includes(String(leadgenId)) || String(existingLead.facebook_lead_id) === String(leadgenId))) {
                  continue;
                }

                // 3. Historical Form Submission Guard:
                // Leads filled out on Meta more than 48 hours ago are historical pagination items, NEVER reopen!
                const submissionTime = fbLead.created_time ? new Date(fbLead.created_time).getTime() : Date.now();
                const isHistoricalOldLead = !isNaN(submissionTime) && (Date.now() - submissionTime) > (48 * 3600 * 1000);

                if (isHistoricalOldLead) {
                  const updatedAllIds = Array.from(new Set([...allFbLeadIds, String(leadgenId)]));
                  await supabaseAdmin
                    .from('leads')
                    .update({
                      custom_fields: {
                        ...cf,
                        all_facebook_lead_ids: updatedAllIds
                      }
                    })
                    .eq('id', existingLead.id);
                  continue;
                }

                // 4. Glitch guard: only debounce if the exact same ad/form fires within 60s
                const lastReopenTime = cf.last_reopened_at ? new Date(cf.last_reopened_at).getTime() : 0;
                const currentSourceId = (adCampaignString || formName || campaignId || 'Meta Ad').trim();
                const isExactSameSourceRecent = (cf.last_reopened_source === currentSourceId) && (Date.now() - lastReopenTime < 60 * 1000);

                if (isExactSameSourceRecent) {
                  const updatedAllIds = Array.from(new Set([...allFbLeadIds, String(leadgenId)]));
                  await supabaseAdmin
                    .from('leads')
                    .update({
                      custom_fields: {
                        ...cf,
                        all_facebook_lead_ids: updatedAllIds
                      }
                    })
                    .eq('id', existingLead.id);
                  continue;
                }

                const originalSource = existingLead.ad_name || existingLead.form_name || existingLead.source || 'Initial Meta Ad';
                const previousSources: string[] = Array.isArray(cf.reopened_sources) && cf.reopened_sources.length > 0
                  ? cf.reopened_sources
                  : [originalSource];
                const updatedSources = Array.from(new Set([...previousSources, currentSourceId]));
                const updatedAllIds = Array.from(new Set([...allFbLeadIds, String(leadgenId)]));
                const reopenedCount = (Number(cf.reopened_count) || 0) + 1;

                if (!cf.original_created_at) {
                  cf.original_created_at = existingLead.created_at;
                }

                // Extract custom question answers for timeline
                const submittedAnswersList: string[] = [];
                if (customFields && typeof customFields === 'object') {
                  Object.entries(customFields).forEach(([k, v]) => {
                    if (k !== 'meta_ad_origin' && k !== 'is_instant_form' && k !== 'qualification_completed' && v) {
                      submittedAnswersList.push(`• ${k}: ${v}`);
                    }
                  });
                }

                cf = {
                  ...cf,
                  ...customFields,
                  all_facebook_lead_ids: updatedAllIds,
                  is_instant_form: true,
                  qualification_completed: true,
                  is_reopened: true,
                  reopened_count: reopenedCount,
                  reopened_sources: updatedSources,
                  last_reopened_at: new Date().toISOString(),
                  last_reopened_source: currentSourceId,
                  meta_ad_origin: customFields.meta_ad_origin || cf.meta_ad_origin,
                  pipeline_stage: 'New Lead',
                  status: 'New Lead',
                  lead_status: 'New Lead',
                  client_status: 'New Lead',
                  next_action_date: null,
                  next_action_time: null,
                  next_action_type: null,
                  next_action_remark: null
                };

                const previousStage = existingLead.pipeline_stage || existingLead.status || 'New Lead';
                const isAlreadyBooked = existingLead.pipeline_stage === 'Appointment Booked' || !!existingLead.booked_time;
                const targetStage = isAlreadyBooked ? 'Appointment Booked' : 'New Lead';

                cf.pipeline_stage = targetStage;
                cf.status = targetStage;
                cf.lead_status = targetStage;
                cf.client_status = targetStage;

                const updateLeadData: Record<string, any> = {
                  source: 'Facebook Ads',
                  pipeline_stage: targetStage,
                  status: targetStage,
                  next_followup: isAlreadyBooked ? existingLead.next_followup : null,
                  custom_fields: cf,
                  updated_at: new Date().toISOString(),
                  created_at: isAlreadyBooked ? existingLead.created_at : new Date().toISOString()
                };

                if (leadgenId) {
                  updateLeadData.facebook_lead_id = leadgenId;
                }
                if (adCampaignString) {
                  updateLeadData.ad_name = adCampaignString;
                }
                if (formName) {
                  updateLeadData.form_name = formName;
                }
                if (formId) {
                  updateLeadData.form_id = formId;
                }
                if (campaignId) {
                  updateLeadData.campaign_id = campaignId;
                }
                // Same project keeps its owner; a DIFFERENT project may move — and then the previous
                // history is hidden from the new owner. Shared decision: lib/crm/reopen-owner.ts.
                const reopenDecision = decideReopenOwner({
                  previousOwner: existingLead.assigned_to,
                  candidate: assignedAgentId,
                  previousSource: existingLead.ad_name || existingLead.form_name || null,
                  nextSource: adCampaignString || formName || null,
                });
                if (reopenDecision.owner) {
                  updateLeadData.assigned_to = reopenDecision.owner;
                }
                if (reopenDecision.hidePreviousHistory) {
                  cf.history_visible_from = new Date().toISOString();
                  updateLeadData.custom_fields = cf;
                }

                const { error: updateErr } = await supabaseAdmin
                  .from('leads')
                  .update(updateLeadData)
                  .eq('id', existingLead.id);

                if (updateErr) {
                  console.error('[Meta Leads Sync] DB error updating reopened lead:', updateErr.message);
                  continue;
                }

                let reopenDesc = `The lead was reopened from Meta Ads Sync\nLead Name : ${name || existingLead.name}\nContact no : ${phone || existingLead.phone}\nEmail : ${email || existingLead.email || 'N/A'}\nLead Source : Facebook Ads\nSource Details : ${currentSourceId}\nReopen Count : ${reopenedCount}\nPrevious Stage : ${previousStage}\nCurrent Stage : Fresh (New Lead)`;
                if (submittedAnswersList.length > 0) {
                  reopenDesc += `\n\n📋 New Ad Submission Answers:\n${submittedAnswersList.join('\n')}`;
                }

                // DB schema for lead_history contains: id, lead_id, user_id, action_type, description, created_at
                const { error: histErr } = await supabaseAdmin.from('lead_history').insert({
                  lead_id: existingLead.id,
                  user_id: existingLead.assigned_to || assignedAgentId || existingLead.user_id,
                  action_type: 'REOPENED',
                  description: reopenDesc,
                  created_at: new Date().toISOString()
                });

                if (histErr) {
                  console.error('[Meta Leads Sync] Error inserting reopen timeline record:', histErr);
                }

                // Notifications for reopened lead
                const cleanSource = (adCampaignString || 'Meta Ads').split(' / ')[0];
                sendAdminMultiChannelNotification({
                  ownerUserId: profile.id,
                  title: "🔄 Reopened Facebook Lead!",
                  body: `Lead: ${name || existingLead.name}\nPhone: ${phone || 'N/A'}\nSource: ${cleanSource}`,
                  url: `/dashboard/crm/${existingLead.id}`,
                  type: 'new_lead'
                }).catch(() => {});

                const notifAgent = existingLead.assigned_to || assignedAgentId;
                if (notifAgent && notifAgent !== profile.id) {
                  sendAdminMultiChannelNotification({
                    ownerUserId: notifAgent,
                    title: "🔄 Reopened Lead Assigned to You!",
                    body: `Lead: ${name || existingLead.name}\nPhone: ${phone || 'N/A'}\nSource: ${cleanSource}`,
                    url: `/dashboard/crm/${existingLead.id}`,
                    type: 'new_lead'
                  }).then(() => {}).catch(() => {});
                }

                diagnostics.reopenedLeads++;
                continue;
              }

              // Match corresponding active voice campaign for this user
              let matchedVoiceCampaignId: string | null = null;
              try {
                const { data: vCamps } = await supabaseAdmin
                  .from('voice_campaigns')
                  .select('id, audience_filter')
                  .eq('user_id', profile.id)
                  .eq('status', 'active');
                if (vCamps && vCamps.length > 0) {
                  const matchedVC = vCamps.find((vc: any) => {
                    const mc = vc.audience_filter?.meta_campaigns || [];
                    const mf = vc.audience_filter?.meta_forms || [];
                    return (campaignId && mc.includes(String(campaignId))) ||
                           (formId && mf.includes(String(formId))) ||
                           (matchedPropertyId && vc.audience_filter?.property_id === matchedPropertyId);
                  });
                  if (matchedVC) {
                    matchedVoiceCampaignId = matchedVC.id;
                  } else if (vCamps.length === 1) {
                    matchedVoiceCampaignId = vCamps[0].id;
                  }
                }
              } catch (vcErr) {
                console.warn('[Meta Leads Sync] Error matching voice campaign:', vcErr);
              }

              // Insert New Lead
              const { data: savedLead, error: insertErr } = await supabaseAdmin.from('leads').insert({
                user_id: profile.id,
                name,
                phone,
                email,
                source: 'Facebook Ads',
                facebook_lead_id: leadgenId,
                facebook_created_at: fbLead.created_time,
                form_id: formId,
                form_name: formName,
                custom_fields: { ...(customFields || {}), is_instant_form: true, qualification_completed: true, all_facebook_lead_ids: leadgenId ? [String(leadgenId)] : [] },
                pipeline_stage: 'New Lead',
                status: 'New Lead',
                ad_name: adCampaignString,
                assigned_to: assignedAgentId,
                campaign_id: campaignId,
                voice_campaign_id: matchedVoiceCampaignId,
                property_id: matchedPropertyId || null,
                created_at: fbLead.created_time || new Date().toISOString()
              }).select().single();

              if (insertErr || !savedLead) {
                console.error('[Meta Leads Sync] Lead insert error:', insertErr);
                continue;
              }

              diagnostics.newLeadsInserted++;
              console.log(`[Meta Leads Sync] Inserted new lead: ${name} (${phone}) for user ${profile.business_name} (Assigned: ${assignedAgentId || 'Owner'})`);

              /**
               * A POLLED META LEAD STARTS THE ACCOUNT'S "when a lead comes in" AUTOMATIONS.
               *
               * The webhook and this polling path both create Meta leads, so both must fire the trigger or the
               * behaviour depends on which one won the race. It carries the ad campaign id, which is what a
               * campaign-scoped sequence matches on.
               */
              try {
                const { fireNewLeadFlow } = await import('@/lib/flows/lead-events');
                await fireNewLeadFlow(supabaseAdmin, {
                  userId: profile.id,
                  leadId: savedLead.id,
                  campaignId: campaignId ?? null,
                  source: 'Facebook Ads',
                });
              } catch (flowErr: any) {
                console.error('[Meta Leads Sync] could not start automations for this lead:', flowErr?.message || flowErr);
              }

              // Notifications (non-blocking)
              const cleanSource = (adCampaignString || 'Meta Ads').split(' / ')[0];
              sendAdminMultiChannelNotification({
                ownerUserId: profile.id,
                title: "🎯 New Facebook Lead!",
                body: `Lead: ${name}\nPhone: ${phone || 'N/A'}\nSource: ${cleanSource}`,
                url: `/dashboard/crm/${savedLead.id}`,
                type: 'new_lead'
              }).catch(() => {});

              if (assignedAgentId && assignedAgentId !== profile.id) {
                sendAdminMultiChannelNotification({
                  ownerUserId: assignedAgentId,
                  title: "🎯 Lead Assigned to You!",
                  body: `Lead: ${name}\nPhone: ${phone || 'N/A'}\nSource: ${cleanSource}`,
                  url: `/dashboard/crm/${savedLead.id}`,
                  type: 'lead_assigned'
                }).catch(() => {});
              }

              // Check if Nobogent account (automated WhatsApp templates paused upon request)
              const isNobogentAccount = 
                  profile.id === 'bc63c065-9bcc-4793-bedc-f0960406425b' ||
                  profile.id === '91553adf-20b5-4c4c-9614-6b6f89fd0bfd' ||
                  profile.id === 'b1645a6d-4b73-41ef-a197-8247d0168905' ||
                  (profile.email || '').toLowerCase().includes('nobogent') || 
                  (profile.email || '').toLowerCase() === 'rchopra489@gmail.com' ||
                  (profile.business_name || '').toLowerCase().includes('nobogent');

              // Automated WhatsApp 3-Button Welcome message only (no redundant secondary drips)
              if (!isNobogentAccount && savedLead && phone) {
                const targetCampaignName = matchedPropertyTitle || campaignName || 'our properties';
                sendInstantFormCatalogMessage(
                  supabaseAdmin,
                  savedLead.id,
                  name,
                  phone,
                  profile.id,
                  targetCampaignName
                ).catch(() => {});
              }

              // Auto-calling if enabled (non-blocking)
              if (savedLead && phone && profile.auto_call_new_leads) {
                if (isIndianPhoneNumber(phone)) {
                  triggerOutboundCall(supabaseAdmin, savedLead.id, profile.id, true, matchedVoiceCampaignId || undefined).catch(() => {});
                } else {
                  console.log(`[SYNC META LEADS] Skipping auto AI call for lead ${savedLead.id} (${phone}): Non-Indian phone number.`);
                  supabaseAdmin
                    .from('leads')
                    .update({ voice_call_status: 'skipped_international' })
                    .eq('id', savedLead.id)
                    .then(() => {});
                  // Fire-and-forget. PostgrestFilterBuilder is only a thenable - it has no
                  // .catch() - so errors are swallowed via the onRejected slot of .then().
                  void supabaseAdmin.from('lead_history').insert({
                    lead_id: savedLead.id,
                    user_id: profile.id,
                    action_type: 'REMARK',
                    description: `🚫 Auto AI call skipped: Lead phone number (${phone}) is non-Indian. AI voice calling is restricted to Indian (+91) numbers.`
                  }).then(() => {}, () => {});
                }
              }
            }
          }

          // 6. Iterate through active leadgen forms (newest forms first)
          const formsToScan = formsList
            .filter((f: any) => f.status === 'ACTIVE' || !f.status)
            .sort((a: any, b: any) => new Date(b.created_time || 0).getTime() - new Date(a.created_time || 0).getTime());
          for (const form of formsToScan) {
            const formId = form.id;
            const formName = form.name || 'Meta Form';

            const formToken = form._pageToken || profile.selected_page_token || profile.facebook_token;
            try {
              const leadsRes = await fetch(`https://graph.facebook.com/v20.0/${formId}/leads?fields=id,created_time,field_data,ad_id,ad_name,campaign_id,campaign_name&limit=30&access_token=${formToken}`, {
                signal: AbortSignal.timeout(6000)
              });
              if (!leadsRes.ok) continue;
              const leadsData = await leadsRes.json();
              const fbLeads = leadsData.data || [];
              if (fbLeads.length > 0) {
                await processFbLeadsBatch(fbLeads, formName, '', null, formId);
              }
            } catch (e) {}
          }
        } catch (profErr: any) {
          console.error(`[Meta Leads Sync] Error for profile ${profile.id}:`, profErr);
          diagnostics.errors.push(`Profile ${profile.id}: ${profErr.message || profErr}`);
        }
      }));
    }

    return NextResponse.json({ success: true, diagnostics });
  } catch (error: any) {
    console.error('[Meta Leads Sync Cron] Fatal Error:', error);
    diagnostics.fatalError = error.message;
    return NextResponse.json({ error: error.message, diagnostics }, { status: 500 });
  }
}
