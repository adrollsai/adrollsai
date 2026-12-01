import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { sendPushNotification } from '@/utils/notification-helper'
import { sendCAPIEvent } from '@/utils/external-apis'
import { triggerWelcomeDrip } from '@/utils/whatsapp/drips'
import { triggerOutboundCall } from '@/utils/voice-helper'
import { isIndianPhoneNumber } from '@/utils/phone-validation'
import { matchesCampaignRule } from '@/utils/campaign-matcher'

async function getNextRoundRobinAgent(supabaseAdmin: any, agentIds: string[]) {
    if (!agentIds || agentIds.length === 0) return null;
    if (agentIds.length === 1) return agentIds[0];

    const { data: lastLeads } = await supabaseAdmin
        .from('leads')
        .select('assigned_to, created_at')
        .in('assigned_to', agentIds)
        .order('created_at', { ascending: false })
        .limit(200);
        
    const agentLastAssigned = agentIds.reduce((acc: any, id: string) => { acc[id] = 0; return acc; }, {});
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
        if (time === 0) return agentId; // Never assigned recently, pick immediately
        if (time < oldestTime) {
            oldestTime = time;
            selectedAgent = agentId;
        }
    }
    return selectedAgent;
}

const corsHeaders = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

export async function OPTIONS() {
    return new NextResponse(null, { status: 200, headers: corsHeaders })
}

