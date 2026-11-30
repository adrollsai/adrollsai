import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { warmupVoiceBridge } from '@/utils/voice-helper'
import { resolveAppUrl, resolveVoiceBridgeUrl } from '@/utils/app-url'

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
)

export async function GET(req: Request) {
    return handleRequest(req)
}

export async function POST(req: Request) {
    return handleRequest(req)
}

async function handleRequest(req: Request) {
    try {
        const { searchParams } = new URL(req.url)
        let leadId = searchParams.get('leadId')
        let profileId = searchParams.get('profileId')
        const campaignId = searchParams.get('campaignId')

        let fromNumber = ''
        let toNumber = ''
        let callUuid = ''
        /**
         * THE NUMBER THE CALLER ACTUALLY DIALLED, before the business forwarded it.
         *
         * A forwarded call carries two: the line it landed on (To, our shared inbound DID) and the
         * business's own published number, which is the only thing that says WHICH business is being
         * called. Each carrier puts it in a different field, so all of them are read.
         */
        let originalDialed = ''

        try {
            const contentType = req.headers.get('content-type') || ''
            if (contentType.includes('application/json')) {
                const json = await req.json().catch(() => ({}))
                fromNumber = json.From || json.from || ''
                toNumber = json.To || json.to || ''
                callUuid = json.CallUUID || json.call_uuid || json.callUuid || ''
                originalDialed = json.Diversion || json.diversion || json.Parent || json.parent || json.OriginalTo || json.original_to || json.Called || json.called || ''
            } else if (contentType.includes('application/x-www-form-urlencoded') || contentType.includes('multipart/form-data')) {
                const formData = await req.formData().catch(() => null)
                if (formData) {
                    fromNumber = (formData.get('From') as string) || (formData.get('from') as string) || ''
                    toNumber = (formData.get('To') as string) || (formData.get('to') as string) || ''
                    callUuid = (formData.get('CallUUID') as string) || (formData.get('call_uuid') as string) || (formData.get('callUuid') as string) || ''
                    originalDialed = (formData.get('Diversion') as string) || (formData.get('diversion') as string)
                        || (formData.get('Parent') as string) || (formData.get('parent') as string)
                        || (formData.get('OriginalTo') as string) || (formData.get('original_to') as string)
                        || (formData.get('Called') as string) || (formData.get('called') as string) || ''
                }
            } else {
                const rawText = await req.text().catch(() => '')
                try {
                    const json = JSON.parse(rawText)
                    fromNumber = json.From || json.from || ''
                    toNumber = json.To || json.to || ''
                    callUuid = json.CallUUID || json.call_uuid || json.callUuid || ''
                    originalDialed = json.Diversion || json.diversion || json.Parent || json.parent || json.OriginalTo || json.original_to || json.Called || json.called || ''
                } catch {
                    const params = new URLSearchParams(rawText)
                    fromNumber = params.get('From') || params.get('from') || ''
                    toNumber = params.get('To') || params.get('to') || ''
                    originalDialed = params.get('Diversion') || params.get('Parent')
                        || params.get('OriginalTo') || params.get('Called') || ''
                    callUuid = params.get('CallUUID') || params.get('call_uuid') || params.get('callUuid') || ''
                }
            }
        } catch {
            // URL searchParams fallback
        }

        if (!callUuid) callUuid = searchParams.get('CallUUID') || searchParams.get('call_uuid') || searchParams.get('callUuid') || ''
        if (!fromNumber) fromNumber = searchParams.get('From') || searchParams.get('from') || ''
        if (!toNumber) toNumber = searchParams.get('To') || searchParams.get('to') || ''

        console.log(`[VOBIZ XML] Answer callback received. leadId: ${leadId}, profileId: ${profileId}, campaignId: ${campaignId}, CallUUID: ${callUuid}`)
        // Log the carrier's own view of the call. Without these two values an inbound call that
        // never resolves is indistinguishable from one that never arrived, and the caller only ever
        // hears a tone.
        console.log(`[VOBIZ XML] Raw carrier fields: From=${JSON.stringify(fromNumber)} To=${JSON.stringify(toNumber)} CallUUID=${JSON.stringify(callUuid)}`)

        let isInbound = false
        // INBOUND LINE FIRST: does this dialled number belong to a configured receptionist?
        //
        // A forwarded call carries no leadId and no campaign, so the old path guessed the tenant by
        // matching the DIALED number against profiles.voice_twilio_number and then fell back to
        // "whichever super-admin comes first" - a forwarded call could be answered as the wrong
        // business, with no script behind it. A configured inbound line now resolves to its owner
        // before any guessing, and brings its greeting, voice, language and script with it.
        let receptionistCampaignId: string | null = null
        let receptionistVoice: string | null = null
        if (!profileId && toNumber) {
            try {
                const { resolveDidOwner, ensureInboundCampaign, recordInboundHit } = await import('@/lib/inbound/receptionist')
                const owner = await resolveDidOwner(supabaseAdmin, toNumber, {
                    originalDialed,
                    ...(process.env.INBOUND_SHARED_DID ? { sharedDid: process.env.INBOUND_SHARED_DID } : {}),
                })
                if (!owner && (originalDialed || toNumber)) {
                    // An unattributable call leaves no other evidence: the caller just hears an error
                    // tone. Log both numbers so "who did this call belong to" is answerable.
                    console.warn('[inbound] unattributed call: to=' + toNumber + ' original=' + originalDialed)
                }
                if (owner) {
                    profileId = owner.userId
                    receptionistVoice = owner.config.voiceName || null
                    isInbound = true
                    // Use the campaign we already prepared. Re-deriving it here meant four more
                    // database round-trips before the carrier got its XML, and a carrier that does
                    // not get an answer URL in time plays an error tone - which is what "that number
                    // is wrong" sounds like from the caller's side. The refresh still happens, but
                    // AFTER the answer has been sent.
                    receptionistCampaignId = owner.config.campaignId || null
                    console.log(
                        `[VOBIZ XML] Inbound line ${toNumber} -> business ${owner.userId} ` +
                        `(voice ${receptionistVoice}, campaign ${receptionistCampaignId})`
                    )

                    if (typeof (req as any).waitUntil !== 'function') {
                        // Best effort, non-blocking: keep the spoken script in step with the owner's
                        // latest edit without ever delaying this call.
                        const refresh = async () => {
                            try {
                                await recordInboundHit(supabaseAdmin, owner.userId, {
                                    from: fromNumber,
                                    to: toNumber,
                                    callUuid,
                                })
                                const { data: prof } = await supabaseAdmin
                                    .from('profiles')
                                    .select('business_name, industry')
                                    .eq('id', owner.userId)
                                    .maybeSingle()
                                await ensureInboundCampaign(supabaseAdmin, owner.userId, owner.config, {
                                    businessName: prof?.business_name,
                                    industry: prof?.industry,
                                })
                            } catch (rErr: any) {
                                console.warn('[VOBIZ XML] Receptionist campaign refresh skipped:', rErr?.message)
                            }
                        }
                        try {
                            const { after } = await import('next/server')
                            after(refresh)
                        } catch {
                            void refresh()
                        }
                    }
                }
            } catch (e: any) {
                console.warn('[VOBIZ XML] Inbound line lookup failed, falling back to the old path:', e?.message)
            }
        }

        // If inbound call without leadId, resolve by phone
        if (!profileId && toNumber) {
            isInbound = true
            const cleanTo = toNumber.replace(/\D/g, '')
            const { data: matchProfile } = await supabaseAdmin
                .from('profiles')
                .select('id')
                .or(`voice_twilio_number.eq.${toNumber},voice_twilio_number.eq.+${cleanTo},voice_twilio_number.eq.${cleanTo},voice_twilio_number.ilike.%${cleanTo.slice(-10)}%`)
                .limit(1)
                .maybeSingle()

            if (matchProfile) {
                profileId = matchProfile.id
            } else {
                const { data: defaultUser } = await supabaseAdmin
                    .from('profiles')
                    .select('id')
                    .or('email.eq.rchopra489@gmail.com,email.eq.infobluesquareinfra@gmail.com')
                    .limit(1)
                    .maybeSingle()
                if (defaultUser) profileId = defaultUser.id
            }
        }

        if (profileId && !leadId && fromNumber) {
            isInbound = true
            const cleanFrom = fromNumber.replace(/\D/g, '')
            const { data: matchLead } = await supabaseAdmin
                .from('leads')
                .select('id')
                .eq('user_id', profileId)
                .or(`phone.eq.${fromNumber},phone.eq.+${cleanFrom},phone.eq.${cleanFrom},phone.ilike.%${cleanFrom.slice(-10)}%`)
                .limit(1)
                .maybeSingle()

            if (matchLead) {
                leadId = matchLead.id
            } else {
                const { data: newLead } = await supabaseAdmin
                    .from('leads')
                    .insert({
                        user_id: profileId,
                        name: `Inbound Caller (${fromNumber})`,
                        phone: fromNumber,
                        source: 'Inbound Call (Vobiz)',
                        pipeline_stage: 'New'
                    })
                    .select('id')
                    .single()

                if (newLead) leadId = newLead.id
            }
        }

        if (!leadId || !profileId) {
            console.error(`[VOBIZ XML] Missing routing parameters: leadId=${leadId}, profileId=${profileId}`)
            return new NextResponse('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>', {
                headers: { 'Content-Type': 'application/xml' }
            })
        }

        // Fetch lead and campaign context
        const { data: lead } = await supabaseAdmin
            .from('leads')
            .select('id, user_id, voice_campaign_id, source')
            .eq('id', leadId)
            .single()

        if ((lead?.source || '').toLowerCase().includes('inbound')) {
            isInbound = true
        }

        const effectiveProfileId = lead?.user_id || profileId
        // The receptionist's campaign wins on an inbound line: it carries THIS business's greeting
        // and script. `lead.voice_campaign_id` may belong to an outbound campaign, or be null when
        // the call arrived before any campaign existed.
        let effectiveCampaignId = campaignId || lead?.voice_campaign_id

        if (receptionistCampaignId && leadId) {
            effectiveCampaignId = receptionistCampaignId
            try {
                await supabaseAdmin
                    .from('leads')
                    .update({ voice_campaign_id: receptionistCampaignId })
                    .eq('id', leadId)
            } catch (uErr: any) {
                console.warn('[VOBIZ XML] Could not link the receptionist campaign to the inbound lead:', uErr?.message)
            }
        }

        // Prewarm voice bridge session
        warmupVoiceBridge(leadId, effectiveProfileId, effectiveCampaignId || undefined)
            .catch(e => console.warn('[VOBIZ XML] Prewarm error:', e))

        let appUrl = resolveAppUrl()

        let authId = searchParams.get('vobizAuthId') || process.env.VOBIZ_AUTH_ID || 'MA_HOSGFZ86';
        let authToken = searchParams.get('vobizAuthToken') || process.env.VOBIZ_AUTH_TOKEN || 'RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU';

        let prof: any = null;
        try {
            const { data: fetchedProf } = await supabaseAdmin
                .from('profiles')
                .select('business_info, voice_name')
                .eq('id', effectiveProfileId)
                .maybeSingle();
            prof = fetchedProf;
            const bi = typeof prof?.business_info === 'string' ? JSON.parse(prof.business_info) : (prof?.business_info || {});
            if (!searchParams.get('vobizAuthId')) { authId = bi?.voice_vobiz_auth_id || bi?.kyc_data?.vobizSubAuthId || authId; }
            if (!searchParams.get('vobizAuthToken')) { authToken = bi?.voice_vobiz_auth_token || authToken; }
        } catch (pErr) {}

        let voiceName = searchParams.get('voiceName') || receptionistVoice || prof?.voice_name || 'Aoede'
        if (effectiveCampaignId) {
            try {
                const { data: camp } = await supabaseAdmin
                    .from('voice_campaigns')
                    .select('audience_filter')
                    .eq('id', effectiveCampaignId)
                    .maybeSingle()
                if (camp?.audience_filter?.voice_name) {
                    voiceName = camp.audience_filter.voice_name
                }
            } catch (cErr) {}
        }

        const bridgeHost = resolveVoiceBridgeUrl()
        const isAgentCall = searchParams.get('isAgentCall') === 'true'
        const agentSessionId = searchParams.get('sessionId')

        if (isAgentCall && agentSessionId) {
            const agentWsUrl = `${bridgeHost}/agent-bridge?sessionId=${encodeURIComponent(agentSessionId)}&role=vobiz${leadId ? `&leadId=${encodeURIComponent(leadId)}` : ''}`
            const escapedWsUrl = agentWsUrl.replace(/&/g, '&amp;')
            const recordCallbackUrl = `${appUrl}/api/voice/vobiz/status-callback?isAgentCall=true&sessionId=${encodeURIComponent(agentSessionId)}&leadId=${encodeURIComponent(leadId || '')}&event=recording`

            if (callUuid) {
                console.log(`[VOBIZ XML] Triggering background REST recording for Agent Call ${callUuid} (auth: ${authId}, session: ${agentSessionId})...`);
                fetch(`https://api.vobiz.ai/api/v1/Account/${authId}/Call/${callUuid}/Record/`, {
                    method: 'POST',
                    headers: {
                        'X-Auth-ID': authId,
                        'X-Auth-Token': authToken,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        file_format: 'mp3',
                        time_limit: 1800,
                        callback_url: recordCallbackUrl,
                        callback_method: 'POST'
                    })
                }).catch(e => console.warn(`[VOBIZ XML] Agent Call Record trigger warning:`, e.message));
            }

            const agentXml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Stream bidirectional="true" keepCallAlive="true" streamTimeout="7200" contentType="audio/x-l16;rate=16000">${escapedWsUrl}</Stream>
</Response>`

            console.log(`[VOBIZ XML] Returning Agent Stream XML for session ${agentSessionId}:\n${agentXml}`)
            return new NextResponse(agentXml, {
                headers: { 'Content-Type': 'application/xml; charset=utf-8' }
            })
        }

        const statusCallbackUrl = `${appUrl}/api/voice/vobiz/status-callback?leadId=${leadId}`
        const recordCallbackUrl = `${appUrl}/api/voice/vobiz/status-callback?leadId=${leadId}&event=recording`
        const wsStreamUrl = `${bridgeHost}/gemini-live-stream?leadId=${leadId}&profileId=${effectiveProfileId}${effectiveCampaignId ? `&campaignId=${effectiveCampaignId}` : ''}&telephony=vobiz${isInbound ? '&inbound=true' : ''}${callUuid ? `&callUuid=${callUuid}` : ''}&voiceName=${encodeURIComponent(voiceName)}&vobizAuthId=${encodeURIComponent(authId)}&vobizAuthToken=${encodeURIComponent(authToken)}`

        // Trigger non-blocking call recording on active call via Vobiz REST API (dual-layer recording guarantee)
        if (callUuid) {
            console.log(`[VOBIZ XML] Triggering background REST recording for active call ${callUuid} (auth: ${authId}, lead ${leadId})...`);
            fetch(`https://api.vobiz.ai/api/v1/Account/${authId}/Call/${callUuid}/Record/`, {
                method: 'POST',
                headers: {
                    'X-Auth-ID': authId,
                    'X-Auth-Token': authToken,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    file_format: 'mp3',
                    time_limit: 1800,
                    callback_url: recordCallbackUrl,
                    callback_method: 'POST'
                })
            }).then(async r => {
                const d = await r.json().catch(() => ({}));
                console.log(`[VOBIZ XML] Vobiz REST Record API response for ${callUuid}: status=${r.status}`, d);
            }).catch(e => console.warn(`[VOBIZ XML] Vobiz REST Record trigger warning for ${callUuid}:`, e.message));
        }

        const escapedWsUrl = wsStreamUrl.replace(/&/g, '&amp;')
        const escapedStatusCallback = statusCallbackUrl.replace(/&/g, '&amp;')

        // Generate valid Vobiz XML with bidirectional Linear PCM 16kHz stream
        const vobizXml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-l16;rate=16000" statusCallbackUrl="${escapedStatusCallback}">${escapedWsUrl}</Stream>
</Response>`

        console.log(`[VOBIZ XML] Returning Vobiz Stream XML for lead ${leadId}:`, vobizXml)

        return new NextResponse(vobizXml, {
            headers: {
                'Content-Type': 'application/xml; charset=utf-8'
            }
        })
    } catch (err: any) {
        console.error('[VOBIZ XML] Unexpected error:', err)
        return new NextResponse('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup /></Response>', {
            headers: { 'Content-Type': 'application/xml' }
        })
    }
}
