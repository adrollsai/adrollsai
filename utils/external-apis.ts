import crypto from 'crypto';
import { generateText } from 'ai';
import { google } from '@ai-sdk/google';
import { MEDIA_MODELS } from '../lib/agent/media-models';
import { DEFAULT_IMAGE_RATIO, providerImageRequest } from '../lib/agent/media-ratios';
import { markGeminiOutOfCredit } from '../lib/voice/gemini-credit-gate';

/**
 * Read the Kie key lazily, per call.
 *
 * This module is imported by agent tools, workers and scripts, some of which
 * initialise before the environment is loaded. A module-level
 * `const KIE_API_KEY = process.env.KIE_API_KEY` captures an empty string at
 * import time and then every generation fails with "KIE_API_KEY is not
 * configured" even though the key is present.
 */
const kieApiKey = () => process.env.KIE_API_KEY;
const KIE_CREATE_TASK_URL = "https://api.kie.ai/api/v1/jobs/createTask";
const KIE_VEO_GENERATE_URL = "https://api.kie.ai/api/v1/veo/generate";
const KIE_VEO_EXTEND_URL = "https://api.kie.ai/api/v1/veo/extend";
const FACEBOOK_GRAPH_URL = "https://graph.facebook.com/v19.0";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

/**
 * Interface for the Kie AI Task Response to prevent null-pointer errors.
 */
interface KieTaskResponse {
  code: number;
  msg: string;
  data?: {
    taskId: string;
    status?: string;
    url?: string;
  };
  error?: string;
}

/**
 * Helper to fetch with retry logic for rate limits (429 or Meta Error Codes)
 */
async function fetchWithRetry(url: string, options: any, maxRetries = 3): Promise<Response> {
    let retries = 0;
    while (retries < maxRetries) {
        const response = await fetch(url, options);
        
        // 1. Handle standard HTTP 429
        if (response.status === 429) {
            const waitTime = Math.pow(2, retries) * 2000 + Math.random() * 1000;
            console.log(`[Rate Limit] Hit 429, retrying in ${waitTime}ms...`);
            await new Promise(resolve => setTimeout(resolve, waitTime));
            retries++;
            continue;
        }

        // 2. Handle Meta-Specific Rate Limits (Status 400/403 with error codes 4, 17, 32)
        if (!response.ok) {
            try {
                const clone = response.clone();
                const errorData = await clone.json();
                const metaErrorCode = errorData.error?.code;
                const metaErrorMsg = errorData.error?.message || "";

                if ([4, 17, 32, 613].includes(metaErrorCode) || metaErrorMsg.includes("request limit reached")) {
                    const waitTime = Math.pow(2, retries) * 3000 + Math.random() * 1000;
                    console.warn(`[Meta Rate Limit] Code ${metaErrorCode} hit. Retrying in ${waitTime}ms... (Attempt ${retries + 1}/${maxRetries})`);
                    await new Promise(resolve => setTimeout(resolve, waitTime));
                    retries++;
                    continue;
                }
            } catch (e) {
                // Not JSON or other error, proceed to return original response
            }
        }

        return response;
    }
    return fetch(url, options); // Final attempt
}

/**
 * 1. Kie.ai Task Generation (Video/Image/Misc)
 * Updated with robust error handling and standardized return objects.
 */
/**
 * Record model-token spend with the canonical cache-aware price table.
 *
 * Called from every helper that gets token counts back, so a cron job, a
 * dashboard route or an agent tool all end up on the same ledger.
 */
async function meterModelTokens(
    service: 'deepseek' | 'gemini',
    modelName: string,
    promptTokens: number,
    completionTokens: number,
    note?: string
) {
    try {
        const { recordSpend, priceTokensInr } = await import('@/lib/agent/spend');
        const costInr = priceTokensInr(modelName, { input: promptTokens, output: completionTokens });
        await recordSpend({
            service,
            model: modelName,
            units: promptTokens + completionTokens,
            unit: 'token',
            costInr,
            detail: modelName + ': in ' + promptTokens + ', out ' + completionTokens + (note ? ' - ' + note : ''),
        });
    } catch {
        /* metering must never break a model call */
    }
}

/**
 * Open a pending spend record for a Kie task.
 *
 * Kie bills per completed job, and a job can be created then fail, so nothing is
 * charged here: the row is written `pending` with cost 0 and only settled (or
 * voided) when queryKieTask learns the outcome. Every Kie model — TTS, Grok
 * video, AI image, Veo — creates its job through createKieTask, so this one place
 * covers all of them.
 */
const PENDING_KIE = new Map<string, { spendId: string | null; costInr: number; units: number; unit: string; key: string }>();

/** Price a Kie payload without recording anything. Pure, so it is testable. */
export function priceKiePayload(payload: any): { key: string; service: string; costInr: number; units: number; unit: string } {
    const { mediaPrice } = require('@/lib/agent/pricing');
    const model = String(payload?.model || 'unknown');
    const input = payload?.input || {};

    let key = '';
    let units = 1;
    let unit = 'call';
    let service = 'kie_video';

    if (/tts|speech|audio/i.test(model)) {
        const turns = Array.isArray(input?.dialogue_turns) ? input.dialogue_turns : [];
        const chars = turns.reduce((n: number, t: any) => n + String(t?.text || '').length, 0);
        key = 'tts';
        units = Math.max(1, chars) / 1000;
        unit = '1k chars';
        service = 'kie_tts';
    } else if (/image|image-|flare|gpt-image/i.test(model) && !/image-to-video|i2v/i.test(model)) {
        key = 'image';
        units = 1;
        unit = 'image';
        service = 'kie_image';
    } else if (/veo/i.test(model)) {
        // Veo is priced by our own env-overridable rate; Kie quote it per second of
        // output, so the same unit applies.
        key = 'veo-video';
        units = Number(input?.duration) || 8;
        unit = 'second of video';
        service = 'kie_video';
    } else if (/video|imagine|grok/i.test(model)) {
        const res = String(input?.resolution || '720p').toLowerCase();
        const bucket = res.includes('1080') ? '1080p' : res.includes('480') ? '480p' : '720p';
        key = `grok-video:${bucket}`;
        units = Number(input?.duration) || 8;
        unit = 'second of video';
        service = 'kie_video';
    }

    const p = key ? mediaPrice(key) : { each: 0, per: undefined } as any;
    const costInr = p.per !== undefined ? p.per * units : (p.each || 0) * units;
    return { key, service, costInr, units, unit };
}

