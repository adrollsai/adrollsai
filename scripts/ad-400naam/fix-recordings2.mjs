/**
 * The four patches the first pass missed: multi-line anchors against CRLF files.
 * Same lesson as before — build the needle as lines joined by `\r?\n`.
 */
import fs from 'node:fs';

const ROOT = 'C:/Users/Adrolls/Desktop/nobogent-app/nobogent';
const done = [];
const miss = [];

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pat = (...ls) => new RegExp(ls.map(esc).join('\\r?\\n'), 'm');

function patch(file, fromLs, to, note) {
  const p = `${ROOT}/${file}`;
  const t = fs.readFileSync(p, 'utf8');
  const re = pat(...fromLs);
  if (!re.test(t)) {
    miss.push(note);
    return;
  }
  fs.writeFileSync(p, t.replace(re, to), 'utf8');
  done.push(note);
}

// ── 1. vobiz status callback: attach to call_logs + persist the uuid ─────────────────────
patch(
  'app/api/voice/vobiz/status-callback/route.ts',
  [
    '                updatePayload.voice_recording_url = publicRecordingUrl',
    '            }',
  ],
  `                updatePayload.voice_recording_url = publicRecordingUrl

                // The CRM call history reads call_logs, and nothing ever created a row there for a
                // Vobiz AI call — which is why the list is empty even when the audio was archived.
                // attachRecordingToCallLog updates the row for this call, or creates it.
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
  'vobiz callback attaches to call_logs and stores the uuid',
);

// ── 2. vobiz-helper: fetch credentials from env only ─────────────────────────────────────
patch(
  'utils/vobiz-helper.ts',
  [
    "    let authId = process.env.VOBIZ_AUTH_ID || 'MA_HOSGFZ86'",
    "    let authToken = process.env.VOBIZ_AUTH_TOKEN || 'RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU'",
  ],
  `    // Credentials come from the environment only. A literal token in source is a secret sitting in
    // git history, and it hides a misconfiguration: an account with no sub-account credentials fell
    // back to whichever account the hardcoded pair belonged to and asked it for a recording it
    // could not see.
    let authId = (process.env.VOBIZ_AUTH_ID || '').trim()
    let authToken = (process.env.VOBIZ_AUTH_TOKEN || '').trim()`,
  'vobiz-helper: fetch recording credentials from env only',
);

// ── 3. vobiz-helper: terminate credentials from env only ─────────────────────────────────
patch(
  'utils/vobiz-helper.ts',
  [
    "    const authId = process.env.VOBIZ_AUTH_ID || 'MA_HOSGFZ86'",
    "    const authToken = process.env.VOBIZ_AUTH_TOKEN || 'RGoIxkVVdY9uRBngaoUSP9Jy0ylLfptistrm2ijpvtM9Yusx6sOjACyOj15FUlzU'",
  ],
  `    const authId = (process.env.VOBIZ_AUTH_ID || '').trim()
    const authToken = (process.env.VOBIZ_AUTH_TOKEN || '').trim()
    if (!authId || !authToken) {
        console.warn('[VOBIZ HELPER] VOBIZ_AUTH_ID / VOBIZ_AUTH_TOKEN are not set; cannot terminate a call')
        return false
    }`,
  'vobiz-helper: terminate credentials from env only',
);

// ── 4. vobiz-helper: a missing credential must say so, not return null silently ──────────
patch(
  'utils/vobiz-helper.ts',
  [
    '    try {',
    '        const url = `https://api.vobiz.ai/api/v1/Account/${authId}/Recording/?call_uuid=${callUuid}&limit=1`',
  ],
  `    if (!authId || !authToken) {
        console.warn('[VOBIZ HELPER] VOBIZ_AUTH_ID / VOBIZ_AUTH_TOKEN are not set; cannot look up a recording')
        return null
    }

    try {
        const url = \`https://api.vobiz.ai/api/v1/Account/\${authId}/Recording/?call_uuid=\${callUuid}&limit=1\``,
  'vobiz-helper: warn when credentials are missing',
);

console.log(done.map((d) => `ok   ${d}`).join('\n'));
if (miss.length) console.log(miss.map((m) => `MISS ${m}`).join('\n'));
console.log(`\n${done.length} applied, ${miss.length} missed`);
