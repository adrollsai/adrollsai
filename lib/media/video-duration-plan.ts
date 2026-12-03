/**
 * How long the VIDEO should be, once we know how long the voiceover actually is.
 *
 * THE DECISION THIS ENCODES (made 3 Dec 2026)
 * -------------------------------------------
 * The first fix for "I asked for 45 seconds and the voiceover came out at 57" was to speed the
 * voice up with `atempo` until it fitted. The operator rejected that: *"instead of making the
 * voiceover faster, add more generated video or adjust the already generated ones … purposefully
 * adjust in the remaining section."*
 *
 * That is the better product decision, and this module is it. Speech is not the variable — the
 * picture is. A 45-second request whose script genuinely needs 57 seconds of speech becomes a
 * 60-second video (four 15-second clips), and the extra beat lands in the final scene, which is
 * what the stitcher already does with the tail (`utils/video-stitcher.ts` scales clips against the
 * probe of the voiceover so the last shot gets the remaining airtime rather than the speech being
 * cut).
 *
 * WHY WHOLE CLIPS
 * The clip providers accept 4-15 seconds and bill per 15-second block, so video length is only
 * available in 15-second steps. Asking for 58 seconds buys 60. Rounding DOWN would silently clip
 * the tail of the narration, which is the defect this whole exercise is about.
 *
 * Pure and exported so the arithmetic can be asserted without a provider, a database or a key.
 */

/** What the clip providers accept, and what they bill for. */
export const CLIP_SECONDS = 15;

/**
 * Room after the last word, so the narration never runs into the end of the picture.
 *
 * The stitcher aims for ~2.5s of air after the voiceover; 1.5s here just has to be enough that
 * `ceil` reaches the next clip when speech lands close to a boundary.
 */
export const DEFAULT_TAIL_SECONDS = 1.5;

/** 8 clips = 120s. Beyond that it is not a reel, and the credits are real. */
export const MAX_CLIPS = 8;

export interface VideoLengthPlan {
  /** What the owner asked for. */
  requestedSeconds: number;
  /** Length of the voiceover that was actually produced, when one was measured. */
  audioSeconds: number | null;
  /** Seconds per clip (the provider's billable step). */
  clipSeconds: number;
  /** How many clips to generate. */
  clips: number;
  /** The resulting video length: `clips * clipSeconds`. */
  videoSeconds: number;
  /** True when the video had to grow to hold the narration. */
  extended: boolean;
  /**
   * True when even the maximum number of clips cannot hold the narration.
   *
   * This is the one case where speech WILL be cut, and it must be said out loud rather than
   * discovered afterwards: a 300-second narration capped at eight clips leaves 180 seconds of words
   * with no picture. The caller is expected to surface this (the operator can shorten the script).
   */
  capped: boolean;
  /** One line for the log, and for the UI to say out loud. */
  reason: string;
}

const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/**
 * Decide the clip count.
 *
 * `audioSeconds` is optional on purpose: the voiceover may not exist yet (a silent cut), or the
 * probe may have failed. In that case the requested length governs, exactly as before.
 */
export function planVideoLength(input: {
  requestedSeconds: number;
  audioSeconds?: number | null;
  clipSeconds?: number;
  tailSeconds?: number;
  maxClips?: number;
  minClips?: number;
}): VideoLengthPlan {
  const clipSeconds = input.clipSeconds && input.clipSeconds > 0 ? input.clipSeconds : CLIP_SECONDS;
  const tail = input.tailSeconds ?? DEFAULT_TAIL_SECONDS;
  const maxClips = input.maxClips ?? MAX_CLIPS;
  const minClips = input.minClips ?? 1;

  // A requested length of 0/NaN must not become "one clip of zero seconds".
  const requestedRaw = Number(input.requestedSeconds);
  const requestedSeconds = Number.isFinite(requestedRaw) && requestedRaw > 0 ? requestedRaw : clipSeconds;

  const audioRaw = Number(input.audioSeconds);
  const audioSeconds = Number.isFinite(audioRaw) && audioRaw > 0 ? audioRaw : null;

  // The picture must cover whichever is longer: what was asked for, or what is actually spoken.
  const need = Math.max(requestedSeconds, audioSeconds ? audioSeconds + tail : 0);
  const wantedClips = Math.ceil(need / clipSeconds);
  const clips = clamp(wantedClips, minClips, maxClips);
  const videoSeconds = clips * clipSeconds;
  const extended = videoSeconds > requestedSeconds;
  // The cap has bitten: the narration is longer than any video we will generate for it.
  const capped = audioSeconds ? audioSeconds > videoSeconds : false;

  const reason = audioSeconds
    ? capped
      ? `voiceover is ${audioSeconds.toFixed(1)}s but the ${clips}-clip cap only covers ${videoSeconds}s — ` +
        `${(audioSeconds - videoSeconds).toFixed(1)}s of narration will not have picture; shorten the script`
      : `voiceover is ${audioSeconds.toFixed(1)}s; ${clips} x ${clipSeconds}s = ${videoSeconds}s of video` +
        (extended ? ` (extended from the ${requestedSeconds}s requested so no speech is cut)` : '')
    : `${clips} x ${clipSeconds}s = ${videoSeconds}s of video (no voiceover measured; using the requested length)`;

  return {
    requestedSeconds,
    audioSeconds,
    clipSeconds,
    clips,
    videoSeconds,
    extended,
    capped,
    reason,
  };
}
