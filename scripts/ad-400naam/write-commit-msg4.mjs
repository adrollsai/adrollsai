import fs from 'node:fs';

const msg = `Recordings come back without needing a uuid we never stored

The first sweep was useless in practice: it only looked at leads whose vobiz_call_uuid had been saved,
and none had one, so it found nothing and every recording the carrier was still holding stayed lost.
The bug was unchanged for every call already made.

So I measured the carrier's API instead of assuming it. GET /Account/{id}/Recording/ returns
newest-first with call_uuid, to_number, recording_url, recording_duration_ms and add_time - everything
needed to recognize a recording. But from/to are IGNORED (an ancient window still returned today's
items) and limit caps at 20, so there is no way to ask for a time range.

The sweep now pages the newest 100 recordings and matches each one to a lead by the last ten digits of
the dialled number. The matching is pure and gated: a lead is matched at most once, a recording is used
at most once, the phone must agree, and a duplicate phone resolves to the lead whose last call is
closest to the recording's timestamp. A lead is only matched when it has no recording, which makes the
run idempotent - a recovered call stops being a candidate, so nothing is downloaded twice.

It also lists with each tenant's own sub-account credentials as well as the platform pair, because a
tenant's recordings are not visible to the master account.

And the read paths that hand a recording to a player now sign it. leads.voice_recording_url holds an
R2 key or a legacy /object/public/ path into the PRIVATE lead-voice-recordings bucket, which returns
400 to a browser - the demo player and the flagged-questions list were rendering that raw.

Gates: verify:recording-recovery 29 new. verify:video-plan 58, verify:attachments-storyboard 124,
verify:image-skill 115, verify:credits 67. tsc exit 0.
`;

fs.writeFileSync('C:/Users/Adrolls/Desktop/nobogent-app/nobogent/.commit-msg-v4.txt', msg, 'utf8');
console.log('written', Buffer.byteLength(msg), 'bytes');
