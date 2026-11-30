/**
 * Wire the recording fixes into the live paths.
 *
 *  1. `vobiz/status-callback` — after archiving, attach the recording to `call_logs` (creating the row
 *     when the carrier callback never made one) and persist the call uuid so a LATE recording can
 *     still be collected.
 *  2. `crm/call-logs` GET — sign stored values before returning them. The column holds an R2 key or a
 *     legacy `/object/public/...` path into a PRIVATE bucket; handing either to a player is the
 *     "recordings do not play" bug.
 *  3. `utils/vobiz-helper` — stop shipping the carrier credentials in source. They move to env, which
 *     is now populated in Vercel.
 *  4. `vercel.json` — schedule the sweep.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const done = [];
const miss = [];

function patch(file, from, to, note, useRegex = false) {
  const p = `${ROOT}/${file}`;
  if (!fs.existsSync(p)) {
    miss.push(`${note} (file missing: ${file})`);
    return;
  }
  let t = fs.readFileSync(p, 'utf8');
  const needle = useRegex ? from : from;
  const found = useRegex ? new RegExp(from, 'm').test(t) : t.includes(needle);
  if (!found) {
    miss.push(`${note} (anchor not found)`);
    return;
  }
  t = useRegex ? t.replace(new RegExp(from, 'm'), to) : t.replace(needle, to);
  fs.writeFileSync(p, t, 'utf8');
  done.push(note);
}

// ── 1. vobiz status callback: attach to call_logs + persist the uuid ─────────────────────
patch(
  'app/api/voice/vobiz/status-callback/route.ts',
  `                updatePayload.voice_recording_url = publicRecordingUrl
            }`,
  `                updatePayload.voice_recording_url = publicRecordingUrl

                // The CRM call history reads call_logs, and nothing ever created a row there for a
                // Vobiz AI call — which is why the list is empty even when the audio was archived.
                // attachRecordingToCallLog updates the row for this call or creates it.
                const callLogSync = await attachRecordingToCallLog(supabaseAdmin, {
                    leadId,
                    userId: (lead as any)?.user_id,
                    recording: publicRecordingUrl,
                    phoneNumber: (lead as any)?.phone,
                    startedAtIso: new Date(Date.now() - (callDuration || 0) * 1000).toISOString(),
                    durationSeconds: callDuration,
                    summary: summary || null,
                })
                console.log(\`[VOBIZ STATUS] call_logs recording \${callLogSync.action}\${callLogSync.callLogId ? ' ' + callLogSync.callLogId : ''}\${callLogSync.reason ? ' — ' + callLogSync.reason : ''}\`)
            }

            // Persist the carrier's call uuid. Recordings frequently appear well after this callback
            // gives up (13 s), and without the uuid nothing can go back for them later.
            if (callUuid) {
                try {
                    const rawCf = (lead as any)?.custom_fields
                    let cf: any = {}
                    if (typeof rawCf === 'string') { try { cf = JSON.parse(rawCf || '{}') } catch { cf = {} } }
                    else if (rawCf && typeof rawCf === 'object') cf = rawCf
                    updatePayload.custom_fields = { ...cf, vobiz_call_uuid: callUuid, vobiz_recording_sweeps: 0 }
                } catch {
                    /* custom_fields is best-effort bookkeeping */
                }
            }`,
  'vobiz callback attaches the recording to call_logs and stores the call uuid',
);

// the import for the new helper
patch(
  'app/api/voice/vobiz/status-callback/route.ts',
  `import { storeRecording } from '@/lib/automation/recording-store'`,
  `import { storeRecording } from '@/lib/automation/recording-store'
