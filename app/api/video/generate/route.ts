import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { createKieTask, createGrokVideoTask, createGeminiTTS, queryKieTask, callDeepSeekWithUsage } from '@/utils/external-apis';
import { checkLimitAndIncrement, refundLimit } from '@/utils/subscription-server';
import { brandKitFor } from '@/lib/agent/media/brand-kit';
import { generateText } from 'ai';
import { google } from '@ai-sdk/google';
import crypto from 'crypto';
import { workerSecretHeaders } from '@/lib/worker-auth';
import { allocateSceneBriefs } from '@/lib/agent/video-scene-briefs';
import { r2, R2_BUCKET, R2_PUBLIC_URL } from '@/utils/r2';
import { HeadObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { exec } from 'child_process';
import path from 'path';
import os from 'os';
import fs from 'fs';
import { ensureJpegImage } from '@/utils/image-converter';
import { resolveImageDescriptions, analyzeImageWithDeepSeek } from '@/utils/image-analysis';

const supabaseAdmin = createAdminClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
);

async function getTrimmedReferenceVideo(avatarUrl: string, userId: string): Promise<string> {
    let hash = crypto.createHash('md5').update(avatarUrl).digest('hex');
    try {
        const headRes = await fetch(avatarUrl, { method: 'HEAD' });
        const contentLength = headRes.headers.get('content-length') || '';
        const lastModified = headRes.headers.get('last-modified') || '';
        const eTag = headRes.headers.get('etag') || '';
        hash = crypto.createHash('md5').update(`${avatarUrl}_${contentLength}_${lastModified}_${eTag}`).digest('hex');
        console.log(`[Trim Video] Dynamic cache hash generated from HEAD headers: ${hash}`);
    } catch (e) {
        console.warn(`[Trim Video] HEAD request failed, using fallback hash for URL string: ${hash}`);
    }
    
    const cacheKey = `generated/${userId}/trimmed_ref_v2_${hash}.mp4`;
    const cachedUrl = `${R2_PUBLIC_URL}/${cacheKey}`;
    
    try {
        await r2.send(new HeadObjectCommand({
            Bucket: R2_BUCKET,
            Key: cacheKey
        }));
        console.log(`[Trim Video Cache] Found cached trimmed reference video: ${cachedUrl}`);
        return cachedUrl;
    } catch (e) {
        console.log(`[Trim Video Cache] No cache found. Starting download and trim for: ${avatarUrl}`);
    }

    // Call Cloud Run microservice first if configured
    const rendererUrl = process.env.REMOTION_RENDERER_URL;
    if (rendererUrl) {
        try {
            console.log(`[Trim Video] Calling Cloud Run renderer microservice to trim/scale: ${rendererUrl}/process-avatar`);
            const trimRes = await fetch(`${rendererUrl.replace(/\/$/, '')}/process-avatar`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...workerSecretHeaders() },
                body: JSON.stringify({ avatarUrl, userId })
            });
            if (trimRes.ok) {
                const data = await trimRes.json();
                if (data.success && data.videoUrl) {
                    console.log(`[Trim Video] Cloud Run successfully processed video: ${data.videoUrl}`);
                    return data.videoUrl;
                }
            } else {
                console.error(`[Trim Video] Cloud Run returned non-ok status: ${trimRes.status} ${trimRes.statusText}`);
            }
        } catch (microserviceErr: any) {
            console.error(`[Trim Video] Cloud Run process-avatar call failed, falling back to local:`, microserviceErr.message);
        }
    }

    const tempDir = path.join(os.tmpdir(), `trim_${userId}_${Date.now()}`);
    try {
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }
        
        const inputPath = path.join(tempDir, 'input.mp4');
        const outputPath = path.join(tempDir, 'output.mp4');
        
        // 1. Download
        const res = await fetch(avatarUrl);
        if (!res.ok) throw new Error(`Failed to download reference video: ${res.statusText}`);
        const buffer = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(inputPath, buffer);
        
        // 2. Trim with FFmpeg
        const ffmpegBinary = path.join(
            process.cwd(), 
            'node_modules', 
            'ffmpeg-static', 
            os.platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
        );
        const scaleFilter = "scale='trunc(min(iw\\,iw*sqrt(2000000/(iw*ih)))/2)*2':-2";
        const cmdTemplate = `FFMPEG_CMD -y -i "${inputPath}" -t 14 -vf "${scaleFilter}" -c:v libx264 -c:a aac -preset superfast -movflags +faststart "${outputPath}"`;
        
        const executeFFmpegWithFallback = async (commandTemplate: string) => {
            const primaryCmd = commandTemplate.replace("FFMPEG_CMD", `"${ffmpegBinary}"`);
            try {
                await new Promise<void>((resolve, reject) => {
                    exec(primaryCmd, (err) => {
                        if (err) reject(err);
                        else resolve();
                    });
                });
            } catch (primaryErr: any) {
                console.warn(`[Trim Video] Primary FFmpeg command failed. Retrying with global 'ffmpeg'... Error: ${primaryErr.message}`);
                const fallbackCmd = commandTemplate.replace("FFMPEG_CMD", "ffmpeg");
                await new Promise<void>((resolve, reject) => {
                    exec(fallbackCmd, (err) => {
                        if (err) reject(err);
                        else resolve();
                    });
                });
            }
        };

        try {
            await executeFFmpegWithFallback(cmdTemplate);
        } catch (err) {
            console.warn(`[Trim Video] Standard trim failed (likely due to corrupt audio stream). Retrying with silent video (-an)...`);
            const silentCmdTemplate = `FFMPEG_CMD -y -i "${inputPath}" -t 14 -vf "${scaleFilter}" -c:v libx264 -an -preset superfast -movflags +faststart "${outputPath}"`;
            await executeFFmpegWithFallback(silentCmdTemplate);
        }
        
        // 3. Upload to R2
        const trimmedBuffer = fs.readFileSync(outputPath);
        await r2.send(new PutObjectCommand({
            Bucket: R2_BUCKET,
            Key: cacheKey,
            Body: trimmedBuffer,
            ContentType: 'video/mp4'
        }));
        
        console.log(`[Trim Video] Reference video successfully trimmed and uploaded: ${cachedUrl}`);
        return cachedUrl;
    } catch (err: any) {
        console.error("[Trim Video Error] Failed to trim, falling back to original URL:", err);
        return avatarUrl;
    } finally {
        // Clean up
        try {
            if (fs.existsSync(tempDir)) {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        } catch (err) {}
    }
}

async function extractReferenceAudio(videoUrl: string, userId: string): Promise<string> {
    const cacheKey = `generated/${userId}/ref_audio_${crypto.createHash('md5').update(videoUrl).digest('hex')}.mp3`;
    const cachedUrl = `${R2_PUBLIC_URL}/${cacheKey}`;
    
    try {
        await r2.send(new HeadObjectCommand({
            Bucket: R2_BUCKET,
            Key: cacheKey
        }));
        console.log(`[Extract Audio Cache] Found cached reference audio: ${cachedUrl}`);
        return cachedUrl;
    } catch (e) {
        console.log(`[Extract Audio Cache] No cache found. Starting download and audio extraction for: ${videoUrl}`);
    }

    const tempDir = path.join(os.tmpdir(), `audio_ext_${userId}_${Date.now()}`);
    try {
        if (!fs.existsSync(tempDir)) {
            fs.mkdirSync(tempDir, { recursive: true });
        }
        
        const inputPath = path.join(tempDir, 'input.mp4');
        const outputPath = path.join(tempDir, 'output.mp3');
        
        // 1. Download
        const res = await fetch(videoUrl);
        if (!res.ok) throw new Error(`Failed to download video: ${res.statusText}`);
        const buffer = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(inputPath, buffer);
        
        // 2. Extract audio with FFmpeg
        const ffmpegBinary = path.join(
            process.cwd(), 
            'node_modules', 
            'ffmpeg-static', 
            os.platform() === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
        );
        const cmd = `"${ffmpegBinary}" -y -i "${inputPath}" -vn -c:a libmp3lame -q:a 2 "${outputPath}"`;
        
        await new Promise<void>((resolve, reject) => {
            exec(cmd, (err) => {
                if (err) {
                    console.warn(`[Extract Audio] Audio extraction failed (likely no audio track). Generating silent MP3 fallback...`);
                    const silentAudioCmd = `"${ffmpegBinary}" -y -f lavfi -i anullsrc=r=44100:cl=stereo -t 14 -c:a libmp3lame -q:a 2 "${outputPath}"`;
                    exec(silentAudioCmd, (silentErr) => {
                        if (silentErr) reject(silentErr);
                        else resolve();
                    });
                } else {
                    resolve();
                }
            });
        });
        
        // 3. Upload to R2
        const audioBuffer = fs.readFileSync(outputPath);
        await r2.send(new PutObjectCommand({
            Bucket: R2_BUCKET,
            Key: cacheKey,
            Body: audioBuffer,
            ContentType: 'audio/mpeg'
        }));
        
        console.log(`[Extract Audio] Reference audio successfully extracted and uploaded: ${cachedUrl}`);
        return cachedUrl;
    } catch (err: any) {
        console.error("[Extract Audio Error] Failed to extract audio, returning empty string:", err);
        return "";
    } finally {
        // Clean up
        try {
            if (fs.existsSync(tempDir)) {
                fs.rmSync(tempDir, { recursive: true, force: true });
            }
        } catch (err) {}
    }
}

