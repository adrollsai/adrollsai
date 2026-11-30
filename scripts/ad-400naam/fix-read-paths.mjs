/**
 * Sign lead recordings on every read path that hands one to a player.
 *
 * `leads.voice_recording_url` holds either an R2 object key or — on rows written before the archive
 * path — a `/object/public/...` path into the PRIVATE `lead-voice-recordings` bucket, which answers
 * 400 to a browser. Rendering it raw is the "recordings do not play" bug, and the demo player renders
 * it raw today.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const done = [];
const miss = [];

function patchLines(file, fromLines, to, note) {
  const p = `${ROOT}/${file}`;
  const t = fs.readFileSync(p, 'utf8');
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(fromLines.map(esc).join('\\r?\\n'), 'm');
  if (!re.test(t)) {
    miss.push(note);
    return;
  }
  fs.writeFileSync(p, t.replace(re, to), 'utf8');
  done.push(note);
}

function patchLine(file, from, to, note) {
  const p = `${ROOT}/${file}`;
  const t = fs.readFileSync(p, 'utf8');
  if (!t.includes(from)) {
    miss.push(note);
    return;
  }
  fs.writeFileSync(p, t.replace(from, to), 'utf8');
  done.push(note);
}

// ── 1. the demo player ───────────────────────────────────────────────────────────────────
patchLine(
  'app/api/demo/lead-status/route.ts',
  '            recordingUrl: lead.voice_recording_url || null,',
  `            // Signed, not raw: the column is a key or a private-bucket path, neither of which a
            // browser can play as-is.
            recordingUrl: lead.voice_recording_url
                ? (await resolveStoredRecording(lead.voice_recording_url)) || lead.voice_recording_url
                : null,`,
  'demo lead-status returns a playable recording url',
);

patchLines(
  'app/api/demo/lead-status/route.ts',
  ['export async function GET(request: Request) {'],
  `/**
 * Turn a stored recording value into something a browser can play.
 * Falls back to the stored value rather than null: a broken link is better than a vanished one.
 */
async function resolveStoredRecording(stored: string | null | undefined): Promise<string | null> {
    if (!stored) return null
    try {
        const { playableRecordingUrl } = await import('@/lib/automation/recording-store')
        return (await playableRecordingUrl(supabaseAdmin as any, stored)) || stored
    } catch {
        return stored
    }
}

export async function GET(request: Request) {`,
  'demo lead-status gains the resolver',
);

// ── 2. the flagged-questions list, which nests the lead's recording ──────────────────────
patchLine(
  'app/api/questions/list/route.ts',
  '        return NextResponse.json({ flaggedQuestions: data || [] })',
  `        // The nested lead recording is rendered in a player, so sign it. An R2 key or a legacy
        // private-bucket path is unplayable as-is.
        const resolved = await Promise.all(
          (data || []).map(async (row: any) => {
            const stored = row?.leads?.voice_recording_url
            if (!stored) return row
            try {
              const { playableRecordingUrl } = await import('@/lib/automation/recording-store')
              const { createClient } = await import('@supabase/supabase-js')
              const admin = createClient(
                process.env.NEXT_PUBLIC_SUPABASE_URL!,
                process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
              )
              const playable = await playableRecordingUrl(admin as any, stored)
              return { ...row, leads: { ...row.leads, voice_recording_url: playable || stored } }
            } catch {
              return row
            }
          })
        )

        return NextResponse.json({ flaggedQuestions: resolved })`,
  'flagged questions list signs the nested recording',
);

console.log(done.map((d) => `ok   ${d}`).join('\n'));
if (miss.length) console.log(miss.map((m) => `MISS ${m}`).join('\n'));
console.log(`\n${done.length} applied, ${miss.length} missed`);
