import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { registerDefaultTemplates } from '@/utils/whatsapp/template-seeder';

export async function POST(req: Request) {
    try {
        const supabase = await createClient();
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        const { code, wabaId, phone_number_id, targetUserId } = await req.json();
        if (!code) {
            return NextResponse.json({ error: 'Missing authorization code' }, { status: 400 });
        }

        const url = new URL(req.url);
        const impersonateParam = url.searchParams.get('impersonate') || targetUserId;
        let effectiveUserId = user.id;

        if (impersonateParam && impersonateParam !== user.id) {
            const { data: authProfile } = await supabase
                .from('profiles')
                .select('role')
                .eq('id', user.id)
                .single();
            const authRole = authProfile?.role?.toLowerCase() || '';
            if (['super_admin', 'agency', 'admin'].includes(authRole)) {
                effectiveUserId = impersonateParam;
                console.log(`[WHATSAPP ONBOARD] Impersonation active. Target user ID: ${effectiveUserId}`);
            }
        }

        const appId = process.env.NEXT_PUBLIC_FACEBOOK_APP_ID;
        const appSecret = process.env.FACEBOOK_CLIENT_SECRET;

        if (!appId || !appSecret) {
            return NextResponse.json({ error: 'Meta application configurations are missing on server.' }, { status: 500 });
        }

        // 1. Exchange OAuth code for access token
        const tokenUrl = `https://graph.facebook.com/v20.0/oauth/access_token?client_id=${appId}&client_secret=${appSecret}&code=${code}`;
        const tokenRes = await fetch(tokenUrl);
        const tokenData = await tokenRes.json();

        if (tokenData.error) {
            console.error('[WHATSAPP ONBOARD] Meta Token Exchange Error:', tokenData.error);
            return NextResponse.json({ error: tokenData.error.message || 'Failed to exchange authorization code.' }, { status: 400 });
        }

        const accessToken = tokenData.access_token;

        let finalWabaId = wabaId;
        let finalPhoneId = phone_number_id;
        let displayPhoneNumber = '';

        // If frontend didn't pass WABA / Phone IDs or they were empty, inspect token using debug_token
        if (!finalWabaId || !finalPhoneId) {
            try {
                const appAccessToken = `${appId}|${appSecret}`;
                const debugUrl = `https://graph.facebook.com/v20.0/debug_token?input_token=${accessToken}&access_token=${appAccessToken}`;
                const debugRes = await fetch(debugUrl);
                const debugData = await debugRes.json();
                
                if (debugData && debugData.data && debugData.data.granular_scopes) {
                    const wabaScope = debugData.data.granular_scopes.find(
                        (s: any) => s.scope === 'whatsapp_business_management'
                    );
                    if (wabaScope && wabaScope.target_ids && wabaScope.target_ids.length > 0) {
                        finalWabaId = wabaScope.target_ids[0];
                        console.log('[WHATSAPP ONBOARD] Discovered WABA ID via debug_token:', finalWabaId);
                    }
                }

                if (finalWabaId) {
                    const phoneUrl = `https://graph.facebook.com/v20.0/${finalWabaId}/phone_numbers?access_token=${accessToken}`;
                    const phoneRes = await fetch(phoneUrl);
                    const phoneData = await phoneRes.json();
                    
                    if (phoneData && phoneData.data && phoneData.data.length > 0) {
                        let selectedPhone = phoneData.data[0];
                        if (phoneData.data.length > 1) {
                            // Find all registered phone IDs in the profiles table to avoid duplicates
                            const { data: existingProfiles } = await supabase
                                .from('profiles')
                                .select('whatsapp_phone_number_id')
                                .not('whatsapp_phone_number_id', 'is', null);
                            
                            const usedPhoneIds = new Set(existingProfiles?.map(p => p.whatsapp_phone_number_id) || []);
                            
                            // Find the first phone ID that is NOT already used by another profile
                            const unusedPhone = phoneData.data.find((p: any) => !usedPhoneIds.has(p.id));
                            if (unusedPhone) {
                                selectedPhone = unusedPhone;
                                console.log('[WHATSAPP ONBOARD] Multiple phone IDs found. Picked unused Phone ID:', selectedPhone.id);
                            }
                        }
                        
                        finalPhoneId = selectedPhone.id;
                        displayPhoneNumber = selectedPhone.display_phone_number || '';
                        console.log('[WHATSAPP ONBOARD] Discovered Phone ID & Number:', finalPhoneId, displayPhoneNumber);
                    }
                }
            } catch (discoverErr) {
                console.error('[WHATSAPP ONBOARD] Failed to auto-discover WABA and phone details:', discoverErr);
            }
        }

        // If phone_number_id was provided/resolved but displayPhoneNumber is still empty, fetch it
        if (finalPhoneId && !displayPhoneNumber) {
            try {
                const phoneUrl = `https://graph.facebook.com/v20.0/${finalPhoneId}?access_token=${accessToken}`;
                const phoneRes = await fetch(phoneUrl);
                const phoneData = await phoneRes.json();
                
                if (phoneData && phoneData.display_phone_number) {
                    displayPhoneNumber = phoneData.display_phone_number;
                }
            } catch (phoneErr) {
                console.error('[WHATSAPP ONBOARD] Failed to fetch phone number details:', phoneErr);
            }
        }

        /**
         * WHAT THIS CONNECTION ACTUALLY IS, BEFORE IT OVERWRITES A WORKING ONE.
         *
         * Two failures measured in production:
         *
         *  1. **Duplicate WABAs.** Every completion of Meta's signup creates a new WhatsApp Business Account,
         *     and nothing reused the old one. The Nobogent portfolio ended up with FIVE WABAs named
         *     "Nobogent" — three of them pointing at the same number in PENDING, one with no number at all,
         *     plus the one that actually works. Re-running the flow wrote the newest id over the working one,
         *     so an account could lose a live number by clicking Connect again.
         *
         *  2. **Meta's test number counted as "connected".** Eleven accounts are on `+1 555 663 3659`,
         *     which cannot message a real phone, yet the app recorded `whatsapp_connected_at` and treated
         *     them as live.
         *
         * So the new connection is inspected first, and if it is weaker than what the account already has,
         * the existing one is kept and the caller is told why.
         */
        const warnings: string[] = [];
        let connectionState: 'connected' | 'test_number' | 'no_number' = 'connected';
        let connectionNote: string | null = null;

        // Details of the number we are about to save (works whether the frontend passed ids or we discovered them).
        let numberStatus = '';
        if (finalPhoneId && accessToken) {
            try {
                const detailRes = await fetch(
                    `https://graph.facebook.com/v20.0/${finalPhoneId}?fields=display_phone_number,status,quality_rating&access_token=${accessToken}`
                );
                const detail: any = await detailRes.json();
                if (detail?.display_phone_number) displayPhoneNumber = detail.display_phone_number;
                numberStatus = String(detail?.status || '');
            } catch {
                /* the number may still be fine; the register step below reports the truth */
            }
        }

        const digits = String(displayPhoneNumber || '').replace(/\D/g, '');
        if (!finalPhoneId || !digits) {
            connectionState = 'no_number';
            connectionNote = 'This WhatsApp account has no phone number attached.';
        } else if (/^1?555\d{7}$/.test(digits) || /^1555/.test(digits)) {
            connectionState = 'test_number';
            connectionNote =
                'Meta test number — it can only message numbers added in the Meta app dashboard, not real customers.';
        }

        // What does the account already have?
        const { data: currentProfile } = await supabase
            .from('profiles')
            .select('whatsapp_waba_id, whatsapp_phone_number_id, whatsapp_phone_number, whatsapp_connection_state')
            .eq('id', effectiveUserId)
            .maybeSingle();
        const existing: any = currentProfile;
        const existingIsReal =
            Boolean(existing?.whatsapp_phone_number_id) &&
            Boolean(String(existing?.whatsapp_phone_number || '').replace(/\D/g, '')) &&
            existing?.whatsapp_connection_state !== 'test_number' &&
            existing?.whatsapp_connection_state !== 'no_number';

        if (connectionState !== 'connected' && existingIsReal) {
            console.log(
                `[WHATSAPP ONBOARD] Keeping the existing connected number ${existing.whatsapp_phone_number} ` +
                    `instead of the weaker one being connected now (${connectionState}).`
            );
            await supabase
                .from('profiles')
                .update({
                    whatsapp_connection_state: existing.whatsapp_connection_state || 'connected',
                    whatsapp_connection_note: 'A second, weaker WhatsApp account was connected and ignored.',
                } as any)
                .eq('id', effectiveUserId);

            return NextResponse.json({
                ok: true,
                keptExisting: true,
                phoneNumber: existing.whatsapp_phone_number,
                wabaId: existing.whatsapp_waba_id,
                warnings: [
                    `Your working number ${existing.whatsapp_phone_number} was kept. The WhatsApp account you just ` +
                        `connected (${connectionNote || connectionState}) would not have been able to message customers.`,
                    'Meta created an extra WhatsApp Business Account for that attempt — harmless, but you can delete ' +
                        'empty duplicates in Meta Business settings to keep it tidy.',
                ],
            });
        }
        if (connectionNote) warnings.push(connectionNote);

        // 3. Save details to Supabase
        const { error: dbError } = await supabase
            .from('profiles')
            .update({
                whatsapp_access_token: accessToken,
                whatsapp_waba_id: finalWabaId || null,
                whatsapp_phone_number_id: finalPhoneId || null,
                whatsapp_phone_number: displayPhoneNumber || null,
                whatsapp_connected_at: new Date().toISOString(),
                whatsapp_connection_state: connectionState,
                whatsapp_connection_note: connectionNote,
            } as any) // cast as any to handle possible temporary typescript schema desync
            .eq('id', effectiveUserId);

        if (dbError) {
            console.error('[WHATSAPP ONBOARD] Supabase Save Error:', dbError);
            return NextResponse.json({ error: 'Failed to save WhatsApp credentials to database.' }, { status: 500 });
        }

        // 3b. Register the phone number with WhatsApp Cloud API
        // This is REQUIRED — without it the number exists in Meta's WABA but is not active on WhatsApp's messaging network.
        // Users trying to message this number will see "this number does not exist on WhatsApp".
        if (finalPhoneId && accessToken) {
            try {
                const registerRes = await fetch(`https://graph.facebook.com/v20.0/${finalPhoneId}/register`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify({
                        messaging_product: 'whatsapp',
                        pin: '123456'
                    })
                });
                const registerData = await registerRes.json();
                if (registerRes.ok && registerData.success) {
                    console.log('[WHATSAPP ONBOARD] ✅ Phone number registered successfully with WhatsApp Cloud API.');
                } else {
                    console.error('[WHATSAPP ONBOARD] ⚠️ Phone registration response:', registerData);
                }
            } catch (regErr) {
                console.error('[WHATSAPP ONBOARD] ⚠️ Phone registration failed (non-fatal):', regErr);
            }
        }

        // 3c. Subscribe the WABA to the app's webhooks so we receive incoming messages
        if (finalWabaId && accessToken) {
            try {
                let subscribeRes = await fetch(`https://graph.facebook.com/v20.0/${finalWabaId}/subscribed_apps`, {
                    method: 'POST',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': 'application/json'
                    }
                });
                let subscribeData = await subscribeRes.json();

                // If user's client token lacks whatsapp_business_management, retry with system dev token
                if ((!subscribeRes.ok || !subscribeData.success) && process.env.DEV_WHATSAPP_ACCESS_TOKEN) {
                    console.log('[WHATSAPP ONBOARD] User token lacks permission for WABA subscription, retrying with DEV_WHATSAPP_ACCESS_TOKEN...');
                    subscribeRes = await fetch(`https://graph.facebook.com/v20.0/${finalWabaId}/subscribed_apps`, {
                        method: 'POST',
                        headers: {
                            'Authorization': `Bearer ${process.env.DEV_WHATSAPP_ACCESS_TOKEN}`,
                            'Content-Type': 'application/json'
                        }
                    });
                    subscribeData = await subscribeRes.json();
                }

                if (subscribeRes.ok && subscribeData.success) {
                    console.log('[WHATSAPP ONBOARD] ✅ WABA webhook subscription activated successfully.');
                } else {
                    console.error('[WHATSAPP ONBOARD] ⚠️ WABA webhook subscription response:', subscribeData);
                }
            } catch (subErr) {
                console.error('[WHATSAPP ONBOARD] ⚠️ WABA webhook subscription failed (non-fatal):', subErr);
            }
        }

        // 3d. Register default WhatsApp automation templates with Meta
        if (finalWabaId && accessToken) {
            try {
                const result = await registerDefaultTemplates(supabase, effectiveUserId, accessToken, finalWabaId);
                console.log('[WHATSAPP ONBOARD] Default templates registration complete:', result);
            } catch (tplErr: any) {
                console.error('[WHATSAPP ONBOARD] ⚠️ Template registration failed (non-fatal):', tplErr.message);
            }
        }

        // 4. Auto-seed default WhatsApp real-estate flows
        try {
            const { count } = await supabase
                .from('whatsapp_flows')
                .select('id', { count: 'exact', head: true })
                .eq('user_id', effectiveUserId);

            if (count === 0 || count === null) {
                const defaultFlows = [
                    {
                        user_id: effectiveUserId,
                        title: 'Instant Lead Welcome',
                        description: 'Send a welcome template 2 mins after lead capture from ads/pages.',
                        icon_name: 'MessageCircle',
                        is_active: false,
                        template_name: 'real_estate_welcome_1',
                        template_body: 'Hi {{1}}, thanks for showing interest in {{2}}! I am Harman from {{3}}. Would you like to receive the digital brochure or schedule a quick site visit?',
                        delay_minutes: 2
                    },
                    {
                        user_id: effectiveUserId,
                        title: 'Site Visit Coordinator',
                        description: 'Reminds leads 24 hours before a scheduled site visit appointment.',
                        icon_name: 'CalendarClock',
                        is_active: false,
                        template_name: 'real_estate_reminder_1',
                        template_body: 'Hello {{1}}, this is a quick reminder for our scheduled site visit to {{2}} tomorrow at {{3}}. Let me know if you need location details!',
                        delay_minutes: 1440
                    },
                    {
                        user_id: effectiveUserId,
                        title: 'New Launch Alert',
                        description: 'Alert leads immediately about new project phases or pricing updates.',
                        icon_name: 'BellRing',
                        is_active: false,
                        template_name: 'real_estate_alert_1',
                        template_body: 'Hi {{1}}, we just launched a new inventory phase at {{2}} with starting prices at {{3}}. Would you like to get the floor plans?',
                        delay_minutes: 0
                    }
                ];

                const { error: seedError } = await supabase
                    .from('whatsapp_flows')
                    .insert(defaultFlows);

                if (seedError) {
                    console.error('[WHATSAPP ONBOARD] Failed to seed default flows:', seedError);
                } else {
                    console.log('[WHATSAPP ONBOARD] Default flows seeded successfully.');
                }
            }
        } catch (seedErr) {
            console.error('[WHATSAPP ONBOARD] Exception during seeding default flows:', seedErr);
        }

        return NextResponse.json({ 
            success: true, 
            phone: displayPhoneNumber,
            wabaId: finalWabaId,
            phone_number_id: finalPhoneId,
            /**
             * The state, and the warnings, go back to the caller so the UI can say "this is a test number"
             * instead of showing a green Connected badge on an account that cannot message anyone.
             */
            connectionState,
            warnings,
        });
    } catch (err: any) {
        console.error('[WHATSAPP ONBOARD] Unexpected Server Error:', err);
        return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 });
    }
}