async function beginKieSpend(payload: any, taskId: string) {
    try {
        const { beginSpend } = await import('@/lib/agent/spend');
        const priced = priceKiePayload(payload);
        const model = String(payload?.model || 'unknown');
        const spendId = await beginSpend({
            service: priced.service as any,
            model,
            units: priced.units,
            unit: priced.unit,
            costInr: 0,
            priced: Boolean(priced.key) && priced.costInr > 0,
            ref: taskId,
            detail: priced.key
                ? `${model} — ${priced.units.toFixed(2)} ${priced.unit}, pending`
                : `${model} — no rate configured`,
            meta: { taskId },
        });
        PENDING_KIE.set(taskId, { spendId, ...priced });
        if (PENDING_KIE.size > 500) {
            const oldest = PENDING_KIE.keys().next().value;
            if (oldest) PENDING_KIE.delete(oldest);
        }
    } catch {
        /* metering must never break task creation */
    }
}

/** Settle a pending Kie record against the real outcome. */
async function settleKieSpend(taskId: string, outcome: 'success' | 'fail', reason?: string) {
    try {
        const { finalizeSpend, voidSpend } = await import('@/lib/agent/spend');
        const pending = PENDING_KIE.get(taskId);
        if (!pending) return;
        PENDING_KIE.delete(taskId);
        if (outcome === 'success') {
            await finalizeSpend(pending.spendId, { costInr: pending.costInr, units: pending.units });
        } else {
            await voidSpend(pending.spendId, reason || 'task failed');
        }
    } catch {
        /* never break polling on billing */
    }
}

export async function createKieTask(payload: any): Promise<{ taskId: string | null; error: string | null }> {
    if (!kieApiKey()) return { taskId: null, error: "KIE_API_KEY is not configured." };
    
    try {
        const response = await fetchWithRetry(KIE_CREATE_TASK_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${kieApiKey()}`
            },
            body: JSON.stringify(payload)
        });

        const result: KieTaskResponse = await response.json();

        if (!response.ok || (result.code !== 0 && result.code !== 200)) {
            return { 
                taskId: null, 
                error: result.msg || result.error || `Kie AI Task creation failed with status ${response.status}` 
            };
        }

        const taskId = result.data?.taskId || null;
        if (taskId) await beginKieSpend(payload, taskId);

        return { 
            taskId, 
            error: null 
        };

    } catch (e: any) {
        return { taskId: null, error: `Network error: ${e.message}` };
    }
}

/**
 * Query task status from Kie.ai (GET /api/v1/jobs/recordInfo)
 */
export async function queryKieTask(taskId: string): Promise<{ state: string; resultUrl: string | null; error: string | null }> {
    if (!kieApiKey()) return { state: 'fail', resultUrl: null, error: "KIE_API_KEY is not configured." };
    
    try {
        const response = await fetchWithRetry(`https://api.kie.ai/api/v1/jobs/recordInfo?taskId=${taskId}`, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${kieApiKey()}`
            }
        });

        const result = await response.json();
        if (!response.ok || (result.code !== 0 && result.code !== 200)) {
            return { state: 'fail', resultUrl: null, error: result.msg || "Query task failed" };
        }

        const data = result.data;
        const rawState = String(data?.state || data?.status || result?.state || result?.status || 'waiting').toLowerCase();
        const isSuccess = ['success', 'succeeded', 'completed', 'done', 'finish'].includes(rawState);
        const isFail = ['fail', 'failed', 'error'].includes(rawState);

        if (isFail) {
            await settleKieSpend(taskId, 'fail', data?.failMsg || data?.error || result?.msg || 'task failed on server');
            return { state: 'fail', resultUrl: null, error: data?.failMsg || data?.error || result?.msg || "Task failed on server" };
        }

        if (isSuccess) {
            let resultUrl: string | null = null;
            if (data?.resultJson) {
                try {
                    const parsed = typeof data.resultJson === 'string' ? JSON.parse(data.resultJson) : data.resultJson;
                    const urls = parsed.resultUrls || parsed.result_urls || parsed.fullResultUrls || parsed.urls;
                    if (Array.isArray(urls) && urls.length > 0) {
                        resultUrl = urls[0];
                    } else if (parsed.url || parsed.imageUrl || parsed.image_url || parsed.video_url || parsed.videoUrl) {
                        resultUrl = parsed.url || parsed.imageUrl || parsed.image_url || parsed.video_url || parsed.videoUrl;
                    } else if (parsed.resultObject?.url) {
                        resultUrl = parsed.resultObject.url;
                    } else if (parsed.audio_url || parsed.audioUrl) {
                        resultUrl = parsed.audio_url || parsed.audioUrl;
                    }
                } catch (e) {
                    console.error("[queryKieTask] Error parsing resultJson:", e);
                }
            }

            // Fallback across all known Kie response structures
            if (!resultUrl) {
                const candidateUrls = data?.response?.resultUrls || data?.resultUrls || data?.result_urls || data?.urls;
                if (Array.isArray(candidateUrls) && candidateUrls.length > 0) {
                    resultUrl = candidateUrls[0];
                } else if (data?.resultUrl || data?.imageUrl || data?.image_url || data?.videoUrl || data?.video_url || data?.url) {
                    resultUrl = data.resultUrl || data.imageUrl || data.image_url || data.videoUrl || data.video_url || data.url;
                } else if (data?.result?.url || data?.result?.imageUrl || data?.result?.image_url) {
                    resultUrl = data.result.url || data.result.imageUrl || data.result.image_url;
                }
            }

            await settleKieSpend(taskId, 'success');
            return { state: 'success', resultUrl, error: null };
        }

        return { state: rawState, resultUrl: null, error: null };

    } catch (e: any) {
        await settleKieSpend(taskId, 'fail', e?.message || 'polling error');
        return { state: 'fail', resultUrl: null, error: e.message };
    }
}

/**
 * Helper to generate voiceover audio with the registry's voice route via Kie.ai.
 *
 * The model id lives in lib/agent/media-models.ts (MEDIA_MODELS.voice) and must
 * not be re-typed here. Callers that need the retry-then-fallback behaviour
 * should wrap this in `withMediaFallback('voice', ...)` and pass the model it
 * hands back; `KIE_TTS_MODEL` still overrides for one-off testing.
 */