import { attachRecordingToCallLog } from '@/lib/automation/call-log-sync'`,
  'vobiz callback imports attachRecordingToCallLog',
);

// ── 2. call-logs GET: sign the stored value ───────────────────────────────────────────────
patch(
  'app/api/crm/call-logs/route.ts',
  `    const logs = callLogs || []`,
  `    // Sign every stored recording before it reaches the client.
    //
    // The column holds an R2 object KEY, or — on rows written before the archive path existed — a
    // \`/object/public/...\` path into the PRIVATE lead-voice-recordings bucket, which answers 400 to a
    // browser. Returning either raw is why saved recordings "do not play".
    let logs: any[] = callLogs || []
    if (logs.some((r: any) => r?.recording_url)) {
      const adminForSigning = createAdminClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
      )
      const { playableRecordingUrl } = await import('@/lib/automation/recording-store')
      logs = await Promise.all(
        logs.map(async (row: any) => {
          if (!row?.recording_url) return row
          try {
            const playable = await playableRecordingUrl(adminForSigning as any, row.recording_url)
            return { ...row, recording_url_raw: row.recording_url, recording_url: playable || row.recording_url }
          } catch {
            return row
          }
        })
      )
    }`,
  'call-logs GET signs stored recordings',
);

// ── 3. carrier credentials out of source ─────────────────────────────────────────────────
patch(
  'utils/vobiz-helper.ts',
  `    let authId = process.env.VOBIZ_AUTH_ID || 'MA_HOSGFZ86'
    let authToken = process.env.VOBIZ_AUTH_TOKEN || 'RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU'`,
  `    // Credentials come from the environment only. A literal token in source is a secret in git
    // history, and it hides a misconfiguration: an account with no sub-account credentials silently
    // fell back to whichever account the hardcoded pair belonged to, and asked it for a recording it
    // could not see.
    let authId = (process.env.VOBIZ_AUTH_ID || '').trim()
    let authToken = (process.env.VOBIZ_AUTH_TOKEN || '').trim()`,
  'vobiz-helper: fetch credentials from env only',
);

patch(
  'utils/vobiz-helper.ts',
  `    const authId = process.env.VOBIZ_AUTH_ID || 'MA_HOSGFZ86'
    const authToken = process.env.VOBIZ_AUTH_TOKEN || 'RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU'`,
  `    const authId = (process.env.VOBIZ_AUTH_ID || '').trim()
    const authToken = (process.env.VOBIZ_AUTH_TOKEN || '').trim()
    if (!authId || !authToken) {
        console.warn('[VOBIZ HELPER] VOBIZ_AUTH_ID / VOBIZ_AUTH_TOKEN are not set; cannot terminate a call')
        return false
    }`,
  'vobiz-helper: terminate credentials from env only',
);

// the fetch helper should say so rather than silently returning null
patch(
  'utils/vobiz-helper.ts',
  `    try {
        const url = \`https://api.vobiz.ai/api/v1/Account/\${authId}/Recording/?call_uuid=\${callUuid}&limit=1\``,
  `    if (!authId || !authToken) {
        console.warn('[VOBIZ HELPER] VOBIZ_AUTH_ID / VOBIZ_AUTH_TOKEN are not set; cannot look up a recording')
        return null
    }

    try {
        const url = \`https://api.vobiz.ai/api/v1/Account/\${authId}/Recording/?call_uuid=\${callUuid}&limit=1\``,
  'vobiz-helper: warn when credentials are missing',
);

// ── 4. schedule the sweep ────────────────────────────────────────────────────────────────
{
  const p = `${ROOT}/vercel.json`;
  const raw = fs.readFileSync(p, 'utf8');
  if (raw.includes('/api/cron/recording-sweep')) {
    miss.push('vercel.json already has the sweep (skipped)');
  } else {
    const j = JSON.parse(raw);
    j.crons = Array.isArray(j.crons) ? j.crons : [];
    j.crons.push({ path: '/api/cron/recording-sweep', schedule: '*/10 * * * *' });
    fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n', 'utf8');
    done.push('vercel.json schedules recording-sweep every 10 minutes');
  }
}

console.log(done.map((d) => `ok   ${d}`).join('\n'));
if (miss.length) console.log(miss.map((m) => `MISS ${m}`).join('\n'));
console.log(`\n${done.length} applied, ${miss.length} missed`);
