import fs from 'node:fs';

const msg = `Recordings reach the call history, and arrive even when they are late

Procolor Film Academy has 1,531 leads, 14 archived recordings and ZERO call_logs rows pointing at any
of them. The audio existed; the row the call-history screen reads did not. Two callbacks wrote to two
tables and neither knew about the other.

Saved but invisible. The Vobiz status callback archived the audio and set
leads.voice_recording_url, and never created a call_logs row. The generic status callback did insert
one, with recording_url read from the form body - where it is absent, because the carrier has not
published the recording yet when the hangup arrives. So the column was null for every recent call.

Late arrivals lost. The carrier was given 3s + 5s + 5s to publish a recording, then abandoned for
good. A recording that appears at 30s was gone even though the carrier still had it.

Unplayable when present. The stored value was a /object/public/ path into lead-voice-recordings, which
is a PRIVATE bucket: HTTP 400 to every browser. The read path handed that straight to the player.

So: lib/automation/call-log-sync.ts reconciles the two tables - it attaches the recording to the call
log for that call, or creates the row the carrier never made. The Vobiz callback now calls it and
persists the call uuid, so /api/cron/recording-sweep (every 10 minutes, capped at 8 calls and 8 tries
each, 48h window) can collect a recording that arrived late. The call-logs GET signs every stored
value through playableRecordingUrl, so a key or a legacy private-bucket path becomes something that
plays.

The Vobiz credentials are out of source. They were literal fallbacks in utils/vobiz-helper.ts - a
secret in git history, and worse, a hiding place for a misconfiguration: an account with no
sub-account credentials quietly asked the master account for a recording it could not see. They now
come from env only, and the helpers warn instead of returning null in silence.

Backfilled the 14 rows for Procolor so the recordings are visible now rather than only for future
calls. vercel.json schedules the sweep. tsc exit 0; verify:video-plan 58, verify:attachments-storyboard
124, verify:image-skill 115, verify:credits 67, verify:scenarios 14 clean.
`;

fs.writeFileSync('C:/Users/Adrolls/Desktop/nobogent-app/nobogent/.commit-msg-v3.txt', msg, 'utf8');
console.log('written', Buffer.byteLength(msg), 'bytes');
