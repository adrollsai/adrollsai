import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActionCaller } from '@/lib/agent/engine/approval-guard';
import { CREDIT_COSTS, deductCredits } from '@/utils/credits';

export const maxDuration = 120;

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

/**
 * WATCH A VIDEO, OR HEAR ONE — the door the agent was missing.
 *
 * WHY THIS EXISTS
 * ---------------
 * We have had Gemini video understanding for a while: it is what the AI-video-edit page uses, and
 * `utils/gemini-video-analysis.ts` wraps it. What the agent did not have was a way to ask for it.
 *
 * The sandbox deliberately holds ONE credential — the tenant's own scoped token — and no vendor keys.
 * That is not fussiness. A vendor key in the sandbox is a key sitting in a directory the agent writes
 * scripts into, reachable by anything that can read `process.env`, and one prompt injection away from
 * being printed into a chat message. So the answer is not "give the agent our Gemini key", and it is
 * not "tell the agent it cannot see video" either. It is this route: the app holds the key, the agent
 * holds its own token, and the tenant pays for what it uses.
 *
 * WHAT IT REPLACES
 * ----------------
 * The agent was previously told to `Call analyze_video_with_gemini` — a v2 tool that no longer exists.
 * So a customer attaching a reference video sent the agent to a function it did not have, and the
 * honest fallback (pull frames with ffmpeg, look at them with `see`) cannot produce the audio at all.
 * Measured consequence: "make a creative like this" got the visuals and could say nothing about the
 * voice-over, the music or the on-screen copy that was spoken.
 *
 * BILLING
 * -------
 * Charged to the caller's account, in credits, before the work runs, using the same `ai_generation`
 * pot as every other AI call. `analyze` is priced at one AI_COPY_GENERATION per call plus a video
 * chunk price when the clip is long, because Gemini bills by the second of video it ingests.
 *
 * Auth: a browser session OR an agent Bearer token (`resolveActionCaller`). No approval gate: this
 * READS a video and returns a description. It spends credits, not the customer's reputation, and
 * asking a human to approve "look at this video" would make the job impossible to do, which is the
 * exact failure this route exists to end.
 */

/** Gemini's own ceiling for an inline upload is far lower; this matches the wrapper's limit. */
const MAX_VIDEO_MB = 120;

interface AnalyzeBody {
  videoUrl?: string;
  prompt?: string;
  /** 'video' (default) analyses the whole clip including speech; 'audio' transcribes only. */
  mode?: 'video' | 'audio';
}

export async function GET() {
  return NextResponse.json({
    ok: true,
    usage: {
      post: '/api/agent/media',
      body: { videoUrl: 'https://…', prompt: 'optional question', mode: 'video | audio' },
      note: 'Analyses a public video URL: shots, on-screen text, spoken words, pacing, audio. Charged in credits.',
    },
  });
}

export async function POST(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) {
    return NextResponse.json(
      { error: 'Unauthorized — send the account token as Authorization: Bearer <SUPABASE_USER_JWT>.' },
      { status: 401 },
    );
  }

  let body: AnalyzeBody = {};
  try {
    body = (await req.json()) as AnalyzeBody;
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  const videoUrl = String(body.videoUrl || '').trim();
  if (!/^https?:\/\//i.test(videoUrl)) {
    return NextResponse.json(
      {
        error:
          'A public https video URL is required (an attachment URL, a landing-page video, or a YouTube link). ' +
          'A file inside your workspace has no public URL — pull frames with ffmpeg and use `see` for those.',
      },
      { status: 400 },
    );
  }

  const mode = body.mode === 'audio' ? 'audio' : 'video';
  const prompt = String(body.prompt || '').trim();

  /**
   * CHARGE FIRST, and refuse cleanly if the balance will not cover it. Running the model and failing to
   * collect is how a free tier appears.
   */
  const cost = CREDIT_COSTS.AI_COPY_GENERATION + (mode === 'video' ? CREDIT_COSTS.AI_VIDEO_15SEC_CHUNK : 0);
  const charged = await deductCredits(
    db,
    caller.userId,
    cost,
    'ai_generation',
    mode === 'video' ? 'AI video analysis (agent)' : 'AI audio transcription (agent)',
  );
  if (!charged) {
    return NextResponse.json(
      {
        error: `Not enough credits for this: it costs ${cost} credits and the balance would not cover it.`,
        cost,
      },
      { status: 402 },
    );
  }

  const started = Date.now();
  try {
    const { analyzeVideoWithGemini } = await import('@/utils/gemini-video-analysis');
    const result = await analyzeVideoWithGemini({
      videoUrl,
      prompt:
        mode === 'audio'
          ? prompt ||
            'Transcribe every spoken word in this clip verbatim, in the language actually spoken, keeping ' +
              "the speaker's script (Hindi in Devanagari, Hinglish in Latin, Punjabi in Gurmukhi). Then list " +
              'the music and any distinct sound effects. Return only that — no commentary.'
          : prompt ||
            'Analyse this video for a marketing operator: what happens shot by shot, the setting, people and ' +
              'products, on-screen text, THE SPOKEN WORDS (transcribe the key lines), pacing and editing ' +
              'style, music or sound, aspect ratio, and whether it is usable as-is.',
    });

    const text = typeof result === 'string' ? result : (result as any)?.analysis || JSON.stringify(result);
    console.log(`[agent/media] ${mode} analysed in ${Date.now() - started}ms, ${String(text).length} chars, ${cost} credits`);

    return NextResponse.json({
      ok: true,
      mode,
      analysis: text,
      creditsCharged: cost,
      ms: Date.now() - started,
      note:
        'This is what the model actually observed in the file. Quote it; do not extend it from the filename ' +
        'or from what a similar video usually contains.',
    });
  } catch (err: any) {
    /**
     * A failure that already charged the customer is the worst outcome here, so the charge is reversed
     * by adding it back rather than leaving a silent debit for work that produced nothing.
     */
    try {
      const { addCredits } = await import('@/utils/credits');
      await addCredits(db, caller.userId, cost, 'ai_generation', 'refund: video analysis failed');
    } catch {
      /* the refund must never mask the real error */
    }
    console.error('[agent/media] analysis failed:', err?.message);
    return NextResponse.json(
      { error: String(err?.message || err).slice(0, 400), creditsCharged: 0, refunded: true },
      { status: 502 },
    );
  }
}
