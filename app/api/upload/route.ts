import { NextResponse } from 'next/server';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { r2, R2_BUCKET, R2_PUBLIC_URL } from '@/utils/r2';
import sharp from 'sharp';

export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * What a browser DOESN'T tell you, and why this file is longer than "put the bytes in a bucket".
 *
 * THREE FAULTS FIXED HERE
 * -----------------------
 * 1. **Any file was labelled `image/jpeg` when the browser was vague.** `file.type` is empty for `.txt`,
 *    `.csv`, `.md`, `.eml`, `.vcf` and most exports — precisely the files people attach when they want
 *    data extracted. The fallback was `image/jpeg`, so every one of those landed in storage with a lie in
 *    its `Content-Type`, and `sharp` was then run over a text file. Now the type is sniffed from the
 *    extension, and unknown types are `application/octet-stream` — honest, and never re-encoded.
 * 2. **Only a browser could upload.** The route authenticated from cookies alone, so a script — the agent —
 *    could not put a file in. It now accepts a Bearer token through the same guard as every other action,
 *    which also means the id it namespaces under is verified rather than assumed.
 * 3. **The stored name was `1726_ab12cd.jpg`.** The agent then had `scratch/attachments/1726_ab12cd.txt`
 *    on disk with no idea what it was. The original name is now preserved (sanitised), so the file on disk
 *    is recognisably the thing the owner attached.
 *
 * The per-account prefix stays: uploads used to share one global prefix, which is why a super admin saw
 * every tenant's files in one folder.
 */

/** Extensions we can name confidently. Anything else is served as octet-stream and left alone. */
const TYPE_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  heic: 'image/heic',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  pdf: 'application/pdf',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  gz: 'application/gzip',
  rar: 'application/vnd.rar',
  '7z': 'application/x-7z-compressed',
};

/**
 * Types that must NEVER be served back as their own content type from public storage.
 *
 * An uploaded `.html` or `.svg` served as `text/html` / `image/svg+xml` from the asset domain is a
 * phishing page on our own bucket, and it is reachable by anyone the link is shared with. Storing them
 * as `application/octet-stream` keeps every byte — the agent can still read and analyse them — while
 * making sure no browser renders them as a document.
 */
const NEVER_RENDER_AS = /^(text\/html|image\/svg\+xml)$/i;

/** 50 MB. Big enough for a video or a year of chat exports; small enough that one upload cannot fill a bucket. */
const MAX_BYTES = 50 * 1024 * 1024;

function extOf(name: string): string {
  const m = String(name).toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  return m ? m[1] : '';
}

/** The name as stored: no directories, no control characters, no absurd length, extension kept. */
function safeName(name: string, fallbackExt: string): string {
  const base = String(name || '')
    .replace(/[\\/]/g, '_')
    .replace(/[^\w.\- ()]+/g, '_')
    .trim()
    .slice(-100);
  if (!base) return `file.${fallbackExt || 'bin'}`;
  return /\.[a-z0-9]{1,8}$/i.test(base) ? base : `${base}.${fallbackExt || 'bin'}`;
}

export async function POST(req: Request) {
  try {
    const { createClient } = await import('@supabase/supabase-js');
    const admin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { persistSession: false } }
    );

    const { resolveActionCaller } = await import('@/lib/agent/engine/approval-guard');
    const caller = await resolveActionCaller(req, admin);
    if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const formData = await req.formData();
    const file = formData.get('file') as File | null;
    const folder = String(formData.get('folder') || 'agent_uploads').replace(/[^\w\-/]/g, '') || 'agent_uploads';

    if (!file) return NextResponse.json({ error: 'No file provided.' }, { status: 400 });
    if (file.size > MAX_BYTES) {
      return NextResponse.json(
        { error: `That file is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${MAX_BYTES / 1024 / 1024} MB.` },
        { status: 413 }
      );
    }

    const ext = extOf(file.name);
    const declared = String(file.type || '').toLowerCase();
    let contentType = TYPE_BY_EXT[ext] || (declared && declared !== 'application/octet-stream' ? declared : 'application/octet-stream');

    let buffer: Buffer = Buffer.from(await file.arrayBuffer());

    /**
     * Only real images get re-encoded. The old code trusted `file.type`, so a `.txt` claiming to be
     * `image/jpeg` (because of the fallback) went through sharp; the failure was swallowed and the raw
     * bytes were stored — with the wrong content type. Sniffing by extension is what makes this check
     * mean something.
     */
    const looksLikeImage = /^image\//i.test(contentType) && /^(png|jpe?g|webp|avif)$/.test(ext);
    if (looksLikeImage) {
      try {
        buffer = await sharp(buffer)
          .resize({ width: 1920, height: 1920, fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 88, progressive: true })
          .toBuffer();
        contentType = 'image/jpeg';
      } catch (sharpErr) {
        console.warn('[Upload API] image optimisation skipped, storing the original:', sharpErr);
      }
    }

    if (NEVER_RENDER_AS.test(contentType)) contentType = 'application/octet-stream';

    const fileName = `${Date.now()}_${safeName(file.name, ext)}`;
    const r2Key = `${folder}/${caller.userId}/${fileName}`;

    await r2.send(
      new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: r2Key,
        Body: buffer,
        ContentType: contentType,
      })
    );

    const publicUrl = `${R2_PUBLIC_URL.replace(/\/$/, '')}/${r2Key}`;
    console.log(`[Upload API] ${contentType} · ${(buffer.length / 1024).toFixed(1)} KB · ${publicUrl}`);

    return NextResponse.json({
      success: true,
      url: publicUrl,
      name: file.name,
      storedAs: fileName,
      contentType,
      size: buffer.length,
    });
  } catch (err: any) {
    console.error('[Upload API] Upload error:', err);
    return NextResponse.json({ error: err.message || 'Failed to upload file' }, { status: 500 });
  }
}
