/**
 * The owner's WhatsApp bot.
 *
 * WHAT THIS FILE USED TO BE
 * -------------------------
 * 1,693 lines containing a SECOND complete agent: its own ~100-line system prompt, its own tool set,
 * its own `generateText` loop with `stepCountIs(10)`, its own chart and CSV helpers, and — the part
 * that mattered — a **service-role** Supabase client, so it reached the database with god-mode access
 * that the v3 fence does not grant and cannot police.
 *
 * It is now a thin adapter. Everything that belongs to WhatsApp stays here — the voice-note
 * transcription the webhook calls directly, the response shape the webhook expects — and the thinking
 * is delegated to `lib/agent/engine/whatsapp.ts`, which runs the same eight verbs, the same
 * read-only repo checkout and the same tenant-scoped credential as the web app.
 *
 * `generateDailyMorningBriefing` was also deleted: it had zero callers. A dead export that builds a
 * briefing from a service-role query is not neutral — it reads as a supported feature and it is one
 * import away from being wired back in.
 *
 * THE ROLLBACK IS GONE TOO. `AGENT_ENGINE_WHATSAPP=v2` was removed along with the code it selected.
 * A flag whose alternative implementation no longer exists is worse than no flag: it suggests a way
 * back that would silently select nothing.
 */
import { createClient } from '@supabase/supabase-js';
import { GoogleGenerativeAI } from '@google/generative-ai';

export interface OwnerBotMediaAttachment {
    type: 'image' | 'document';
    url: string;
    filename?: string;
    caption?: string;
}

export interface OwnerBotResponse {
    text: string;
    mediaAttachments?: OwnerBotMediaAttachment[];
}

/**
 * Transcribes an incoming WhatsApp voice note using Gemini's native audio capability.
 *
 * Unchanged from the original, and deliberately so: it is pure I/O, it was already correct, and
 * rewriting it alongside the agent would have meant debugging two things at once.
 */
export async function transcribeVoiceNote(audioBuffer: Buffer, mimeType = 'audio/ogg'): Promise<string> {
    try {
        const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GEMINI_API_KEY;
        if (!apiKey) return '';
        const genAI = new GoogleGenerativeAI(apiKey);
        const model = genAI.getGenerativeModel({ model: 'gemini-2.5-flash' });

        const base64Audio = audioBuffer.toString('base64');
        const res = await model.generateContent([
            {
                inlineData: {
                    mimeType: mimeType.includes('ogg') ? 'audio/ogg' : 'audio/mp3',
                    data: base64Audio,
                },
            },
            {
                text: 'Transcribe this voice note spoken by a business owner accurately. If spoken in Hindi/Hinglish or English, transcribe the exact spoken words. Output ONLY the transcription without quotes.',
            },
        ]);

        return res.response.text().trim();
    } catch (err: any) {
        console.error('[OWNER BOT] Audio transcription error:', err);
        return '';
    }
}

/**
 * Handle an inbound message from a business owner.
 *
 * Returns the reply; the webhook does the sending. That split is what makes this testable — a
 * verification script can drive a whole turn without a single WhatsApp message leaving the machine.
 */
export async function processOwnerMessage(params: {
    userId: string;
    messageText: string;
    fromPhone: string;
    mediaUrl?: string;
    mediaType?: string;
}): Promise<OwnerBotResponse> {
    const { userId, messageText, fromPhone, mediaUrl, mediaType } = params;

    const supabaseAdmin = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!,
        { auth: { persistSession: false } }
    );

    /**
     * The service key is used HERE, on the server, for exactly three things: opening a conversation
     * row, reading the owner's business name, and minting a short-lived token scoped to that owner.
     * It never reaches the sandbox, and every query the agent then runs is answered by RLS for this
     * account alone.
     */
    const { processOwnerMessageV3 } = await import('./engine/whatsapp');
    const viaEngine = await processOwnerMessageV3(supabaseAdmin as any, {
        userId,
        messageText,
        fromPhone,
        attachmentNote: mediaUrl ? `${mediaType || 'attachment'} received` : undefined,
    });

    if (viaEngine.text.trim()) {
        const ok: OwnerBotResponse = { text: viaEngine.text.trim() };
        (ok as any).toString = () => ok.text;
        return ok;
    }

    // Say something truthful rather than falling back to a second agent with a second prompt.
    const failed: OwnerBotResponse = {
        text: viaEngine.error
            ? `I couldn't handle that just now (${viaEngine.error.slice(0, 140)}). Please try again in a moment.`
            : `I couldn't handle that just now. Please try again in a moment.`,
    };
    (failed as any).toString = () => failed.text;
    return failed;
}