function extrapolateEthnicity(profile: any, property: any, customInstructions?: string): string {
    const textToSearch = [
        profile?.business_name,
        profile?.mission_statement,
        profile?.business_info,
        profile?.custom_prompt,
        property?.title,
        property?.description,
        property?.address,
        customInstructions
    ].filter(Boolean).join(' ').toLowerCase();

    // 1. South Asian / Indian
    if (
        textToSearch.includes('india') || textToSearch.includes('inr') || textToSearch.includes('crore') || 
        textToSearch.includes('cr') || textToSearch.includes('lakh') || textToSearch.includes('mohali') || 
        textToSearch.includes('chandigarh') || textToSearch.includes('zirakpur') || textToSearch.includes('panchkula') || 
        textToSearch.includes('delhi') || textToSearch.includes('noida') || textToSearch.includes('gurgaon') || 
        textToSearch.includes('gurugram') || textToSearch.includes('mumbai') || textToSearch.includes('bangalore') || 
        textToSearch.includes('bengaluru') || textToSearch.includes('pune') || textToSearch.includes('hyderabad') || 
        textToSearch.includes('chennai') || textToSearch.includes('kolkata') || textToSearch.includes('jaipur') || 
        textToSearch.includes('punjab') || textToSearch.includes('haryana') || textToSearch.includes('ghaziabad') || 
        textToSearch.includes('faridabad') || textToSearch.includes('bhk') || textToSearch.includes('rupee') || 
        textToSearch.includes('rs.') || textToSearch.includes('rs ') || textToSearch.includes('kharar') || 
        textToSearch.includes('aerocity') || textToSearch.includes('it city') || textToSearch.includes('sector') || 
        textToSearch.includes('bluesquare') || textToSearch.includes('adrolls') || textToSearch.includes('nobogent')
    ) {
        return "Indian";
    }

    // 2. Middle Eastern / Arab
    if (
        textToSearch.includes('dubai') || textToSearch.includes('uae') || textToSearch.includes('abu dhabi') || 
        textToSearch.includes('abudhabi') || textToSearch.includes('saudi') || textToSearch.includes('riyadh') || 
        textToSearch.includes('qatar') || textToSearch.includes('doha') || textToSearch.includes('sharjah') || 
        textToSearch.includes('aed') || textToSearch.includes('dirham') || textToSearch.includes('middle east') || 
        textToSearch.includes('marina') || textToSearch.includes('jumeirah') || textToSearch.includes('downtown dubai')
    ) {
        return "Arab / Middle Eastern";
    }

    // 3. East Asian
    if (
        textToSearch.includes('singapore') || textToSearch.includes('malaysia') || textToSearch.includes('hong kong') || 
        textToSearch.includes('tokyo') || textToSearch.includes('japan') || textToSearch.includes('china') || 
        textToSearch.includes('shanghai') || textToSearch.includes('beijing') || textToSearch.includes('korea') || 
        textToSearch.includes('seoul') || textToSearch.includes('sgd') || textToSearch.includes('yen') || textToSearch.includes('cny')
    ) {
        return "East Asian";
    }

    // 4. Southeast Asian
    if (
        textToSearch.includes('thailand') || textToSearch.includes('bangkok') || textToSearch.includes('philippines') || 
        textToSearch.includes('manila') || textToSearch.includes('vietnam') || textToSearch.includes('indonesia') || 
        textToSearch.includes('jakarta') || textToSearch.includes('bali')
    ) {
        return "Southeast Asian";
    }

    // 5. Hispanic / Latin American
    if (
        textToSearch.includes('spain') || textToSearch.includes('madrid') || textToSearch.includes('barcelona') || 
        textToSearch.includes('mexico') || textToSearch.includes('colombia') || textToSearch.includes('latam') || 
        textToSearch.includes('brazil') || textToSearch.includes('spanish') || textToSearch.includes('argentina') || 
        textToSearch.includes('chile') || textToSearch.includes('pesos')
    ) {
        return "Hispanic / Latino";
    }

    // 6. Western / Caucasian
    if (
        textToSearch.includes('usa') || textToSearch.includes('america') || textToSearch.includes('california') || 
        textToSearch.includes('florida') || textToSearch.includes('new york') || textToSearch.includes('texas') || 
        textToSearch.includes('london') || textToSearch.includes('uk') || textToSearch.includes('united kingdom') || 
        textToSearch.includes('canada') || textToSearch.includes('toronto') || textToSearch.includes('vancouver') || 
        textToSearch.includes('australia') || textToSearch.includes('sydney') || textToSearch.includes('melbourne') || 
        textToSearch.includes('europe') || textToSearch.includes('germany') || textToSearch.includes('france')
    ) {
        return "Caucasian";
    }

    return "Indian";
}