export async function createGeminiTTS({
    dialogueText,
    speakerName = "Aoede",
    style = "",
    scene = "A confident, polished Indian voiceover artist speaking fluent Indian English in a professional recording studio. Warm, clear, enthusiastic, natural Indian vocal cadence, and convincing tone for a high-converting commercial.",
    sampleContext = "High converting luxury marketing video commercial with natural Indian English delivery",
    callBackUrl,
    model = process.env.KIE_TTS_MODEL || MEDIA_MODELS.voice.id
}: {
    dialogueText: string;
    speakerName?: string;
    style?: string;
    scene?: string;
    sampleContext?: string;
    callBackUrl?: string;
    model?: string;
}): Promise<{ taskId: string | null; error: string | null }> {
    const payload: any = {
        model,
        input: {
            speakers: [{
                speaker_id: "Speaker 1",
                voice_name: speakerName,
                audio_profile: "",
                style: "", // Always empty string as Kie.ai rejects non-empty style strings with HTTP 422
                pace: "Natural",
                accent: "Neutral"
            }],
            dialogue_turns: [{
                speaker_id: "Speaker 1",
                text: dialogueText
            }],
            temperature: 1,
            scene,
            sample_context: sampleContext
        }
    };

    if (callBackUrl) {
        payload.callBackUrl = callBackUrl;
    }

    return createKieTask(payload);
}

/**
 * Helper to create a video task with the registry's video route via Kie.ai.
 * Supports up to 7 input images simultaneously (image_urls array)
 */
export async function createGrokVideoTask({
    prompt,
    collageImageUrl,
    imageUrls,
    aspectRatio = "9:16",
    resolution = "480p",
    duration = 15,
    callBackUrl,
    model = process.env.KIE_GROK_VIDEO_MODEL || MEDIA_MODELS.video.id
}: {
    prompt: string;
    collageImageUrl?: string;
    imageUrls?: string[];
    aspectRatio?: string;
    resolution?: string;
    duration?: number;
    callBackUrl?: string;
    model?: string;
}): Promise<{ taskId: string | null; error: string | null }> {
    const inputPayload: any = {
        prompt,
        aspect_ratio: aspectRatio,
        resolution,
        duration,      // Range: [1, 15], default is 8. Must be inside input!
        nsfw_checker: true
    };

    if (imageUrls && Array.isArray(imageUrls) && imageUrls.length > 0) {
        // Grok Imagine 1.5 allows up to 7 images in image_urls
        inputPayload.image_urls = imageUrls.filter(u => u && typeof u === 'string' && u.startsWith('http')).slice(0, 7);
    } else if (collageImageUrl) {
        inputPayload.image_urls = [collageImageUrl];
    }

    const payload: any = {
        model,
        input: inputPayload
    };

    if (callBackUrl) {
        payload.callBackUrl = callBackUrl;
    }

    return createKieTask(payload);
}

/**
 * 2. Facebook Posting (Supports both Photos and Videos)
 */