export async function POST(request: Request) {
    try {
        const body = await request.json()
        const { 
            name, 
            phone, 
            email,
            city, 
            landing_page_id, 
            user_id, 
            slug,
            eventId
        } = body

        if (!name || !phone || !user_id) {
            return NextResponse.json({ error: "Missing required contact details." }, { status: 400, headers: corsHeaders })
        }

        // We use an admin client to bypass RLS so that external landing page submissions
        // are allowed to insert records into public.leads without having an active dashboard auth session.
        const supabaseAdmin = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            process.env.SUPABASE_SERVICE_ROLE_KEY!
        )

        // Parse custom questions answers
        const customFields: Record<string, any> = { city: city || '' }
        
        // Collect any custom_question_X inputs
        Object.keys(body).forEach(key => {
            if (key.startsWith('custom_question_')) {
                customFields[key] = body[key]
            }
        })

        // Fetch owner profile details including email and Meta CAPI credentials
        const { data: ownerProfile } = await supabaseAdmin
            .from('profiles')
            .select('email, facebook_token, selected_page_token, pixel_id, enable_distribution')
            .eq('id', user_id)
            .maybeSingle()

        // ASSIGNMENT LOGIC: Group-Distribution rules
        let assignedAgentId: string | null = null;
        try {
            const { data: groupAutomations } = await supabaseAdmin
                .from('automations')
                .select('*')
                .eq('user_id', user_id)
                .like('title', 'Group-Distribution:%')
                .eq('is_active', true);

            if (groupAutomations && groupAutomations.length > 0) {
                const leadCtx = {
                    source: slug ? `Landing Page - ${slug}` : 'Landing Page',
                    campaignName: slug || 'Landing Page',
                    adName: slug || 'Landing Page',
                    adCampaignString: slug || 'Landing Page'
                };

                for (const aut of groupAutomations) {
                    try {
                        const parsedGroup = JSON.parse(aut.description || '{}');
                        const groupCampaigns: string[] = Array.isArray(parsedGroup.campaigns) ? parsedGroup.campaigns : [];
                        const groupMembers: any[] = Array.isArray(parsedGroup.members) ? parsedGroup.members : [];
                        const activeMembers = groupMembers.filter((m: any) => m.is_active !== false);

                        if (activeMembers.length > 0 && groupCampaigns.length > 0) {
                            const matchesCamp = groupCampaigns.some(gc => matchesCampaignRule(gc, leadCtx));

                            if (matchesCamp) {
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
                    } catch (pErr) {
                        console.error('[Landing Page] Error evaluating group rule:', pErr);
                    }
                }
            }
        } catch (distErr) {
            console.error('[Landing Page] Error evaluating group distribution:', distErr);
        }

        // Fetch custom landing page details
        let customPixelId: string | null = null
        let pagePropertyId: string | null = null
        if (landing_page_id) {
            const { data: pageData } = await supabaseAdmin
                .from('landing_pages')
                .select('pixel_id, property_id')
                .eq('id', landing_page_id)
                .maybeSingle()
            if (pageData) {
                customPixelId = pageData.pixel_id || null
                pagePropertyId = pageData.property_id || null
            }
        }

        // Insert new lead into public.leads
        const { data: newLead, error: insertError } = await supabaseAdmin
            .from('leads')
            .insert({
                name,
                phone,
                email,
                user_id,
                source: slug ? `Landing Page - ${slug}` : 'Landing Page',
                pipeline_stage: 'New',
                custom_fields: customFields,
                status: 'active',
                assigned_to: assignedAgentId,
                budget: body.custom_question_0 || '',
                timeline: body.custom_question_1 || '',
                pixel_id: customPixelId || null,
                property_id: pagePropertyId || null,
                created_at: new Date().toISOString()
            })
            .select()
            .single()

        if (insertError) {
            console.error("❌ Failed to capture landing page lead:", insertError)
            return NextResponse.json({ error: "Failed to submit details. Please try again." }, { status: 500 })
        }

        console.log(`✅ Landing Page Lead Captured: ${newLead.id} for Owner: ${user_id}, Assigned To: ${assignedAgentId}`)

        /**
         * A LEAD ARRIVING IS THE EVENT EVERY "when a lead comes in" AUTOMATION LISTENS FOR.
         *
         * Nothing fired it before this line, so a landing page — the most common way a lead arrives — started
         * no automation at all. Fire-and-forget: a broken automation must never fail a form submission.
         * `source` carries the page's own slug ("Landing Page - diwali-webinar"), which is the campaign
         * identity a form lead has.
         */
        try {
            const { fireNewLeadFlow } = await import('@/lib/flows/lead-events')
            await fireNewLeadFlow(supabaseAdmin, {
                userId: user_id,
                leadId: newLead.id,
                source: newLead.source || null,
            })
        } catch (flowErr: any) {
            console.error('[Lead API] could not start automations for this lead:', flowErr?.message || flowErr)
        }

        // Dispatch email notification to owner and assigned agent connected emails
        try {
            const recipientEmails: string[] = [];
            if (ownerProfile?.email) {
                recipientEmails.push(ownerProfile.email);
            }
            
            if (assignedAgentId) {
                const { data: agentProfile } = await supabaseAdmin
                    .from('profiles')
                    .select('email')
                    .eq('id', assignedAgentId)
                    .maybeSingle();
                
                if (agentProfile?.email && !recipientEmails.includes(agentProfile.email)) {
                    recipientEmails.push(agentProfile.email);
                }
            }

            // Routine raw landing page lead emails suppressed (Email notifications limited to high-priority events: Meeting Booked, Connect with Expert)
            console.log(`[Lead API] Raw landing page lead email skipped for ${name} (${recipientEmails.join(', ')}). Email notifications restricted to high-priority events.`);
        } catch (emailErr) {
            console.error("[Lead API] Failed to send lead notification emails:", emailErr);
        }

        // Trigger Conversions API (CAPI) Lead Event
        const pixelId = customPixelId || ownerProfile?.pixel_id
        const accessToken = ownerProfile?.facebook_token || ownerProfile?.selected_page_token
        if (pixelId && accessToken) {
            const clientIp = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 
                             request.headers.get('x-real-ip') || 
                             '127.0.0.1';
            const clientUa = request.headers.get('user-agent') || '';
            const sourceUrl = request.headers.get('referer') || '';
            
            const nameParts = (name || '').trim().split(/\s+/);
            const firstName = nameParts[0] || '';
            const lastName = nameParts.slice(1).join(' ') || '';

            console.log(`[CAPI Lead] Dispatching standard Lead event to Meta CAPI for Pixel: ${pixelId}`)
            sendCAPIEvent(
                accessToken,
                pixelId,
                'Lead',
                {
                    phone: phone,
                    firstName: firstName,
                    lastName: lastName,
                    externalId: newLead.id
                },
                0,
                clientIp,
                clientUa,
                sourceUrl,
                eventId
            ).catch(err => {
                console.error("[CAPI Lead] Failed to send CAPI Lead event:", err)
            })
        }

        // Trigger CRM round-robin or staff notifications directly via the native helper
        try {
            const notifUser = assignedAgentId || user_id
            const notifTitle = assignedAgentId ? "🔥 New Lead Assigned!" : "🔥 New Landing Page Lead!"
            const notifBody = `${name} • ${phone} • ${city || 'No City'}`
            await sendPushNotification(
                notifUser,
                notifTitle,
                notifBody,
                `/dashboard/crm/${newLead.id}`
            )
        } catch (notifErr: any) {
            console.error("[Lander Lead API] Failed to send push notification:", notifErr)
        }

        // Trigger welcome drip campaign in background
        if (newLead && phone) {
            triggerWelcomeDrip(supabaseAdmin, newLead.id, name, phone, user_id, newLead.source || 'All').catch(err => {
                console.error('[DRIP TRIGGER] Exception triggering welcome flow:', err)
            })

            // Trigger automated Voice Dialing if enabled
            try {
                const { data: profile } = await supabaseAdmin
                    .from('profiles')
                    .select('auto_call_new_leads')
                    .eq('id', user_id)
                    .single()
                
                if (profile?.auto_call_new_leads) {
                    if (isIndianPhoneNumber(newLead.phone)) {
                        await triggerOutboundCall(supabaseAdmin, newLead.id, user_id, true)
                    } else {
                        console.log(`[LANDER AUTO CALL] Skipping auto AI call for lead ${newLead.id} (${newLead.phone}): Non-Indian phone number.`)
                        await supabaseAdmin
                            .from('leads')
                            .update({ voice_call_status: 'skipped_international' })
                            .eq('id', newLead.id)
                    }
                }
            } catch (err: any) {
                console.error('[AUTO CALL] Auto voice call trigger failed:', err.message || err)
            }
        }

        return NextResponse.json({ 
            success: true, 
            leadId: newLead.id 
        }, { headers: corsHeaders })

    } catch (error: any) {
        console.error("Lander Lead API Error:", error)
        return NextResponse.json({ error: error.message || "Internal Server Error" }, { status: 500, headers: corsHeaders })
    }

}
