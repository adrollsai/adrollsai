/**
 * How to open an attached file, decided by what it IS rather than by what it is called.
 *
 * WHY THIS EXISTS
 * ---------------
 * The attachments block in the system prompt tells the model to "start by reading it". That is
 * correct for a CSV, a WhatsApp export or a PDF, and it is wrong for the two things owners actually
 * send most: an image and a video.
 *
 *   `read` on an .mp4 returns binary noise, and `see` only looks at images. The rule "you CANNOT see
 *   video — always call analyze_video_with_gemini" lives in a different paragraph of the prompt, so a
 *   turn like "here is a video I like, make one like this for my project" handed the model an
 *   instruction it could not follow, and the tempting answer is to invent the reference from its
 *   filename. That is the failure this module closes: the guidance now names the file's kind and the
 *   one tool that can open it.
 *
 * Pure and dependency-free, so the gate can prove the routing instead of trusting it.
 */

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|heic|heif|bmp|avif)$/i;
const VIDEO_EXT = /\.(mp4|mov|webm|m4v|avi|mkv|3gp)$/i;
const AUDIO_EXT = /\.(mp3|wav|m4a|aac|ogg|opus|flac)$/i;

export type AttachmentKind = 'image' | 'video' | 'audio' | 'document';

export function attachmentKindOf(name: string): AttachmentKind {
  const clean = String(name || '').trim();
  if (VIDEO_EXT.test(clean)) return 'video';
  if (IMAGE_EXT.test(clean)) return 'image';
  if (AUDIO_EXT.test(clean)) return 'audio';
  return 'document';
}

/**
 * The paragraph that tells the model how to open these particular files.
 *
 * Returns '' when every attachment is ordinary text, so a message with one CSV reads exactly as it
 * did before. Only the kinds actually present are mentioned — a paragraph about video on a turn with
 * no video is noise that costs tokens and dilutes the rule.
 */
export function attachmentKindGuide(
  files: Array<{ name: string; path?: string; ok?: boolean }> | undefined,
): string {
  const usable = (files || []).filter((f) => f && f.ok !== false && f.name);
  if (!usable.length) return '';

  const kinds = new Set(usable.map((f) => attachmentKindOf(f.name)));
  const lines: string[] = [];

  if (kinds.has('video')) {
    lines.push(
      'A VIDEO was attached. You cannot watch it directly, and `read` on an .mp4 returns binary rubbish. ' +
        'Look at it with the shell and `see`, in this order:\n' +
        '  1. `run` ffmpeg to pull frames into `out/frames/` — one a second for pacing, and one at each cut ' +
        '(`-vf "select=eq(n\\,0)+gt(scene\\,0.3)"`) if you need the edit points.\n' +
        '  2. `see` two or three of those frames and describe what is ACTUALLY in them: the shots, the on-screen ' +
        'text, the product, the people. For "make one like this" that is usually the whole brief.\n' +
        '  3. You CANNOT hear the audio. There is no transcription path in your workspace — ffmpeg can extract ' +
        'the track but nothing there will turn it into words. If the spoken lines matter, say so plainly and ' +
        'ask the owner for the script or the key line, rather than guessing at what was said.\n' +
        'Report ONLY what you saw in those frames. If the owner said "make one like this", the frames ARE the ' +
        'brief: copy the structure you observed, say which parts came from their reference, and never describe ' +
        'a video you have not looked at frame by frame.',
    );
  }
  if (kinds.has('image')) {
    lines.push(
      'An IMAGE was attached: use `see` to look at it before you describe, copy or criticise it. Do not infer the brand, ' +
        'colours, layout or wording from the filename.',
    );
  }
  if (kinds.has('audio')) {
    lines.push(
      'AUDIO was attached: transcribe it with the app tool before quoting or imitating it. Do not guess at what was said.',
    );
  }
  if (kinds.has('document') && lines.length) {
    lines.push('Text files, spreadsheets and PDFs in the same message: open those with `read` or a parser, as usual.');
  }

  if (!lines.length) return '';
  return '\n## How to open what was attached\n\n' + lines.map((line) => '- ' + line).join('\n') + '\n';
}