export async function postToFacebook(accessToken: string, mediaUrl: string, caption: string, type: string = 'image', pageId?: string): Promise<any> {
    const isVideo = type === 'video' || !!mediaUrl.toLowerCase().match(/\.(mp4|mov|avi|wmv)(\?|$)/) || mediaUrl.includes('/video/');
    const targetNode = pageId || 'me';
    let cleanMediaUrl = mediaUrl;
    if (cleanMediaUrl.includes('r2.dev/adrolls-storage/')) {
        cleanMediaUrl = cleanMediaUrl.replace('r2.dev/adrolls-storage/', 'r2.dev/');
    }

    if (isVideo) {
        console.log(`[Facebook API] Posting video to Facebook page via /${targetNode}/videos...`);
        const response = await fetch(`${FACEBOOK_GRAPH_URL}/${targetNode}/videos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                access_token: accessToken,
                file_url: cleanMediaUrl,
                description: caption,
            }),
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(`Facebook API Error: ${data.error?.message || response.statusText}`);
        }
        return data;
    } else {
        console.log(`[Facebook API] Posting photo to Facebook page via /${targetNode}/photos...`);
        const response = await fetch(`${FACEBOOK_GRAPH_URL}/${targetNode}/photos`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                access_token: accessToken,
                url: cleanMediaUrl,
                caption: caption,
                message: caption,
                published: true,
            }),
        });
        const data = await response.json();
        if (!response.ok) {
            throw new Error(`Facebook API Error: ${data.error?.message || response.statusText}`);
        }
        return data;
    }
}

/**
 * 3. Instagram Posting (Upgraded with REELS support, Inline Polling & Rate Limit Resilience)
 * NOTE: All polling is done inline (awaited). Fire-and-forget background loops do NOT work
 * on serverless platforms like Vercel Ã¢â‚¬â€ the function context is killed when the response returns.
 */
export async function postToInstagram(accessToken: string, pageId: string, mediaUrl: string, caption: string, type: string = 'image'): Promise<any> {
    // 1. Get IG Account ID
    const igAccountRes = await fetchWithRetry(`${FACEBOOK_GRAPH_URL}/${pageId}?fields=instagram_business_account&access_token=${accessToken}`, {});
    const igAccountData = await igAccountRes.json();
    if (igAccountData.error || !igAccountData.instagram_business_account?.id) {
        throw new Error(`Failed to get IG Account ID: ${igAccountData.error?.message || 'Page not connected to IG'}`);
    }
    const igAccountId = igAccountData.instagram_business_account.id;

    // Enforce Instagram's strict 2200 character limit
    let safeCaption = caption || '';
    if (safeCaption.length > 2190) {
        safeCaption = safeCaption.substring(0, 2187) + '...';
    }

    // 2. Detect Media Type
    const isVideo = type === 'video' || !!mediaUrl.toLowerCase().match(/\.(mp4|mov|avi|wmv)(\?|$)/) || mediaUrl.includes('/video/');
    let cleanMediaUrl = mediaUrl;
    if (cleanMediaUrl.includes('r2.dev/adrolls-storage/')) {
        cleanMediaUrl = cleanMediaUrl.replace('r2.dev/adrolls-storage/', 'r2.dev/');
    }

    const mediaPayload: any = {
        caption: safeCaption,
        access_token: accessToken,
    };

    if (isVideo) {
        mediaPayload.video_url = cleanMediaUrl;
        mediaPayload.media_type = 'REELS'; // Meta Graph API require REELS for video posts
    } else {
        mediaPayload.image_url = cleanMediaUrl;
    }

    // 3. Create Media Container
    console.log(`[Instagram API] Creating IG ${isVideo ? 'REELS' : 'IMAGE'} container...`);
    const containerRes = await fetchWithRetry(`${FACEBOOK_GRAPH_URL}/${igAccountId}/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(mediaPayload),
    });
    const containerData = await containerRes.json();
    if (containerData.error || !containerData.id) {
        throw new Error(`Failed to create IG media container: ${containerData.error?.message || 'Unknown Error'}`);
    }
    const creationId = containerData.id;

    // 4. POLL STATUS INLINE Ã¢â‚¬â€ must be awaited, NOT fire-and-forget
    // Videos (Reels) typically take 30-90s to process on Meta's servers.
    // Images are usually instant but we poll a few times to be safe.
    const maxAttempts = isVideo ? 60 : 10;
    const pollInterval = isVideo ? 5000 : 2000;
    let status = 'IN_PROGRESS';
    let attempts = 0;

    console.log(`[Instagram API] Polling container ${creationId} status (max ${maxAttempts} attempts, ${pollInterval}ms interval)...`);

    while (status !== 'FINISHED' && status !== 'FINISHED_DOWNLOADING' && attempts < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, pollInterval));
        try {
            const statusRes = await fetchWithRetry(`${FACEBOOK_GRAPH_URL}/${creationId}?fields=status_code&access_token=${accessToken}`, {});
            const statusData = await statusRes.json();
            
            if (statusData.status_code) {
                status = statusData.status_code;
            } else if (!isVideo) {
                status = 'FINISHED';
            }

            if (status === 'ERROR') {
                throw new Error(`Instagram processing failed: Meta processing error`);
            }

            if (status === 'FINISHED' || status === 'FINISHED_DOWNLOADING') {
                console.log(`[Instagram API] Container ${creationId} ready after ${attempts + 1} polls.`);
                break;
            }
        } catch (pollErr: any) {
            if (pollErr.message?.includes('Instagram processing failed')) throw pollErr;
            if (!isVideo) { status = 'FINISHED'; break; }
        }
        attempts++;
        if (isVideo && attempts % 5 === 0) {
            console.log(`[Instagram API] Still waiting for Reel processing... (${attempts}/${maxAttempts}, status: ${status})`);
        }
    }

    if (status !== 'FINISHED' && status !== 'FINISHED_DOWNLOADING') {
        throw new Error(`Instagram Reel processing timed out after ${attempts * pollInterval / 1000}s on container ${creationId}.`);
    }

    // 5. Publish Container
    console.log(`[Instagram API] Publishing IG media container ${creationId}...`);
    const publishRes = await fetchWithRetry(`${FACEBOOK_GRAPH_URL}/${igAccountId}/media_publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            creation_id: creationId,
            access_token: accessToken,
        }),
    });
    const publishData = await publishRes.json();
    if (publishData.error) {
        throw new Error(`Failed to publish to Instagram: ${publishData.error?.message || 'Unknown Error'}`);
    }
    console.log(`[Instagram API] Successfully published to Instagram! Post ID: ${publishData.id}`);
    return publishData;
}

/**
 * 3.5 LinkedIn Posting (Official v2 Assets & UGC Posts API with Video & Image support)
 */
export async function postToLinkedin(accessToken: string, authorUrn: string, assetUrl: string, commentary: string, type: string = 'image'): Promise<any> {
    let urn = authorUrn || '';
    if (!urn.startsWith('urn:li:')) {
        urn = `urn:li:person:${urn}`;
    }

    let assetUrn: string | null = null;
    const isVideo = type === 'video' || (assetUrl && (!!assetUrl.toLowerCase().match(/\.(mp4|mov|avi|wmv)(\?|$)/) || assetUrl.includes('/video/')));

    if (assetUrl) {
        try {
            console.log(`[LinkedIn API] Registering media upload for: ${assetUrl}...`);
            const recipe = isVideo ? 'urn:li:digitalmediaRecipe:feedshare-video' : 'urn:li:digitalmediaRecipe:feedshare-image';
            
            const regRes = await fetch('https://api.linkedin.com/v2/assets?action=registerUpload', {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${accessToken}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    registerUploadRequest: {
                        recipes: [recipe],
                        owner: urn,
                        serviceRelationships: [
                            { relationshipType: 'OWNER', identifier: 'urn:li:userGeneratedContent' }
                        ]
                    }
                })
            });
            const regData = await regRes.json();
            if (!regRes.ok || !regData.value?.asset) {
                if (regRes.status === 401 || regData.message?.includes('expired')) {
                    throw new Error('LinkedIn token has expired. Please reconnect LinkedIn in Settings.');
                }
                throw new Error(`LinkedIn registerUpload failed: ${regData.message || JSON.stringify(regData)}`);
            }

            assetUrn = regData.value.asset;
            const uploadUrl = regData.value.uploadMechanism?.['com.linkedin.digitalmedia.uploading.MediaUploadHttpRequest']?.uploadUrl;

            if (uploadUrl) {
                console.log(`[LinkedIn API] Downloading media for binary upload...`);
                const fileRes = await fetch(assetUrl);
                if (!fileRes.ok) throw new Error(`Failed to download media for LinkedIn: ${fileRes.status}`);
                const fileBuffer = Buffer.from(await fileRes.arrayBuffer());

                console.log(`[LinkedIn API] Uploading ${fileBuffer.length} bytes to uploadUrl...`);
                const upRes = await fetch(uploadUrl, {
                    method: 'PUT',
                    headers: {
                        'Authorization': `Bearer ${accessToken}`,
                        'Content-Type': isVideo ? 'application/octet-stream' : 'image/jpeg'
                    },
                    body: fileBuffer
                });
                if (!upRes.ok && upRes.status !== 201 && upRes.status !== 200) {
                    throw new Error(`LinkedIn binary upload failed: HTTP ${upRes.status}`);
                }
                console.log(`[LinkedIn API] Media binary upload succeeded.`);
            }
        } catch (mediaErr: any) {
            console.error(`[LinkedIn API] Media upload error:`, mediaErr.message);
            if (isVideo) throw mediaErr;
            assetUrn = null;
        }
    }

    console.log(`[LinkedIn API] Creating LinkedIn post${assetUrn ? ' with media' : ''}...`);
    const shareMediaCategory = !assetUrn ? 'NONE' : (isVideo ? 'VIDEO' : 'IMAGE');
    const mediaObj = assetUrn ? [{
        status: 'READY',
        description: { text: commentary || 'Media Post' },
        media: assetUrn,
        title: { text: commentary ? commentary.substring(0, 50) : 'Post' }
    }] : undefined;

    const ugcPayload = {
        author: urn,
        lifecycleState: 'PUBLISHED',
        specificContent: {
            'com.linkedin.ugc.ShareContent': {
                shareCommentary: { text: commentary || '' },
                shareMediaCategory,
                ...(mediaObj ? { media: mediaObj } : {})
            }
        },
        visibility: {
            'com.linkedin.ugc.MemberNetworkVisibility': 'PUBLIC'
        }
    };

    const postRes = await fetch('https://api.linkedin.com/v2/ugcPosts', {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
            'X-Restli-Protocol-Version': '2.0.0'
        },
        body: JSON.stringify(ugcPayload)
    });

    const postData = await postRes.json();
    if (!postRes.ok) {
        throw new Error(postData.message || `LinkedIn error ${postRes.status}`);
    }
    console.log(`[LinkedIn API] Successfully published to LinkedIn! Post ID: ${postData.id}`);
    return postData;
}

/**
 * 4. Kie.ai Chat API (Upgraded for Multimodal Vision) - Redirected to Official Gemini
 */
export async function generateKieChat(prompt: string, model: string = "gemini-3-flash-preview", imageUrl?: string): Promise<string> {
    return callGemini(prompt, imageUrl ? [imageUrl] : undefined);
}

/**
 * 5. Gemini Content Generation (Official Google Gemini API via SDK)
 * Upgraded to support multimodal vision (images) and standard models
 */
import { GoogleAIFileManager, FileState } from "@google/generative-ai/server";
import { GoogleGenerativeAI } from "@google/generative-ai";
import { generateContentWithFallback } from "./gemini-fallback";

import { createClient } from "@supabase/supabase-js";

const supabaseAdmin = (process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)
    ? createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
    : null;

let cachedLLMModel: string | null = null;
let lastLLMCacheFetchTime = 0;
const LLM_CACHE_TTL = 10000; // 10 seconds cache

async function getSuperAdminSelectedLLM(): Promise<string> {
    const now = Date.now();
    if (cachedLLMModel && (now - lastLLMCacheFetchTime < LLM_CACHE_TTL)) {
        return cachedLLMModel;
    }

    try {
        if (!supabaseAdmin) return cachedLLMModel || 'deepseek';
        const { data, error } = await supabaseAdmin
            .from('profiles')
            .select('selected_text_llm')
            .eq('role', 'super_admin')
            .limit(1);

        if (!error && data && data.length > 0) {
            const val = data[0].selected_text_llm || 'gemini';
            cachedLLMModel = val;
            lastLLMCacheFetchTime = now;
            return val;
        } else if (error) {
            console.error("[LLM ROUTER] Supabase query error:", error);
        }
    } catch (err) {
        console.error("[LLM ROUTER] Failed to fetch super admin selected LLM:", err);
    }

    // Default fallback to DeepSeek v4-flash for all text tasks
    return cachedLLMModel || 'deepseek';
}

export async function callDeepSeekWithUsage(
    prompt: string,
    options?: { system?: string; maxTokens?: number; temperature?: number; model?: string; timeoutMs?: number }
): Promise<{ text: string; promptTokens: number; completionTokens: number; modelName: string }> {
    const rawApiKey = process.env.DEEPSEEK_API_KEY || '';
    const apiKey = rawApiKey.replace(/^["']|["']$/g, '').trim();
    if (!apiKey) {
        throw new Error("DEEPSEEK_API_KEY environment variable is not set");
    }

    const messages: any[] = [];
    if (options?.system) {
        messages.push({ role: "system", content: options.system });
    }
    messages.push({ role: "user", content: prompt });

    const modelName = options?.model || "deepseek-flash";
    const timeoutMs = options?.timeoutMs || 8000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const response = await fetch("https://api.deepseek.com/chat/completions", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model: modelName,
                messages,
                max_tokens: options?.maxTokens || 8192,
                temperature: options?.temperature ?? 0.35,
                stream: false
            }),
            signal: controller.signal
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`DeepSeek API error: ${response.statusText} - ${errText}`);
        }

        const data = await response.json();
        const text = data.choices?.[0]?.message?.content || "";
        const usage = data.usage || {};
        const promptTokens = usage.prompt_tokens || 0;
        const completionTokens = usage.completion_tokens || 0;
        await meterModelTokens('deepseek', modelName, promptTokens, completionTokens);

        return {
            text,
            promptTokens,
            completionTokens,
            modelName
        };
    } finally {
        clearTimeout(timeoutId);
    }
}

export async function callDeepSeekVisionWithUsage(prompt: string, imageUrls: string[]): Promise<{ text: string; promptTokens: number; completionTokens: number; modelName: string }> {
    const rawApiKey = process.env.DEEPSEEK_API_KEY || '';
    const apiKey = rawApiKey.replace(/^["']|["']$/g, '').trim();
    if (!apiKey) {
        throw new Error("DEEPSEEK_API_KEY environment variable is not set");
    }

    const contentParts: any[] = [{ type: "text", text: prompt }];

    for (const url of imageUrls) {
        if (!url || typeof url !== 'string') continue;
        if (url.startsWith('data:')) {
            contentParts.push({
                type: "image_url",
                image_url: { url }
            });
        } else {
            contentParts.push({
                type: "image_url",
                image_url: { url }
            });
        }
    }

    const response = await fetch("https://api.deepseek.com/chat/completions", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`
        },
        body: JSON.stringify({
            model: "deepseek-flash",
            messages: [
                { role: "user", content: contentParts }
            ],
            stream: false
        })
    });

    if (!response.ok) {
        const errText = await response.text();
        throw new Error(`DeepSeek Vision API error: ${response.statusText} - ${errText}`);
    }

    const data = await response.json();
    const text = data.choices?.[0]?.message?.content || "";
    const usage = data.usage || {};
    const promptTokens = usage.prompt_tokens || 0;
    const completionTokens = usage.completion_tokens || 0;
    await meterModelTokens('deepseek', 'deepseek-flash', promptTokens, completionTokens, 'vision');

    return {
        text,
        promptTokens,
        completionTokens,
        modelName: "deepseek-flash"
    };
}