export async function POST(request: Request) {
    let creditsDeductedSuccess = false;
    let totalCreditsRequired = 0;
    let targetUserId = '';
    try {
        let user: any = null;
        /** Did the caller prove itself with an agent Bearer token rather than a browser session? */
        let didBearerAuth = false;
        const authHeader = request.headers.get('Authorization') || request.headers.get('authorization');
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.replace('Bearer ', '').trim();
            if (token) {
                const { data: userData, error: tokenErr } = await supabaseAdmin.auth.getUser(token);
                if (!tokenErr && userData?.user) {
                    user = userData.user;
                    /**
                     * A TOKEN ALONE IS THE AGENT. A TOKEN WITH THE BROWSER'S COOKIE IS THE OWNER.
                     *
                     * The Creation tab's fetch helper attaches the session's own access token (it
                     * serves the native client too, which has no cookie jar), so the owner pressing
                     * "Approve Voiceover & Generate" was arriving here looking exactly like a script
                     * and being told to go approve their own click. If the same request also carries
                     * the browser's Supabase session cookie for this user, a human is present and no
                     * approval is asked for — approvals exist for the agent, not for the person using
                     * the product.
                     */
                    const { hasBrowserSessionCookie } = await import('@/lib/agent/engine/approval-guard');
                    didBearerAuth = !hasBrowserSessionCookie(request.headers.get('cookie'), user.id);
                    if (!didBearerAuth) {
                        console.log('[Video Generate] Bearer + browser session cookie → treated as a human in the UI; no approval needed.');
                    }
                }
            }
        }

        const supabase = await createClient();
        if (!user) {
            const { data: userData } = await supabase.auth.getUser();
            user = userData?.user || null;
        }

        if (!user) {
            return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        }

        /**
         * VIDEO GENERATION SPENDS CREDITS, AND THIS ROUTE ACCEPTS A BEARER TOKEN.
         *
         * That combination made it the one spend endpoint the agent's sandbox could already reach
         * without passing any gate at all — v2 covered it by wrapping the `create_ad_video` tool, and
         * v3 has no tool to wrap. A Bearer caller must now hold an approval; a browser session is the
         * human clicking Generate and passes on its own.
         */
        const { requireApprovalFor } = await import('@/lib/agent/engine/approval-guard');
        const approval = await requireApprovalFor(
            supabaseAdmin,
            { userId: user.id, via: didBearerAuth ? 'bearer' : 'cookie' },
            'create_asset',
        );
        if (!approval.ok) {
            return NextResponse.json(
                { error: approval.reason, approvalRequired: true, actionType: 'create_asset' },
                { status: 403 },
            );
        }

        const body = await request.json();
        const { 
            propertyId, 
            script, // The script object { title, dialogue, visuals, finalCaption, refImages }
            images, // Reference images (up to 4)
            imageDescriptions,
            useCharacterVideo = true,
            language = 'hinglish',
            useUploadedAudio = true
        } = body;

        // Auto-extract and propagate custom instructions to all scene generations
        const customInstructions = body.customInstructions || script.concept?.description || script.concept?.visualConcept || 'None';

        if (!script || !script.dialogue) {
            return NextResponse.json({ error: 'Invalid script provided' }, { status: 400 });
        }

        /**
         * Spend the grant, once, and only on a render that is actually starting.
         *
         * `requireApprovalFor` reads a live approval row; it does not clear it. Without this, a single
         * tap of "Approve" would authorise an unbounded series of videos — each one a new task, each one
         * charged — which is the opposite of what the owner agreed to. Placed after the script check so
         * a malformed body cannot burn the approval, and before the first vendor call so it cannot be
         * spent twice. Same rule /api/agent/v3/media/image already follows.
         */
        if (didBearerAuth && approval.actionId) {
            const { consumeApproval } = await import('@/lib/agent/engine/approval-guard');
            await consumeApproval(supabaseAdmin, user.id, approval.actionId).catch(() => {});
        }

        // Clean dialogue to ensure no phone numbers or digits sequence get spoken
        if (script.dialogue) {
            script.dialogue = script.dialogue.replace(/\b\d{4,}\b/g, 'get in touch');
        }

        // Replace English spelling of Indian cities and proper nouns with Devanagari equivalents when in Hinglish/Hindi mode (prevents mispronunciation by TTS)
        if (language === 'hinglish' || language === 'hindi' || !language) {
            const cityReplacements: { [key: string]: string } = {
                'Mohali': 'मोहाली',
                'Mohaali': 'मोहाली',
                'Chandigarh': 'चंडीगढ़',
                'New Chandigarh': 'न्यू चंडीगढ़',
                'Noida': 'नोएडा',
                'Gurgaon': 'गुड़गांव',
                'Gurugram': 'गुरुग्राम',
                'Delhi': 'दिल्ली',
                'Mumbai': 'मुंबई',
                'Bangalore': 'बेंगलुरु',
                'Bengaluru': 'बेंगलुरु',
                'Pune': 'पुणे',
                'Hyderabad': 'हैदराबाद',
                'Chennai': 'चेन्नई',
                'Kolkata': 'कोलकाता',
                'Zirakpur': 'ज़िरकपुर',
                'Panchkula': 'पंचकुला',
                'Ludhiana': 'लुधियाना',
                'Amritsar': 'अमृतसर',
                'Lucknow': 'लखनऊ',
                'Jaipur': 'जयपुर',
                'Goa': 'गोवा',
                'Ghaziabad': 'गाजियाबाद',
                'Faridabad': 'फरीदाबाद',
                'Rayat Bahra': 'रयात बहरा',
                'Rayat': 'रयात',
                'Bahra': 'बहरा',
                'Chitkara': 'चितकारा',
                'Amayra Sky City': 'अमायरा स्काई सिटी',
                'Amayra Sky': 'अमायरा स्काई',
                'Amayra': 'अमायरा',
                'Sky City': 'स्काई सिटी',
                'Kharar': 'खरड़',
                'University': 'यूनिवर्सिटी'
            };

            const replaceIndianCities = (text: string) => {
                if (!text) return text;
                let processed = text;
                const sortedCities = Object.keys(cityReplacements).sort((a, b) => b.length - a.length);
                for (const city of sortedCities) {
                    const regex = new RegExp(`\\b${city}\\b`, 'gi');
                    processed = processed.replace(regex, cityReplacements[city]);
                }
                return processed;
            };

            if (script.dialogue) {
                script.dialogue = replaceIndianCities(script.dialogue);
            }
            if (script.scenes && Array.isArray(script.scenes)) {
                script.scenes = script.scenes.map((scene: any) => {
                    if (scene.dialogue) {
                        scene.dialogue = replaceIndianCities(scene.dialogue);
                    }
                    if (scene.visuals) {
                        scene.visuals = replaceIndianCities(scene.visuals);
                    }
                    return scene;
                });
            }
        }

        const url = new URL(request.url)
        const impersonateId = url.searchParams.get('impersonate')

        const { data: currentProfile } = await supabase.from('profiles').select('role, agency_id, parent_id').eq('id', user.id).single()
        targetUserId = (currentProfile?.role === 'agent' && (currentProfile?.agency_id || currentProfile?.parent_id)) 
          ? (currentProfile.agency_id || currentProfile.parent_id) 
          : user.id

        if (impersonateId) {
            if (['super_admin', 'agency', 'admin'].includes(currentProfile?.role || '')) {
                if (currentProfile?.role !== 'super_admin') {
                    const isParent = (currentProfile?.agency_id === impersonateId || currentProfile?.parent_id === impersonateId);
                    const { data: subAccount } = await supabase
                      .from('profiles')
                      .select('id')
                      .eq('id', impersonateId)
                      .eq('agency_id', currentProfile?.agency_id || user.id)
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

        // --- QUOTA CHECK ---
        try {
            await checkLimitAndIncrement(targetUserId, 'videos');
        } catch (limitErr: any) {
            return NextResponse.json({ error: limitErr.message }, { status: 403 });
        }

        // 1. Fetch context details for Prompt synthesis
        let property: any = null;
        if (propertyId) {
            const { data } = await supabase
                .from('properties')
                .select('*')
                .eq('id', propertyId)
                .single();
            property = data;
        }

        let targetProfile: any = null;
        const selectWithAvatars = await supabase
            .from('profiles')
            .select('business_name, mission_statement, custom_prompt, character_url, character_description, character_audio_url, avatar_url, avatar_description, avatar_audio_url')
            .eq('id', targetUserId)
            .single();

        if (selectWithAvatars.error) {
            console.warn("[Video Generate] Failed to select with avatar_audio_url, retrying without it:", selectWithAvatars.error.message);
            const selectWithAvatarsOnly = await supabase
                .from('profiles')
                .select('business_name, mission_statement, custom_prompt, character_url, character_description, character_audio_url, avatar_url, avatar_description')
                .eq('id', targetUserId)
                .single();
            
            if (selectWithAvatarsOnly.error) {
                console.warn("[Video Generate] Failed to select with avatar columns, retrying without them:", selectWithAvatarsOnly.error.message);
                const selectWithoutAvatars = await supabase
                    .from('profiles')
                    .select('business_name, mission_statement, custom_prompt, character_url, character_description, character_audio_url')
                    .eq('id', targetUserId)
                    .single();
                targetProfile = selectWithoutAvatars.data;
            } else {
                targetProfile = selectWithAvatarsOnly.data;
            }
        } else {
            targetProfile = selectWithAvatars.data;
        }

        const presenterType = body.presenterType || (useCharacterVideo ? 'video' : 'none');
        // Non-avatar videos strictly use Grok Imagine 1.5 (Seedance is completely prohibited to avoid high costs)
        const videoModel = presenterType === 'none' ? 'grok' : (body.videoModel || 'grok');

        if (videoModel !== 'grok') {
            if (presenterType === 'video' && (!targetProfile || !targetProfile.character_url)) {
                return NextResponse.json({ 
                    error: 'Please upload a reference video in your Profile settings or Creation tab first before generating videos.' 
                }, { status: 400 });
            }

            if (presenterType === 'avatar' && (!targetProfile || !targetProfile.avatar_url)) {
                return NextResponse.json({ 
                    error: 'Please upload an avatar photo in your Profile settings or Creation tab first before generating videos.' 
                }, { status: 400 });
            }
        }

        let profile: any = targetProfile || {};

        // Self-heal: If character_url is present but character_description is null, analyze it on-the-fly!
        if (presenterType === 'video' && profile?.character_url && !profile.character_description) {
            try {
                console.log(`[Self-Healing] Character URL is present but description is null. Performing DeepSeek Flash Vision analysis for: ${profile.character_url}`);
                const visionPrompt = "You are a casting director. Analyze this profile character photo and describe their exact gender (e.g. 'male' or 'female'), ethnicity/appearance, age range, hair style/color, expression, clothing style, and background environment in a short single paragraph of under 40 words. Focus strictly on their physical appearance (e.g., 'A professional young Indian man with short black hair, clean-shaven, wearing a suit and smiling warmly'). Do not add any conversational intro or metadata.";
                const desc = await analyzeImageWithDeepSeek(profile.character_url, visionPrompt);
                if (desc) {
                    console.log(`[Self-Healing] DeepSeek Flash Vision analysis success: "${desc}"`);
                    
                    await supabaseAdmin
                        .from('profiles')
                        .update({ character_description: desc })
                        .eq('id', targetUserId);
                    
                    profile.character_description = desc;
                }
            } catch (visionErr) {
                console.error("[Self-Healing] Vision analysis failed:", visionErr);
            }
        }

        // Self-heal: If avatar_url is present but avatar_description is null, analyze it on-the-fly!
        if (presenterType === 'avatar' && profile?.avatar_url && !profile.avatar_description) {
            try {
                console.log(`[Self-Healing] Avatar URL is present but description is null. Performing DeepSeek Flash Vision analysis for: ${profile.avatar_url}`);
                const visionPrompt = "You are a casting director. Analyze this profile character photo and describe their exact gender (e.g. 'male' or 'female'), ethnicity/appearance, age range, hair style/color, expression, clothing style, and background environment in a short single paragraph of under 40 words. Focus strictly on their physical appearance (e.g., 'A professional young Indian man with short black hair, clean-shaven, wearing a suit and smiling warmly'). Do not add any conversational intro or metadata.";
                const desc = await analyzeImageWithDeepSeek(profile.avatar_url, visionPrompt);
                if (desc) {
                    console.log(`[Self-Healing] Avatar DeepSeek Flash Vision analysis success: "${desc}"`);
                    
                    await supabaseAdmin
                        .from('profiles')
                        .update({ avatar_description: desc })
                        .eq('id', targetUserId);
                    
                    profile.avatar_description = desc;
                }
            } catch (visionErr) {
                console.error("[Self-Healing] Avatar vision analysis failed:", visionErr);
            }
        }

        const productInfo = property ? `Product: ${property.title}. Description: ${property.description}` : 'Generic product promotion';
        const businessName = profile?.business_name || 'Your Business';
        const brandGuidelines = profile?.custom_prompt || 'Natural UGC style';

        // Extract reference images (max 4) - Filter out invalid placeholders/empty strings
        let rawImages: string[] = [];
        if (images && Array.isArray(images) && images.length > 0) {
            rawImages = images;
        } else if (script.refImages && Array.isArray(script.refImages) && script.refImages.length > 0) {
            rawImages = script.refImages;
        } else if (property) {
            if (property.images && Array.isArray(property.images) && property.images.length > 0) {
                rawImages = property.images;
            } else if (property.image_url) {
                rawImages = [property.image_url];
            }
        }

        const refImages = rawImages
            .filter(img => img && typeof img === 'string' && img.startsWith('http') && !img.includes('placeholder') && !img.includes('placehold') && img !== 'null' && img !== 'undefined')
            .slice(0, 24);

        // Prepare physical image descriptions (will be built dynamically below based on final image array mapping)

        // 2. Use custom uploaded profile avatar / reference video based on presenterType
        let avatarUrl = presenterType === 'video' ? profile.character_url : (presenterType === 'avatar' ? profile.avatar_url : null);
        let isCharacterVideo = presenterType === 'video';
        let isAvatarPhoto = presenterType === 'avatar';
        let referenceAudioUrl = (isCharacterVideo || isAvatarPhoto) && useUploadedAudio
            ? (isCharacterVideo ? (profile.character_audio_url || "") : (profile.avatar_audio_url || ""))
            : "";
        
        if (avatarUrl) {
            console.log(`[Video Generate] Using custom uploaded character ${isCharacterVideo ? 'video' : 'photo'} from profile: ${avatarUrl}`);
            if (isCharacterVideo) {
                try {
                    // Always use local Vercel trimming to guarantee scaling down to 1080p max width (Kie.ai limit)
                    avatarUrl = await getTrimmedReferenceVideo(avatarUrl, targetUserId);
                } catch (delegateErr: any) {
                    console.error("[Video Generate] Local video trimming failed:", delegateErr.message);
                }
            }
            if (referenceAudioUrl) {
                console.log(`[Video Generate] Using uploaded voice sample: ${referenceAudioUrl}`);
            }
        } else {
            console.log(`[Video Generate] Speaker reference is disabled (presenterType=none). Using generic presenter.`);
        }

        const isAvatarPresenter = presenterType === 'avatar';

        // Prepend the custom character avatar to the reference images (only if it's a photo, not a video)
        // Up to 7 images total for Grok Imagine 1.5
        const maxProductImages = (avatarUrl && !isCharacterVideo) ? 6 : 7;
        const slicedRefImages = refImages.slice(0, maxProductImages);
        const combinedRefImages = (avatarUrl && !isCharacterVideo) ? [avatarUrl, ...slicedRefImages] : [...slicedRefImages];
        
        // Ensure all reference images are in JPEG format for Kie.ai compatibility
        console.log(`[Video Generate] Ensuring all reference images are JPEG format for user: ${targetUserId} (${combinedRefImages.length} images)`);
        const convertedRefImages = await Promise.all(
            combinedRefImages.map(imgUrl => ensureJpegImage(imgUrl, targetUserId, '9:16'))
        );
        
        // If the character is a video, build the reference_video_urls array for Kie.ai Seedance 2.0
        const referenceVideoUrls = (avatarUrl && isCharacterVideo) ? [avatarUrl] : [];

        // 3. Synthesize structured prompts for each scene using Gemini or use provided prompts
        let prompts: string[] = [];
        const scenes = script.scenes || [{ dialogue: script.dialogue, visuals: script.visuals }];
        
        // Resolve image descriptions from cache/DB if missing
        let listingDescriptions = imageDescriptions || script.imageDescriptions;
        if (!listingDescriptions || !Array.isArray(listingDescriptions) || listingDescriptions.length === 0) {
            listingDescriptions = await resolveImageDescriptions(supabaseAdmin, slicedRefImages, propertyId);
        }

        // Prepare precise image mapping instructions
        let preciseImageMapping = [];
        let currentIndex = 1;
        if (avatarUrl && !isCharacterVideo) {
            preciseImageMapping.push(`Image_1 (reference_image_urls[0]): Presenter Avatar Photo (used for creator identity, facial likeness, clothing, and speaking model)`);
            currentIndex = 2;
        }
        
        for (let i = 0; i < slicedRefImages.length; i++) {
            const desc = listingDescriptions[i] || `Property photo showing scene/features`;
            preciseImageMapping.push(`Image_${currentIndex} (reference_image_urls[${currentIndex - 1}]): Product/Property Image ${i + 1} - Description: "${desc}"`);
            currentIndex++;
        }
        
        const descriptionsText = preciseImageMapping.join('\n') || 'No detailed image descriptions provided.';
        /**
         * THE PICTURE GROWS TO FIT THE WORDS.
         *
         * This was `Math.round(selectedDuration / 15)`, i.e. the clip count came from what the owner
         * typed and nothing looked at the voiceover at all. When the script produced more speech than
         * the requested length — a 45s request came back with 57s of narration — the extra words ran
         * past the end of the video, because there were only three 15-second clips to cover them.
         *
         * Now the voiceover is measured and the clip count is planned from it
         * (lib/media/video-duration-plan.ts): 57s of speech buys four clips = 60s of video, and the
         * stitcher gives the spare beat to the last shot. Deliberately NOT solved by speeding the
         * voice up — that was the first attempt and the operator rejected it, correctly.
         */
        const { planVideoLength } = await import('@/lib/media/video-duration-plan');
        let voiceoverSeconds: number | null = null;
        const incomingAudioUrl = typeof body.audioUrl === 'string' && /^https?:\/\//i.test(body.audioUrl) ? body.audioUrl : null;
        if (incomingAudioUrl) {
            try {
                const { probeAudioUrlSeconds } = await import('@/lib/media/fit-audio');
                voiceoverSeconds = await probeAudioUrlSeconds(incomingAudioUrl);
            } catch (probeErr: any) {
                console.warn('[Video Generate] Could not measure the voiceover; using the requested length:', probeErr?.message);
            }
        }

        const lengthPlan = planVideoLength({
            requestedSeconds: Number(body.duration) || 30,
            audioSeconds: voiceoverSeconds,
        });
        const selectedDuration = lengthPlan.videoSeconds;
        const requiredClips = lengthPlan.clips;
        console.log(`[Video Generate] Length plan: ${lengthPlan.reason}`);

        if (body.prompts && Array.isArray(body.prompts) && body.prompts.length > 0) {
            console.log(`[Video Generate] Using user-provided custom prompts (length: ${body.prompts.length})`);
            prompts = body.prompts;
        } else if (videoModel === 'grok') {
            console.log(`[Grok Pipeline] Synthesizing prompts for ${requiredClips} scene(s) in parallel (isAvatar: ${isAvatarPresenter})...`);
            /**
             * ONE SHOT PER LINE.
             *
             * This used to be `scenes[i % scenes.length]`, so a script with no `scenes` array gave every clip the
             * same dialogue and the same visual direction, and a two-scene script repeated itself across four
             * clips. The owner's report is what that looks like: the words talk about Meta ads and video
             * generation, the picture stays on the same generic shot, and nothing ties a scene to the sentence
             * it is speaking. `allocateSceneBriefs` makes the binding explicit and testable.
             */
            const sceneBriefs = allocateSceneBriefs({
                scenes,
                dialogue: script.dialogue,
                visuals: script.visuals || script.concept?.visualConcept || '',
                clips: requiredClips,
            });
            console.log(
                `[Grok Pipeline] Scene briefs: ${sceneBriefs
                    .map((b) => `${b.index}(${b.source}) "${b.dialogue.slice(0, 40)}"`)
                    .join(' | ')}`
            );

            const promptPromises = Array.from({ length: requiredClips }, async (_, i) => {
                const brief = sceneBriefs[Math.min(i, sceneBriefs.length - 1)];
                const sceneDialogue = brief?.dialogue || script.dialogue || '';
                const sceneVisuals = brief?.visuals || script.visuals || script.concept?.visualConcept || '';
                const productTitle = script.title || property?.title || 'Featured Product/Business';
                const productContext = property?.description || script.finalCaption || '';

                if (isAvatarPresenter && avatarUrl) {
                    const customInstructionsBlock = (customInstructions && customInstructions !== 'None') 
                        ? `\nUSER CUSTOM INSTRUCTIONS & MANDATORY CREATIVE DIRECTION (HIGHEST PRIORITY):\n"${customInstructions}"\n[CRITICAL DIRECTIVE: You MUST strictly prioritize and weave the above user instructions into the presenter's delivery, action, environment, and camera focus!]\n`
                        : '';

                    const isIndianAccent = body.accent === 'indian' || body.voiceAccent === 'indian' || body.language === 'english_in' || (!body.accent && (body.language === 'hinglish' || body.language === 'hindi' || body.language === 'punjabi' || body.language === 'tamil' || body.language === 'telugu' || body.language === 'kannada' || body.language === 'marathi' || body.language === 'bengali' || body.language === 'gujarati'));

                    /**
                     * IDENTITY LOCK — THE SAME CHARACTER IN EVERY SHOT.
                     *
                     * The owner's report: a robotic mascot was uploaded, and in the end scene the video fitted a
                     * HUMAN face inside the Nobogent helmet. Every shot is generated independently from the same
                     * reference photo, so "look like Image 1" was the only thing holding the identity together —
                     * a soft hint, restated per shot, with nothing naming the character's actual features. When a
                     * shot moved to a new angle or a new room, the model had licence to reinterpret the subject,
                     * and it did.
                     *
                     * The avatar's own vision description (written when it was uploaded: `avatar_description`) is
                     * the strongest identity anchor available without a verification pass, so it is quoted into
                     * EVERY shot's brief, with the drift explicitly forbidden. This is a prompt-level guarantee:
                     * see `verify:avatar-video` for what is asserted, and the report for the composite
                     * verification this does NOT yet perform.
                     */
                    const identityAnchor = String((profile as any)?.avatar_description || (script as any)?.avatar_description || '').trim();
                    const identityLock = `IDENTITY LOCK — ONE CHARACTER, IN EVERY SHOT OF THIS VIDEO (ABSOLUTE):
- This video has exactly ONE presenter, and Image 1 is that presenter. This is Scene ${i + 1} of ${requiredClips}; the SAME character must appear here as in every other scene.
- The subject is NOT necessarily human. If Image 1 shows a mascot, a robot, a cartoon character, a statue or an animal, it stays exactly that — a non-human character. Never replace it with a human being, and never push a human face into a helmet, mask, or costume that the character is wearing.${identityAnchor ? `\n- Immutable appearance, reproduced exactly: ${identityAnchor}` : ''}
- Immutable across every shot: the same face or head shape, the same materials and colours, the same eyes, the same outfit, the same proportions. Change only the camera angle, the framing, the action and the light.
- A shot that shows a different character is a failed shot, however beautiful.`;

                    const avatarScenePromptGen = `You are a premier cinematic commercial film director specializing in ultra-high-end 35mm live-action commercial cinematography.
Write a cinematic, photorealistic 9:16 portrait video prompt for Scene ${i + 1} of ${requiredClips} for Grok Imagine 1.5.
${customInstructionsBlock}
${identityLock}

CINEMATIC OPENING (SECOND 0.0 — ZERO FREEZE DIRECTIVE):
- Fluid, Natural Delivery: The scene opens with smooth, natural motion starting at second 0.0. The presenter is in natural motion, speaking with calm, understated poise, authentic facial micro-expressions, fluid lip-sync, and subtle, natural presence.
- Image 1 Disambiguation: Image 1 is strictly a character identity, facial likeness, hairstyle, skin tone, and wardrobe reference — NOT a static starting photo to freeze on. Absolutely DO NOT hold or freeze on the reference photo at the beginning.

PRESENTER POISE & SUBTLETY (ZERO AGGRESSIVE OR UNCANNY EMOTIONS):
- Visual Identity: Image 1 is the primary reference image for the presenter's exact face, identity, hair, skin tone, and styling. The presenter must look identical to Image 1.
- Understated Demeanour: The presenter carries a quiet, sophisticated, relaxed confidence. Natural, subtle eye contact, relaxed posture, authentic conversational expressions. STRICTLY NO exaggerated theatrical grins, NO wide-eyed gasping, NO aggressive arm gestures, and NO cartoonish melodrama.
- Refined Voice Delivery: The presenter speaks in an authentic, warm, refined ${isIndianAccent ? 'Indian English' : 'natural human'} voice with ${isIndianAccent ? 'nuanced conversational cadence' : 'rich vocal texture'}, natural breathing pauses, conversational warmth, and flawless lip synchronization saying: "${sceneDialogue}". Strictly NO robotic, artificial, or high-pitch monotone synthesis.

AUTHENTIC ARCHITECTURAL ENVIRONMENT (ZERO CGI / AI SHEEN):
- High-End Real Setting: Situated in a sunlit architectural space (luxury terrace, sun-drenched penthouse lounge, or minimalist salon with genuine architectural depth and 35mm filmic focus). True ambient light, organic shadows, natural matte textures. Absolutely NO plastic CGI gloss, NO neon video-game sheen, and NO sterile virtual voids.

CONTINUOUS SPEECH & CINEMATIC B-ROLL:
- Product/Property Title: "${productTitle}"
- Scene Visual Action: "${sceneVisuals}"
- Reference Product Photos:
${descriptionsText}
- Spoken Dialogue: Spans smoothly across the 15-second scene without awkward abrupt stops.
- Graceful Camera Flow: Camera transitions gracefully between the presenter and smooth, cinematic B-roll angles showcasing the architectural craftsmanship and textures from reference photos (Images 2..${convertedRefImages.length}).

CINEMATOGRAPHY & GRADE:
- Shot on 35mm anamorphic camera, subtle organic film grain, shallow depth of field, warm ambient daylight, true-to-life skin textures with realistic micro-pores. 9:16 portrait ratio.
- STRICT NO TEXT: Absolutely NO on-screen captions, NO text, NO titles, NO subtitles, NO watermarks.

Output ONLY the raw final prompt text in 3-4 vivid sentences (90-130 words). Do NOT use markdown code blocks or quotes.`;

                    let promptText = "";
                    // Primary: DeepSeek v4-flash for Video Scene Prompt Generation
                    try {
                        console.log(`[Grok Pipeline] Synthesizing Hyper-Realistic Avatar prompt for scene ${i + 1} with DeepSeek v4-flash...`);
                        const dsRes = await callDeepSeekWithUsage(avatarScenePromptGen);
                        promptText = dsRes.text.trim();
                    } catch (dsErr: any) {
                        console.warn(`[Grok Pipeline] DeepSeek notice for scene ${i + 1}: ${dsErr.message}. Trying Gemini fallback...`);
                    }

                    if (!promptText) {
                        try {
                            const res = await generateText({
                                model: google('gemini-3.5-flash'),
                                prompt: avatarScenePromptGen
                            });
                            promptText = res.text.trim();
                        } catch (genErr) {
                            console.warn(`[Grok Pipeline] Avatar prompt generation fallback for scene ${i + 1}:`, genErr);
                        }
                    }

                    if (!promptText) {
                        promptText = `The presenter shown in Image 1 is the main character and is in smooth, natural motion from the very first frame at second 0.0 with zero freeze. Standing in an elegant medium chest-up shot in an authentic sunlit architectural room with 35mm shallow depth of field, with calm, understated facial expressions and natural conversational poise, she speaks directly to the viewer in a warm, refined ${isIndianAccent ? 'Indian English' : 'human'} voice with natural conversational cadence and flawless lip sync saying: "${sceneDialogue}". The shot flows seamlessly with smooth camera reveals highlighting ${sceneVisuals || productTitle} from the reference photos while her speech continues naturally. 35mm filmic cinema lighting, realistic skin texture, 9:16 portrait ratio, crisp natural human voice. Strictly NO static photo freeze, NO exaggerated facial grimaces, NO robotic stiffness, NO CGI plastic sheen, and NO on-screen text or subtitles.`;
                    }

                    if (!promptText.toLowerCase().includes('second 0') && !promptText.toLowerCase().includes('second 0.0')) {
                        promptText = `From the very first frame at second 0.0, the presenter in Image 1 is in fluid active motion and speaks immediately without any static freeze. ${promptText}`;
                    }
                    if (!promptText.toLowerCase().includes('image 1') && !promptText.toLowerCase().includes('image_1')) {
                        promptText = `The presenter shown in Image 1 is the main character. ${promptText}`;
                    }
                    if (!promptText.toLowerCase().includes('human voice') && !promptText.toLowerCase().includes('natural voice') && !promptText.toLowerCase().includes('indian english')) {
                        promptText += ` Authentic, natural ${isIndianAccent ? 'Indian English' : 'human'} speaking voice with warm conversational inflection, organic pauses, and perfectly synced lips. Strictly NO robotic tone.`;
                    }
                    return promptText;
                } else {
                    const targetEthnicity = extrapolateEthnicity(profile, property, customInstructions);
                    const customInstructionsBlock = (customInstructions && customInstructions !== 'None') 
                        ? `\nUSER CUSTOM INSTRUCTIONS & MANDATORY CREATIVE DIRECTION (HIGHEST PRIORITY):\n"${customInstructions}"\n[CRITICAL DIRECTIVE: You MUST strictly prioritize and weave the above user instructions into the visual cuts, product demonstration, and pacing!]\n`
                        : '';

                    const showcaseScenePromptGen = `You are an elite architectural commercial cinematographer directing a luxury commercial film.
Write a cinematic, highly atmospheric, premium 9:16 commercial video prompt for Scene ${i + 1} of ${requiredClips} for Grok Imagine 1.5.
${customInstructionsBlock}
PRODUCT / PROPERTY CONTEXT:
- Business/Product Title: "${productTitle}"
- Product Description & Context: "${productContext.slice(0, 400)}"
- Reference Images (Visual Anchor):
${descriptionsText}

SCRIPT SCENE ${i + 1} DIRECTIVES:
- Visual Action: "${sceneVisuals}"

CASTING & HUMAN INCLUSION DIRECTIVE (CRITICAL):
- Context-Driven Human Inclusion: Unless explicitly instructed by the user, human presence should ONLY be included if it naturally elevates the visual composition (such as an ambient silhouette enjoying coffee by a terrace window or an elegant resident passing quietly through a sunlit foyer). If the concept is purely architectural, interior-focused, or product-driven, KEEP THE CAMERA STRICTLY FOCUSED on the magnificent architecture, space, and fine textures without forcing unnecessary people into the scene.
- Understated Demeanour: Any people appearing in the frame must have calm, relaxed, understated emotions. STRICTLY NO exaggerated facial grimaces, NO theatrical gasping, NO aggressive grinning, and NO uncanny valley dolls.

CINEMATIC LUXURY FILMMAKING (ZERO AI / CGI SHEEN):
1. 35MM CINEMATIC FILM AESTHETIC (ANTI-AI SHEEN):
   - Shot on 35mm cinema lens, subtle organic film grain, natural depth of field, authentic daylight pouring through expansive glass windows, soft room shadows, and tasteful, muted color grading.
   - STRICTLY NO CGI, NO 3D video game render sheen, NO plastic artificial gloss, NO oversaturated neon colors, and NO cartoonish smoothness. Must look like authentic filmed live-action documentary or luxury architectural cinema.
2. SMOOTH ARCHITECTURAL STEADICAM & GIMBAL MOTION:
   - Begin smoothly from second 0. Use graceful, deliberate cinematic camera movements: slow steadycam push-ins, majestic architectural reveals, and elegant rack focus that showcase the physical materials (matte hardwoods, Italian marble, woven textiles). Avoid frantic or chaotic cut pacing.
3. STRICT NO VOICEOVER / NO SPOKEN DIALOGUE IN VIDEO ENGINE:
   - The video engine must contain STRICTLY ZERO voiceover, NO spoken speech, NO spoken dialogue, and NO talking heads. Pure visual cinematography.
4. NO ON-SCREEN TEXT OR WATERMARKS:
   - Absolutely NO text, NO titles, NO subtitles, NO captions, and NO watermarks anywhere in the video.

Output ONLY the raw final prompt text in 3-4 vivid sentences (90-130 words). Do NOT use markdown code blocks or quotes.`;

                    let synthesized = "";
                    // Primary: DeepSeek v4-flash for Non-Avatar scene prompt
                    try {
                        console.log(`[Grok Pipeline] Synthesizing Non-Avatar prompt for scene ${i + 1} with DeepSeek v4-flash...`);
                        const dsRes = await callDeepSeekWithUsage(showcaseScenePromptGen);
                        synthesized = dsRes.text.trim();
                    } catch (dsErr: any) {
                        console.warn(`[Grok Pipeline] DeepSeek notice for non-avatar scene ${i + 1}: ${dsErr.message}. Trying Gemini...`);
                    }

                    if (!synthesized) {
                        try {
                            const res = await generateText({
                                model: google('gemini-3.5-flash'),
                                prompt: showcaseScenePromptGen
                            });
                            synthesized = res.text.trim();
                        } catch (genErr) {
                            console.warn(`[Grok Pipeline] Non-Avatar prompt generation fallback for scene ${i + 1}:`, genErr);
                            synthesized = `The scene opens smoothly from second 0 with a cinematic 35mm camera push-in showcasing "${productTitle}" in soft natural daylight, gliding gracefully to reveal premium architectural finishes, textured materials, and high-ceiling spaces from the reference photos, concluding with a serene wide-angle perspective. Shot on 35mm anamorphic cinema lens, natural daylight, organic film grain, authentic live-action architectural realism, 9:16 portrait aspect ratio. Strictly NO CGI or 3D render sheen, NO plastic artificial gloss, NO exaggerated human emotions, NO voiceover, NO spoken dialogue, and NO talking heads. Absolutely NO text, NO titles, or overlays of any kind.`;
                        }
                    }

                    if (!synthesized.toLowerCase().includes('starts immediately from second 0') && !synthesized.toLowerCase().includes('opens smoothly from second 0') && !synthesized.toLowerCase().includes('starts from second 0')) {
                        synthesized = `The scene opens smoothly from second 0 with a cinematic camera move where... ${synthesized}`;
                    }
                    if (!synthesized.toLowerCase().includes(targetEthnicity.toLowerCase())) {
                        synthesized += ` Any featured people or residents are authentic ${targetEthnicity}.`;
                    }
                    return synthesized;
                }
            });
            prompts = await Promise.all(promptPromises);
        } else {
            // Extrapolate ethnicity based on where the business is based
            const extrapolatedEthnicity = extrapolateEthnicity(profile, property, customInstructions);
            
            const profileDesc = presenterType === 'video' ? profile.character_description : (presenterType === 'avatar' ? profile.avatar_description : null);

            // Character description — fed directly to Gemini
            const characterDescription = presenterType !== 'none'
                ? (profileDesc || `a sophisticated, elegantly styled ${extrapolatedEthnicity} commercial presenter with understated, calm poise and authentic, relaxed natural expressions`)
                : `a sophisticated, elegantly styled ${extrapolatedEthnicity} host with understated, calm poise and authentic natural expressions`;

            const promptPromises = scenes.map(async (scene: any, i: number) => {
                const characterAppearanceText = isCharacterVideo
                     ? `Use reference video ONLY for character facial appearance and identity consistency.\n\n${referenceAudioUrl ? "Use reference audio ONLY for voice characteristics.\n\n" : ""}Duration: 15 seconds\nAspect Ratio: 9:16`
                     : `Use Image 1 reference photo ONLY for character facial appearance, identity consistency, and styling.\n\n${referenceAudioUrl ? "Use reference audio ONLY for voice characteristics.\n\n" : ""}Duration: 15 seconds\nAspect Ratio: 9:16`;

                const synthesisPrompt = `You are an elite video generation prompt engineer for high-end commercial live-action video production.
Your task is to write a cohesive, concise cinematic prompt (around 120-150 words) for a 15-second commercial video scene.

CREATOR CHARACTER:
- Identity Reference: Image 1 is the exact avatar presenter photo. Faithfully clone and preserve their exact facial features, hair, skin tone, and persona from Image 1.
- Description: "${characterDescription}"

SCENE DETAILS:
- Dialogue: "${scene.dialogue}"
- Visuals/Camera: "${scene.visuals || 'medium chest-up shot looking directly at the camera with understated natural presence'}"

Write the prompt following this exact structure and length:
1. Cloning: "Use Image 1 to faithfully clone the person's face, identity, hairstyle, skin tone, clothing, and natural appearance. The presenter in the video must look identical to Image 1 throughout the entire clip. Deliver the speech in an authentic, warm, refined, and natural human voice with nuanced conversational cadence, organic pauses, and quiet confidence (strictly NO robotic AI tone)."
2. Setting/Camera/Actions: Describe the scene setting and actions. You MUST strictly base this description on the scene visuals instruction: "${scene.visuals || 'medium chest-up shot'}". The presenter speaks continuously across the 15 seconds with subtle, natural micro-movements in a 35mm filmic space. If product B-rolls are shown, the speech continues seamlessly over the visuals with zero dead air.
3. Video specifications: "There should be no text captions on screen. Generate a highly photorealistic video with natural film grain, 35mm depth of field, and accurate lip synchronization. The speaker maintains relaxed, natural eye contact, subtle head movements, and quiet confident posture. Deliver the dialogue like a trusted, sophisticated advisor. Keep the speech natural and human throughout the entire 15 seconds. STRICTLY AVOID plastic CGI sheen, exaggerated grins, or dramatic cartoonish acting."
4. Dialogue: Add a newline, then "Dialogue", then a newline, then print the exact dialogue wrapped in quotes.
For example:
Dialogue

"${scene.dialogue}"

Output ONLY the raw final prompt text. Do NOT wrap it in markdown code blocks or backticks.`;

                let seedancePrompt = "";
                try {
                    console.log(`[Generate API] Generating prompt for scene ${i + 1} with primary model: DeepSeek v4-flash`);
                    const dsRes = await callDeepSeekWithUsage(synthesisPrompt);
                    seedancePrompt = dsRes.text.trim();
                } catch (dsErr: any) {
                    console.warn(`[Generate API] DeepSeek notice for scene ${i + 1}: ${dsErr.message}. Trying Gemini fallback...`);
                }

                if (!seedancePrompt) {
                    try {
                        const res = await generateText({
                            model: google('gemini-3.5-flash'),
                            prompt: synthesisPrompt,
                        });
                        seedancePrompt = res.text.trim();
                    } catch (fallbackErr: any) {
                        console.error(`[Generate API] Prompt synthesis failed for scene ${i + 1}:`, fallbackErr);
                    }
                }

                if (seedancePrompt) return seedancePrompt;

                const targetImageLabel = (avatarUrl && !isCharacterVideo) ? "Image_2" : "Image_1";
                const cleanFallbackDialogue = scene.dialogue;
                return `${characterAppearanceText}\n\nThe presenter shown in Image 1 stands in a detailed medium chest-up shot looking directly into the camera in a warm, premium setting.\nShe speaks continuously throughout the scene in an authentic, warm human voice with natural conversational cadence saying:\n"${cleanFallbackDialogue}"\nThe camera dollies smoothly, transitioning dynamically to showcase the property features matching ${targetImageLabel} while her speech continues without interruption.\nPhotorealistic.\nUltra-realistic human motion.\nNatural body language.\nPerfect lip synchronization.\nContinuous dialogue with zero dead air.\nSmooth camera movement.\nCinematic lighting.\nNo AI artifacts.\nHigh-end commercial production quality.\n15-second continuous shot.`;
            });
            prompts = await Promise.all(promptPromises);
        }

        /**
         * THE CREATION TAB IS WHERE MOST CREATIVES ARE MADE, AND IT HAD NO BRAND KIT EITHER.
         *
         * Customer, looking at a Black Friday poster made here: "Still not taking the brand guidelines ... This was done
         * in the creation section only." The brand kit was wired into the agent's image tools, so agent-made images
         * followed it while the Creation tab — the path most owners actually use — kept generating from its own
         * industry-vocabulary prompt with a palette the model chose.
         *
         * So the kit is appended to every prompt this route produces, image or video, before anything is launched.
         */
        if (prompts.length) {
            const brandKit = await brandKitFor(supabaseAdmin as any, targetUserId);
            if (brandKit.rules) {
                prompts = prompts.map((p) =>
                    `${p}\n\nBRAND LOCK — this business's own design system, which outranks generic styling:\n${brandKit.rules}`
                );
                console.log(`[Video Generate] Brand lock applied to ${prompts.length} prompt(s): ${brandKit.sources.join(', ')}`);
            } else {
                console.log('[Video Generate] No brand kit on file for this account (no colour, no rules) — prompts unchanged.');
            }
        }
        if (body.preview === true) {
            console.log(`[Video Generate] Preview mode. Returning synthesized prompts without starting tasks.`);
            return NextResponse.json({
                success: true,
                prompts
            });
        }

        // --- CREDITS CHECK & DEDUCTION ---
        /**
         * Bill for the clips that will actually be generated.
         *
         * This read `body.duration` — the length the owner typed — so once the video is extended to
         * cover a longer voiceover (see the length plan above), a 4-clip render would have been
         * reserved and charged as 3 clips. `prompts.length` is the number of tasks launched and the
         * provider bills in 15-second blocks, so it is the only honest figure here.
         */
        const requiredClipCount = Math.max(1, prompts.length || Math.ceil((Number(body.duration) || 15) / 15));
        const totalDurationForCredits = requiredClipCount * 15;
        totalCreditsRequired = requiredClipCount * 50; // 50 credits per 15 sec video (e.g., 45s = 150 credits)
        const { hasEnoughCredits, deductCredits, addCredits } = await import('@/utils/credits');
        const hasCredits = await hasEnoughCredits(supabaseAdmin, targetUserId, totalCreditsRequired);
        if (!hasCredits) {
            await refundLimit(targetUserId, 'videos');
            return NextResponse.json({ 
                error: `Insufficient credits. You need at least ${totalCreditsRequired} Nobo Credits to generate this ${totalDurationForCredits}-second video.` 
            }, { status: 402 });
        }

        const creditsDeducted = await deductCredits(
            supabaseAdmin, 
            targetUserId, 
            totalCreditsRequired, 
            'ai_generation', 
            `AI Video Generation (${prompts.length} x 15s clips) - ${script.title || 'Video'}`
        );
        if (!creditsDeducted) {
            await refundLimit(targetUserId, 'videos');
            return NextResponse.json({ error: 'Failed to process credit deduction.' }, { status: 500 });
        }
        creditsDeductedSuccess = true;

        // 4. Create Placeholder Asset (Spinning Card) in Supabase
        const initialAudioUrl = body.audioUrl || null;
        const { data: newAsset, error: newAssetError } = await supabaseAdmin
            .from('assets')
            .insert({
                user_id: targetUserId,
                property_id: propertyId || null,
                type: 'video',
                status: 'Processing',
                url: 'https://designs.adrolls.in/processing', // Temporary URL
                caption: script.finalCaption || `${script.title}\n\n${script.dialogue}`,
                metadata: {
                    isAvatar: isAvatarPresenter,
                    presenterType: presenterType,
                    videoModel: videoModel,
                    audioUrl: initialAudioUrl
                },
                created_at: new Date().toISOString()
            })
            .select()
            .single();

        if (newAssetError || !newAsset) {
            console.error("Placeholder creation failed:", newAssetError);
            await refundLimit(targetUserId, 'videos');
            return NextResponse.json({ error: "Failed to initialize video asset" }, { status: 500 });
        }

        // --- BASE URL DETECTION FOR WEBHOOKS ---
        const forwardedHost = request.headers.get('x-forwarded-host');
        const forwardedProto = request.headers.get('x-forwarded-proto') || 'https';
        const requestOrigin = new URL(request.url).origin;
        const publicUrl = process.env.NEXT_PUBLIC_APP_URL;

        let baseUrl = requestOrigin;
        if (forwardedHost && !forwardedHost.includes('localhost')) {
            baseUrl = `${forwardedProto}://${forwardedHost}`;
        } else if (!requestOrigin.includes('localhost')) {
            baseUrl = requestOrigin;
        } else if (publicUrl && publicUrl.startsWith('http')) {
            baseUrl = publicUrl;
        }

        const callbackUrl = `${baseUrl}/api/video/callback`;

        console.log(`[Video Generate] Source Origin: ${requestOrigin}, Selected Base: ${baseUrl}`);
        console.log(`[Video Generate] Using callback URL: ${callbackUrl}`);
        
        if (baseUrl.includes('localhost')) {
            console.warn("[Video Generate] WARNING: Using localhost for callback! Kie.ai will NOT be able to reach your server.");
        }

        const audioUrl = body.audioUrl || null;

        // 5. Launch Tasks based on Model (Seedance vs Grok)
        const taskIds: string[] = [];
        const launchErrors: string[] = [];

        if (videoModel === 'grok') {
            console.log(`[Video Generate] Running GROK IMAGINE 1.5 pipeline for target user ${targetUserId}... (isAvatar: ${isAvatarPresenter})`);

            let grokAudioUrl: string | null = audioUrl || null;

            /**
             * AN AVATAR SPEAKS ITS OWN LINES. TTS IS FOR EVERYTHING ELSE.
             *
             * The owner's report: "when an avatar is selected then the tts should not be run, then the avatar
             * is supposed to speak the dialogues from the prompt not tts, the tts works only when the avatar is
             * not selected". Both tracks used to run: this block synthesised a full Gemini voiceover for
             * BOTH modes ("...for BOTH Avatar and Non-Avatar videos" said the comment), and the callback then
             * muxed that voiceover over shots in which the avatar was already speaking — two voices, one of
             * them a narrator reading the avatar's own dialogue.
             *
             * What makes the avatar speak is the prompt, not a voice track: the per-shot brief carries the
             * line and instructs the model to say it with synced lips (see `avatarScenePromptGen`, "flawless
             * lip synchronization saying: ..."). So in avatar mode no voiceover is requested at all, and
             * `audioUrl: 'none'` is written so `resolveVoiceoverAudio` returns null and nothing is muxed —
             * including its on-the-fly fallback synthesis, which would otherwise quietly put a narrator back
             * on top. Non-avatar mode is untouched: it keeps the studio voiceover this pipeline was built on.
             */
            const metadataMerge = async (patch: Record<string, unknown>) => {
                // Merge, never replace: the previous write here dropped `videoModel` and `presenterType` from
                // the asset's metadata every time a voiceover was attached, and the callback then had to cope
                // with an asset that no longer knew which pipeline produced it.
                const { data: current } = await supabaseAdmin
                    .from('assets')
                    .select('metadata')
                    .eq('id', newAsset.id)
                    .maybeSingle();
                const existing =
                    typeof (current as any)?.metadata === 'string'
                        ? JSON.parse((current as any).metadata)
                        : ((current as any)?.metadata || {});
                await supabaseAdmin
                    .from('assets')
                    .update({ metadata: { ...existing, ...patch } })
                    .eq('id', newAsset.id);
            };

            if (isAvatarPresenter) {
                grokAudioUrl = null;
                await metadataMerge({ audioUrl: 'none', isAvatar: true, audioMode: 'avatar_speaks' });
                console.log(
                    '[Video Generate] Avatar presenter: NO TTS requested. The avatar speaks the dialogue written ' +
                        'into its shot prompts; the asset is marked audioUrl=none so no separate audio track is muxed.'
                );
            } else if (!grokAudioUrl && script.dialogue && script.dialogue.trim().length > 10) {
                try {
                    const isIndianVoice = body.accent === 'indian' || body.voiceAccent === 'indian' || body.language === 'english_in' || (!body.accent && (body.language === 'hinglish' || body.language === 'hindi' || body.language === 'punjabi' || body.language === 'tamil' || body.language === 'telugu' || body.language === 'kannada' || body.language === 'marathi' || body.language === 'bengali' || body.language === 'gujarati'));
                    const speakerName = body.grokVoice || 'Aoede';
                    const ttsScene = isIndianVoice
                        ? "A confident, polished Indian voiceover artist speaking fluent Indian English in a professional recording studio. Warm, clear, enthusiastic, natural Indian vocal cadence, and convincing tone for a high-converting commercial."
                        : "A professional commercial voiceover studio with warm, clear, and engaging tonality.";
                    const ttsContext = isIndianVoice
                        ? "High converting luxury marketing video commercial with natural Indian English delivery"
                        : "High converting commercial marketing video";

                    console.log(`[Video Generate] Launching asynchronous Gemini TTS voiceover for the NO-AVATAR video (Speaker: ${speakerName}, Accent: ${isIndianVoice ? 'Indian' : 'American'})...`);
                    const { taskId: ttsTaskId } = await createGeminiTTS({
                        dialogueText: script.dialogue.trim(),
                        speakerName,
                        style: '',
                        scene: ttsScene,
                        sampleContext: ttsContext
                    });
                    if (ttsTaskId) {
                        console.log(`[Video Generate] Gemini TTS task launched: ${ttsTaskId}`);
                        grokAudioUrl = `tts:${ttsTaskId}`;
                        await metadataMerge({ audioUrl: grokAudioUrl, isAvatar: false, audioMode: 'voiceover' });
                    }
                } catch (ttsErr: any) {
                    console.warn('[Video Generate] Asynchronous TTS voiceover launch warning:', ttsErr.message);
                }
            } else if (grokAudioUrl) {
                await metadataMerge({ audioUrl: grokAudioUrl, isAvatar: isAvatarPresenter });
            }

            console.log(`[Grok Pipeline] Launching ${prompts.length} Grok scene clips with ${convertedRefImages.length} input image(s)...`);

            const grokLaunchPromises = prompts.map(async (promptText, index) => {
                console.log(`[Video Generate] Launching Grok Imagine task ${index + 1}/${prompts.length}...`);

                const { taskId, error: grokError } = await createGrokVideoTask({
                    prompt: promptText,
                    imageUrls: convertedRefImages,
                    aspectRatio: "9:16",
                    resolution: "480p",
                    duration: 15,
                    callBackUrl: callbackUrl
                });

                if (grokError || !taskId) {
                    launchErrors.push(grokError || `Grok Scene ${index + 1} task failed to launch`);
                } else {
                    taskIds[index] = taskId;
                    console.log(`[Video Generate] Launched Grok task ${index + 1}: ${taskId}`);
                }
            });

            await Promise.all(grokLaunchPromises);

            if (launchErrors.length > 0 || taskIds.filter(Boolean).length !== prompts.length) {
                await supabaseAdmin.from('assets').delete().eq('id', newAsset.id);
                await refundLimit(targetUserId, 'videos');
                await addCredits(supabaseAdmin, targetUserId, totalCreditsRequired, 'ai_generation', `Refund: Grok Video Generation failed to launch`);
                creditsDeductedSuccess = false;

                return NextResponse.json({ error: launchErrors.join(', ') || "Failed to start Grok video generation" }, { status: 500 });
            }

            // Save records in video_tasks table
            const insertPromises = taskIds.map(async (taskId, index) => {
                const { error: insertErr } = await supabaseAdmin
                    .from('video_tasks')
                    .insert({
                        id: crypto.randomUUID(),
                        user_id: targetUserId,
                        property_id: propertyId || null,
                        asset_id: newAsset.id,
                        prompts: prompts,
                        current_index: index,
                        last_task_id: taskId,
                        last_successful_task_id: convertedRefImages[0] || null,
                        aspect_ratio: "9:16",
                        status: 'Processing',
                        audio_url: grokAudioUrl || null,
                        video_model: 'grok',
                        final_caption: script.finalCaption || null
                    });
                if (insertErr) {
                    console.error(`[Video Generate] Failed to insert video_tasks row for scene ${index + 1}:`, insertErr);
                }
            });

            await Promise.all(insertPromises);

            return NextResponse.json({
                success: true,
                assetId: newAsset.id,
                taskIds,
                message: `${prompts.length}-clip Grok Imagine 1.5 ${isAvatarPresenter ? 'Avatar' : 'Voiceover'} video generation started.`
            });

        } else {
            // 5. Launch Bytedance Seedance 2.0 Fast tasks in parallel
            const launchPromises = prompts.map(async (promptText, index) => {
                const payload: any = {
                    model: "bytedance/seedance-2-fast",
                    callBackUrl: callbackUrl,
                    input: {
                        prompt: `${promptText} Absolutely NO text, NO titles, NO on-screen captions, NO lower thirds, NO text overlays, or subtitles of any kind.`,
                        aspect_ratio: "9:16",
                        duration: 15,
                        generate_audio: true,
                        resolution: "480p",
                        nsfw_checker: true,
                        web_search: false
                    }
                };
                
                if (convertedRefImages.length > 0) {
                    payload.input.reference_image_urls = convertedRefImages.slice(0, 9);
                }
                
                if (referenceVideoUrls.length > 0) {
                    payload.input.reference_video_urls = referenceVideoUrls;
                }

                if ((isCharacterVideo || isAvatarPhoto) && useUploadedAudio && referenceAudioUrl) {
                    payload.input.reference_audio_urls = [referenceAudioUrl];
                }
                
                console.log(`[Video Generate] Launching Kie task for Scene ${index + 1}...`);
                const { taskId, error: kieError } = await createKieTask(payload);
                if (kieError || !taskId) {
                    launchErrors.push(kieError || `Scene ${index + 1} task failed to launch`);
                } else {
                    taskIds[index] = taskId;
                }
            });
            
            await Promise.all(launchPromises);
            
            if (launchErrors.length > 0 || taskIds.filter(Boolean).length !== prompts.length) {
                await supabaseAdmin.from('assets').delete().eq('id', newAsset.id);
                await refundLimit(targetUserId, 'videos');
                await addCredits(supabaseAdmin, targetUserId, totalCreditsRequired, 'ai_generation', `Refund: AI Video Generation failed to launch`);
                creditsDeductedSuccess = false;

                return NextResponse.json({ error: launchErrors.join(', ') || "Failed to start parallel video generations" }, { status: 500 });
            }

            const insertPromises = taskIds.map((taskId, index) => {
                return supabaseAdmin
                    .from('video_tasks')
                    .insert({
                        id: crypto.randomUUID(),
                        user_id: targetUserId,
                        property_id: propertyId || null,
                        asset_id: newAsset.id,
                        prompts: prompts,
                        current_index: index,
                        last_task_id: taskId,
                        last_successful_task_id: avatarUrl,
                        aspect_ratio: "9:16",
                        status: 'Processing',
                        audio_url: referenceAudioUrl || audioUrl || null,
                        final_caption: script.finalCaption || null
                    });
            });
            
            await Promise.all(insertPromises);

            return NextResponse.json({ 
                success: true, 
                assetId: newAsset.id,
                taskIds, 
                message: `${prompts.length}-clip parallel Seedance 2.0 Fast video generation started.` 
            });
        }

    } catch (error: any) {
        console.error("Video Generate Error:", error);
        if (creditsDeductedSuccess) {
            try {
                await refundLimit(targetUserId, 'videos');
                const { addCredits } = await import('@/utils/credits');
                await addCredits(supabaseAdmin, targetUserId, totalCreditsRequired, 'ai_generation', `Refund: AI Video Generation failed`);
            } catch (refundErr) {
                console.error("Failed to refund credit/limit in catch block:", refundErr);
            }
        }
        return NextResponse.json({ error: error.message }, { status: 500 });
    }
}
