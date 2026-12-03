/**
 * Make a synthesised voiceover actually be the length the owner asked for.
 *
 * THE BUG THIS FIXES (reported 2 Dec 2026)
 * ----------------------------------------
 * The Creation tab asked for a 45-second video and got a 56-second voiceover. Nothing in the TTS
 * path had ever looked at duration: `app/api/video/grok/tts` spoke whatever `dialogueText` it was
 * handed and returned the audio. The script writer does compute a word budget (30-34 words per
 * 15-second scene, see `app/api/video/script`), but a budget in a prompt is a request, not a
 * guarantee — and no one measured the result. So a model that overspends by 25% ships a video whose
 * voiceover runs past the picture, and the owner is told nothing.
 *
 * WHY TIME-COMPRESSION RATHER THAN A LONGER VIDEO
 * The owner asked for 45 seconds. Honouring that means fitting the speech into 45 seconds, not
 * quietly delivering 56. `atempo` changes tempo without changing pitch, which is the difference
 * between "the narrator spoke a little faster" and "the narrator is on helium".
 *
 * AND WHY IT REFUSES TO GO FURTHER
 * Past about 1.3x, speech stops sounding natural. Beyond that this deliberately does NOT mangle the
 * audio: it returns the original and says `fittedToTarget: false`, so the UI can ask for a shorter
 * script. A silent 1.6x is a worse outcome than an honest "this is too long".
 */
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Same import the repo's other ffmpeg callers use (app/api/assets/compress/route.ts).
import ffmpegStatic from 'ffmpeg-static';

/**
 * The fastest speech we will produce from a slowed-down original.
 *
 * 1.30 covers the case that prompted this (56s of audio for a 45s video is 1.244x) and stops well
 * short of the point where a listener notices the trick.
 */
export const MAX_TEMPO_FACTOR = 1.30;

/** Below this, a difference is rounding in the container and not worth re-encoding. */
const MIN_FIT_SECONDS = 0.4;

export interface AudioFit {
  /** The audio to publish. Identity to the input when nothing had to change. */
  buffer: Buffer;
  /** Length before any fitting. */
  durationSeconds: number;
  /** What was asked for, echoed back for the caller. */
  targetSeconds: number | null;
  /** True only when the audio is now at (or within rounding of) the target. */
  fittedToTarget: boolean;  /** The tempo factor applied. 1 means untouched. */
  tempoFactor: number;
  /** Set when the audio was left alone despite being too long. */
  reason?: string;
}

function ffmpegPath(): string {
  return typeof ffmpegStatic === 'string' && ffmpegStatic ? ffmpegStatic : 'ffmpeg';
}

function run(bin: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (d) => (stdout += String(d)));
    child.stderr?.on('data', (d) => (stderr += String(d)));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** `Duration: 00:00:45.01` out of ffmpeg's banner. */
function parseDuration(stderr: string): number | null {
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const [, h, min, s] = m;
  return Number(h) * 3600 + Number(min) * 60 + Number(s);
}

/** How long is this audio? Works for any container ffmpeg can read. */
export async function probeAudioSeconds(buffer: Buffer, ext = 'wav'): Promise<number | null> {
  const dir = await mkdtemp(join(tmpdir(), 'audio-probe-'));
  const input = join(dir, `in.${ext}`);
  try {
    await writeFile(input, buffer);
    const { stderr } = await run(ffmpegPath(), ['-hide_banner', '-i', input]);
    return parseDuration(stderr);
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * How long is the audio at this URL?
 *
 * Used by the video route to size the video to the voiceover it was handed. Never throws: a
 * caller that cannot measure falls back to the requested length, which is the old behaviour, and
 * that must not be able to fail a render.
 */
export async function probeAudioUrlSeconds(url: string): Promise<number | null> {
  try {
    if (!/^https?:\/\//i.test(url)) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) return null;
    // ffmpeg sniffs the container, so the extension here is only a filename.
    return await probeAudioSeconds(buffer, 'bin');
  } catch {
    return null;
  }
}

/**
 * Fit `buffer` into `targetSeconds`, if it needs it and if it can be done without the voice
 * sounding wrong.
 *
 * Never throws: a fitting failure returns the original audio with `fittedToTarget: false`, because
 * losing a voiceover that was actually produced is worse than shipping it at the wrong length with
 * a warning attached.
 */
export async function fitAudioToTarget(input: {
  buffer: Buffer;
  /** Container extension of `buffer` — 'wav' from Gemini direct, 'mp3' from the Kie fallback. */
  ext?: string;
  targetSeconds?: number | null;
  /** Output container. WAV keeps the sample rate intact; MP3 is what the pipeline stores. */
  outputExt?: string;
  maxTempoFactor?: number;
}): Promise<AudioFit> {
  const ext = input.ext || 'wav';
  const outputExt = input.outputExt || ext;
  const target = Number(input.targetSeconds);
  const maxTempo = input.maxTempoFactor ?? MAX_TEMPO_FACTOR;
  const untouched = (reason?: string, durationSeconds = 0): AudioFit => ({
    buffer: input.buffer,
    durationSeconds,
    targetSeconds: Number.isFinite(target) && target > 0 ? target : null,
    fittedToTarget: false,
    tempoFactor: 1,
    reason,
  });

  if (!Number.isFinite(target) || target <= 0) {
    // No target: still measure, so a caller that logs duration (or a future UI) gets a real number
    // rather than a confusing 0.
    const measured = await probeAudioSeconds(input.buffer, ext);
    return untouched('no target length was given', measured ?? 0);
  }

  const durationSeconds = await probeAudioSeconds(input.buffer, ext);
  if (!durationSeconds) return untouched('could not measure the audio');

  const overshoot = durationSeconds - target;
  // Shorter than asked for is fine: the video keeps its length and the speech ends early, which is
  // exactly what a commercial wants. Only overruns have to be corrected.
  if (overshoot <= MIN_FIT_SECONDS) {
    return {
      buffer: input.buffer,
      durationSeconds,
      targetSeconds: target,
      fittedToTarget: durationSeconds <= target + MIN_FIT_SECONDS,
      tempoFactor: 1,
    };
  }

  const factor = Number((durationSeconds / target).toFixed(4));
  if (factor > maxTempo) {
    return untouched(
      `the voiceover runs ${overshoot.toFixed(1)}s past the ${target}s video; fitting it would need ` +
        `${factor.toFixed(2)}x speed-up, above the ${maxTempo}x limit for natural speech`,
      durationSeconds,
    );
  }

  const dir = await mkdtemp(join(tmpdir(), 'audio-fit-'));
  const inputPath = join(dir, `in.${ext}`);
  const outputPath = join(dir, `out.${outputExt}`);
  try {
    await writeFile(inputPath, input.buffer);
    const { code, stderr } = await run(ffmpegPath(), [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-i', inputPath,
      '-filter:a', `atempo=${factor}`,
      outputPath,
    ]);
    if (code !== 0) {
      return untouched(`ffmpeg could not re-time the audio: ${stderr.trim().slice(0, 200)}`, durationSeconds);
    }
    const fitted = await readFile(outputPath);
    if (!fitted.length) return untouched('the re-timed audio came back empty', durationSeconds);
    return {
      buffer: fitted,
      durationSeconds,
      targetSeconds: target,
      fittedToTarget: true,
      tempoFactor: factor,
    };
  } catch (err: any) {
    return untouched(`could not re-time the audio: ${err?.message || err}`, durationSeconds);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