/**
 * Text goes to DeepSeek; images and video go to Gemini.
 *
 * THE 8-SECOND GUILLOTINE THAT SENT EVERY AD TO GEMINI
 * `callDeepSeekWithUsage` defaults to an 8s timeout, which is right for a latency-sensitive
 * one-liner and wrong for anything that writes long text. Ad copy asks for up to 8192 tokens,
 * takes 10-30s, and was therefore aborted EVERY time — the router logged "DeepSeek failed,
 * falling back to Gemini", and with Gemini's prepaid credits depleted the copy fell through to
 * the static template. Nobody saw an error; the ads just quietly stopped having AI copy.
 *
 * So the timeout is now callable: a path that generates prose passes its own, and everything
 * else keeps the short default that keeps interactive turns snappy.
 */
export async function callGeminiWithUsage(
    prompt: string,
    imageUrls?: string[],
    options?: { timeoutMs?: number; maxTokens?: number; system?: string }
): Promise<{ text: string; promptTokens: number; completionTokens: number; modelName: string }> {
    const deepSeekKey = process.env.DEEPSEEK_API_KEY ? process.env.DEEPSEEK_API_KEY.replace(/^["']|["']$/g, '').trim() : '';

    // 1. Multimodal queries (images/videos)
    if (imageUrls && imageUrls.length > 0) {
        const hasVideo = imageUrls.some(url => {
            if (!url || typeof url !== 'string') return false;
            const lower = url.toLowerCase();
            return lower.startsWith('data:video/') || lower.match(/\.(mp4|mov|avi|wmv|webm)(\?.*)?$/) || lower.includes('/video');
        });

        // Videos must still go to Gemini (DeepSeek Vision only supports static images JPEG, PNG, GIF, WebP)
        if (hasVideo) {
            console.log(`[LLM ROUTER] Video detected in multimodal query, routing to Gemini`);
            return callGeminiWithUsageOriginal(prompt, imageUrls);
        }

        // Multimodal / Image queries: Strictly route to Gemini 3.5/2.5 Flash (highest fidelity, zero DeepSeek credit burn)
        return callGeminiWithUsageOriginal(prompt, imageUrls);
    }

    // 2. Text-only queries: route to DeepSeek v4-flash if DEEPSEEK_API_KEY is configured
    if (deepSeekKey) {
        try {
            console.log(`[LLM ROUTER] Routing text query to DeepSeek v4-flash`);
            return await callDeepSeekWithUsage(prompt, options);
        } catch (err: any) {
            console.warn(`[LLM ROUTER] DeepSeek failed, falling back to Gemini. Error: ${err.message}`);
            return callGeminiWithUsageOriginal(prompt, imageUrls);
        }
    }

    // Default to Gemini
    return callGeminiWithUsageOriginal(prompt, imageUrls);
}

export async function callGeminiWithUsageOriginal(prompt: string, imageUrls?: string[]): Promise<{ text: string; promptTokens: number; completionTokens: number; modelName: string }> {
    const rawKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY || '';
    const geminiKey = rawKey.replace(/^["']|["']$/g, '').trim();
    const fileManager = new GoogleAIFileManager(geminiKey);
    const genAI = new GoogleGenerativeAI(geminiKey);
    
    try {
        const contents: any[] = [prompt];
        
        if (imageUrls && imageUrls.length > 0) {
            for (const url of imageUrls) {
                if (url.startsWith('data:')) {
                    const [header, base64Data] = url.split(',');
                    const mimeType = header.split(':')[1].split(';')[0];
                    
                    contents.push({
                        inlineData: {
                            data: base64Data,
                            mimeType
                        }
                    });
                } else {
                    try {
                        const isVideo = url.toLowerCase().match(/\.(mp4|mov|avi|wmv|webm)$/) || url.includes('video');
                        
                        if (isVideo) {
                            console.log("[Gemini] Video detected, uploading to Google AI File Manager:", url);
                            
                            // 1. Download to Buffer
                            const videoRes = await fetch(url);
                            const videoBuffer = await videoRes.arrayBuffer();
                            
                            // 2. Upload to Google
                            const uploadResult = await fileManager.uploadFile(
                                Buffer.from(videoBuffer), 
                                { mimeType: 'video/mp4', displayName: 'Campaign Video' }
                            );

                            // 3. Wait for file to be ACTIVE
                            let file = await fileManager.getFile(uploadResult.file.name);
                            let attempts = 0;
                            while (file.state === FileState.PROCESSING && attempts < 20) {
                                console.log(`[Gemini] Processing video: ${file.name}... State: ${file.state}`);
                                await new Promise(resolve => setTimeout(resolve, 3000));
                                file = await fileManager.getFile(uploadResult.file.name);
                                attempts++;
                            }

                            if (file.state !== FileState.ACTIVE) {
                                throw new Error(`Video processing failed or timed out: ${file.state}`);
                            }

                            // 4. Use the file URI
                            contents.push({
                                fileData: {
                                    fileUri: file.uri,
                                    mimeType: file.mimeType
                                }
                            });
                        } else {
                            // For images via URL, we have to download them for the native SDK 
                            // or pass them as inlineData if small
                            const imgRes = await fetch(url);
                            const imgBuffer = await imgRes.arrayBuffer();
                            const mimeType = imgRes.headers.get('content-type') || 'image/jpeg';
                            
                            contents.push({
                                inlineData: {
                                    data: Buffer.from(imgBuffer).toString('base64'),
                                    mimeType
                                }
                            });
                        }
                    } catch (e: any) {
                        console.error("Asset processing failed for Gemini:", url, e.message);
                        contents.push(`[Context: Asset at ${url}]`);
                    }
                }
            }
        }

        const result = await generateContentWithFallback(
            genAI,
            contents,
            "gemini-3.5-flash",
            "gemini-3-flash-preview"
        );
        const response = await result.response;
        const text = response.text();
        
        const usage = (response as any).usageMetadata || {};
        const promptTokens = (usage as any).promptTokenCount || 0;
        const completionTokens = (usage as any).candidatesTokenCount || 0;
        const modelName = (response as any).model || "gemini-3.5-flash";
        await meterModelTokens('gemini', modelName, promptTokens, completionTokens);

        return { text, promptTokens, completionTokens, modelName };

    } catch (e: any) {
        console.error("[Gemini Native Error]", e);
        /**
         * TEACH THE DIAL GATE FROM A REAL FAILURE.
         *
         * A 402 from any Gemini caller is proof the wallet is empty, and it is free evidence —
         * far better than waiting for the next phone call to discover it. The gate refuses to
         * place outbound calls while this is true.
         */
        try {
            markGeminiOutOfCredit(String(e?.message || e));
        } catch { /* the gate is optional to this module */ }
        throw new Error(`Gemini Native Error: ${e.message}`);
    }
}

export async function callGemini(
    prompt: string,
    imageUrls?: string[],
    options?: { timeoutMs?: number; maxTokens?: number; system?: string }
): Promise<string> {
    const res = await callGeminiWithUsage(prompt, imageUrls, options);
    return res.text;
}

/**
 * 6. Fetch Lead Forms List
 */
export async function fetchLeadForms(accessToken: string, pageId: string): Promise<any[]> {
    try {
        const response = await fetch(`${FACEBOOK_GRAPH_URL}/${pageId}/leadgen_forms?fields=id,name,status,leads_count,questions{id,label,key,type,options}&limit=100&access_token=${accessToken}`);
        const data = await response.json();
        if (data.error) throw new Error(data.error.message);
        return data.data || [];
    } catch (e: any) {
        throw new Error(`Failed to fetch forms: ${e.message}`);
    }
}

/**
 * 7. Fetch Facebook Leads from Lead Forms
 */
export async function fetchFacebookLeads(accessToken: string, pageId: string, specificFormId?: string): Promise<any[]> {
    try {
        let formsToProcess: any[] = [];
        let formsUrl: string | null = `${FACEBOOK_GRAPH_URL}/${pageId}/leadgen_forms?fields=id,name,status,created_time,leads_count&limit=100&access_token=${accessToken}`;
        
        while (formsUrl && formsToProcess.length < 500) {
            const formsRes: any = await fetch(formsUrl);
            const formsData: any = await formsRes.json();
            if (formsData.error) throw new Error(formsData.error.message);
            if (formsData.data && formsData.data.length > 0) {
                formsToProcess.push(...formsData.data);
            }
            formsUrl = formsData.paging?.next || null;
        }
        
        if (specificFormId) {
            formsToProcess = formsToProcess.filter((f: any) => f.id === specificFormId);
        } else {
            // Sort forms by newest first so newly launched campaign forms are scanned first
            formsToProcess.sort((a: any, b: any) => {
                const timeA = new Date(a.created_time || 0).getTime();
                const timeB = new Date(b.created_time || 0).getTime();
                return timeB - timeA;
            });
            // Filter out old legacy forms that have 0 leads
            formsToProcess = formsToProcess.filter((f: any) => {
                if (typeof f.leads_count === 'number' && f.leads_count > 0) return true;
                if (f.status === 'ACTIVE') return true;
                if (f.created_time) {
                    const ageDays = (Date.now() - new Date(f.created_time).getTime()) / (1000 * 60 * 60 * 24);
                    if (ageDays < 30) return true;
                }
                return false;
            });
        }

        const allLeads = [];
        for (const form of formsToProcess) {
            let nextUrl = `${FACEBOOK_GRAPH_URL}/${form.id}/leads?fields=id,created_time,field_data,ad_id,ad_name,campaign_id&limit=200&access_token=${accessToken}`;
            while (nextUrl) {
                const leadsRes = await fetch(nextUrl);
                const leadsData = await leadsRes.json();
                
                if (leadsData.error) {
                    console.error("Meta Leads API Error:", leadsData.error);
                    throw new Error(`Meta Leads Error: ${leadsData.error.message}`);
                }

                if (leadsData.data && leadsData.data.length > 0) {
                    const formattedLeads = leadsData.data.map((l: any) => {
                        const customFields: Record<string, any> = {}
                        let name = 'Unknown', email = '', phone = ''

                        let firstName = '', lastName = ''
                        l.field_data?.forEach((field: any) => {
                            if (!field.name || !field.values || field.values.length === 0) return;
                            
                            const fn = field.name.toLowerCase()
                            const fv = field.values[0]
                            if (fn.includes('full_name') || fn.includes('fullname') || fn === 'name' || fn.includes('your_name') || fn.includes('your name')) name = fv
                            else if (fn.includes('first_name') || fn.includes('firstname') || fn.includes('first name')) firstName = fv
                            else if (fn.includes('last_name') || fn.includes('lastname') || fn.includes('last name')) lastName = fv
                            else if (fn.includes('email') || fn.includes('e-mail')) email = fv
                            else if (fn.includes('phone') || fn.includes('mobile') || fn.includes('contact') || fn.includes('whatsapp') || fn.includes('tel')) phone = fv
                            else customFields[field.name] = fv
                        })

                        if ((!name || name === 'Unknown') && (firstName || lastName)) {
                            name = `${firstName} ${lastName}`.trim()
                        }

                        if (!name || name === 'Unknown') {
                            if (email) {
                                name = email.split('@')[0]
                            } else if (phone) {
                                name = phone
                            } else {
                                name = 'Lead'
                            }
                        }

                        if (l.ad_id || l.ad_name) {
                            customFields.meta_ad_origin = {
                                ad_id: l.ad_id || '',
                                ad_name: l.ad_name || '',
                                campaign_id: l.campaign_id || '',
                                campaign_name: form.name || '',
                                headline: l.ad_name || form.name || '',
                                body: '',
                                image_url: '',
                                source_url: l.ad_id ? `https://www.facebook.com/ads/library/?id=${l.ad_id}` : 'https://www.facebook.com/ads/library/'
                            };
                        }

                        const sourceTag = l.ad_name ? `${l.ad_name} | ${form.name}` : form.name;
                        return {
                            facebook_lead_id: l.id,
                            name,
                            email,
                            phone,
                            source: 'Facebook',
                            form_id: form.id,
                            form_name: form.name,
                            custom_fields: customFields,
                            ad_name: sourceTag, 
                            facebook_created_at: l.created_time,
                            campaign_id: l.campaign_id || null
                        };
                    });
                    allLeads.push(...formattedLeads);
                }
                nextUrl = leadsData.paging?.next || null;
            }
        }
        return allLeads;
    } catch (e: any) {
        throw new Error(`FB Leads Sync Error: ${e.message}`);
    }
}

/**
 * 8. Send Facebook CAPI Event
 */
export async function sendCAPIEvent(
    accessToken: string, 
    pixelId: string, 
    eventName: string, 
    userData: { 
        email?: string, 
        phone?: string,
        firstName?: string,
        lastName?: string,
        externalId?: string
    }, 
    value?: number,
    clientIp?: string,
    clientUa?: string,
    sourceUrl?: string,
    eventId?: string
) {
    if (!pixelId) return;
    const hashData = (data: string) => crypto.createHash('sha256').update(data.trim().toLowerCase()).digest('hex');
    const cleanPhone = (phone: string) => phone.replace(/\D/g, ''); // Keep only digits

    const payload = {
        data: [{
            event_name: eventName,
            event_time: Math.floor(Date.now() / 1000),
            event_id: eventId || undefined,
            action_source: 'website', 
            event_source_url: sourceUrl || undefined,
            user_data: {
                em: userData.email ? [hashData(userData.email)] : [],
                ph: userData.phone ? [hashData(cleanPhone(userData.phone))] : [],
                fn: userData.firstName ? [hashData(userData.firstName)] : [],
                ln: userData.lastName ? [hashData(userData.lastName)] : [],
                external_id: userData.externalId ? [userData.externalId] : [], // Unhashed standard unique CRM ID
                client_ip_address: clientIp || undefined,
                client_user_agent: clientUa || undefined
            },
            custom_data: {
                currency: 'INR',
                value: value || 0
            }
        }],
        access_token: accessToken
    };
    try {
        const response = await fetch(`${FACEBOOK_GRAPH_URL}/${pixelId}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const result = await response.json();
        if (!response.ok) {
            console.error("CAPI Meta Error:", JSON.stringify(result, null, 2));
        } else {
            console.log(`CAPI Event '${eventName}' Sent. Meta Response:`, result);
        }
    } catch (e) {
        console.error("CAPI Network Error:", e);
    }
}

/**
 * 9. Fetch Facebook Pixels for Ad Account
 */
export async function fetchFacebookPixels(accessToken: string, adAccountId: string): Promise<any[]> {
    try {
        const [pixelsRes, datasetsRes] = await Promise.all([
            fetch(`${FACEBOOK_GRAPH_URL}/${adAccountId}/adspixels?fields=name,id&access_token=${accessToken}`).catch(() => null),
            fetch(`${FACEBOOK_GRAPH_URL}/${adAccountId}/datasets?fields=name,id&access_token=${accessToken}`).catch(() => null)
        ]);

        const pixelsData = pixelsRes ? await pixelsRes.json().catch(() => ({})) : {};
        const datasetsData = datasetsRes ? await datasetsRes.json().catch(() => ({})) : {};

        const pixelsList = (pixelsData?.data || []).map((p: any) => ({ ...p, type: 'pixel' }));
        const datasetsList = (datasetsData?.data || []).map((d: any) => ({ ...d, type: 'dataset' }));

        const combined = [...pixelsList, ...datasetsList];
        // Deduplicate by ID
        const uniqueMap = new Map();
        for (const item of combined) {
            if (item && item.id && !uniqueMap.has(item.id)) {
                uniqueMap.set(item.id, item);
            }
        }
        return Array.from(uniqueMap.values());
    } catch (e: any) {
        throw new Error(`Failed to fetch Pixels / Datasets: ${e.message}`);
    }
}

/**
 * Speech -> text, via the registry's transcription route.
 *
 * Exists so a generated talking clip can be checked against the line it was asked to
 * say: a model that improvises a sentence is a wrong shot, not a wrong take, and no
 * amount of editing can dub it right afterwards.
 */
export async function createTranscribeTask({
    audioUrl,
    model = MEDIA_MODELS.transcribe.id,
}: {
    audioUrl: string;
    model?: string;
}): Promise<{ taskId: string | null; error: string | null }> {
    if (!/^https?:\/\//i.test(audioUrl)) {
        return { taskId: null, error: 'transcribe needs a public URL for the audio' };
    }
    return createKieTask({ model, input: { audio_url: audioUrl } });
}

/**
 * 10. Kie.ai Image Generator (For Auto-Optimizer)
 *
 * `model` defaults to the registry's text-to-image id; pass the id you actually
 * want (see `imageModelFor()` when a reference image is involved).
 */
export async function createKieImageTask(
    prompt: string, 
    model: string = MEDIA_MODELS.image.id, 
    aspectRatio: string = DEFAULT_IMAGE_RATIO,
    inputUrls?: string[]
): Promise<string> {
    if (!kieApiKey()) throw new Error("KIE_API_KEY is not configured.");

    // Every offered ratio goes out as `auto`, with the ratio stated in words inside the prompt.
    //
    // Why: the Flare image models have no 4:5 enum, and the previous fix here asked for 3:4 and
    // expected a later crop. Nothing cropped, so a 4:5 creative shipped narrower than the
    // placement it was bought for. lib/agent/media-ratios.ts owns that rule now, so this call
    // site and the `chat` route cannot implement it differently.
    const framed = providerImageRequest(prompt, aspectRatio);

    const inputPayload: any = {
        prompt: framed.prompt,
        aspect_ratio: framed.aspectRatio,
        resolution: "1K"
    };

    if (inputUrls && inputUrls.length > 0) {
        inputPayload.input_urls = inputUrls;
    }

    const response = await fetchWithRetry(KIE_CREATE_TASK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${kieApiKey()}` },
        body: JSON.stringify({ 
            model: model, 
            input: inputPayload 
        })
    });
    const data = await response.json();
    console.log("[createKieImageTask] API Response:", JSON.stringify(data));
    if (!response.ok || (data.code !== 0 && data.code !== 200)) {
        throw new Error(data.msg || data.error || `Image task creation failed with status ${response.status}`);
    }
    if (!data.data?.taskId) throw new Error("Kie AI response missing taskId");
    // This path bypasses createKieTask, so it opens its own pending record. It is
    // settled by the same queryKieTask when the image comes back.
    await beginKieSpend({ model, input: inputPayload }, data.data.taskId);
    return data.data.taskId;
}

/**
 * 11. Kie.ai Veo 3.1 Video Generator (Lite Model)
 */
export async function createVeoTask(payload: any): Promise<{ taskId: string | null; error: string | null }> {
    if (!kieApiKey()) return { taskId: null, error: "KIE_API_KEY is not configured." };
    
    try {
        const response = await fetchWithRetry(KIE_VEO_GENERATE_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${kieApiKey()}`
            },
            body: JSON.stringify({
                ...payload,
                model: payload.model || "veo3_lite",
                resolution: payload.resolution || "720p"
            })
        });

        const result: KieTaskResponse = await response.json();

        if (!response.ok || (result.code !== 0 && result.code !== 200)) {
            return { 
                taskId: null, 
                error: result.msg || result.error || `Veo AI Task creation failed with status ${response.status}` 
            };
        }

        return { 
            taskId: result.data?.taskId || null, 
            error: null 
        };

    } catch (e: any) {
        return { taskId: null, error: `Network error: ${e.message}` };
    }
}

/**
 * 12. Kie.ai Veo 3.1 Video Extension (Lite Model)
 */
export async function extendVeoTask(payload: any): Promise<{ taskId: string | null; error: string | null }> {
    if (!kieApiKey()) return { taskId: null, error: "KIE_API_KEY is not configured." };
    
    try {
        const response = await fetchWithRetry(KIE_VEO_EXTEND_URL, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${kieApiKey()}`
            },
            body: JSON.stringify({
                ...payload,
                model: payload.model || "lite"
            })
        });

        const result: KieTaskResponse = await response.json();

        if (!response.ok || (result.code !== 0 && result.code !== 200)) {
            return { 
                taskId: null, 
                error: result.msg || result.error || `Veo AI Extension failed with status ${response.status}` 
            };
        }

        return { 
            taskId: result.data?.taskId || null, 
            error: null 
        };

    } catch (e: any) {
        return { taskId: null, error: `Network error: ${e.message}` };
    }
}