# Call Recording Sync

The one feature the native app has that the web app does not. It has its own
settings page, reached from a row in the profile (`Profile → Device & Calling →
Call Recording Sync`), exactly like every other settings destination.

---

## The premise, stated plainly

**Android does not let a third-party app record a phone call.** The audio source
that made this possible was removed in Android 10 and has not come back. No app
that claims to record calls on a modern Android phone is doing it through a
supported API.

What many phones sold in India *do* have is a recorder built into the dialler —
MIUI, ColorOS, Realme UI, Funtouch OS, One UI and OxygenOS all ship one. Those
recorders write each call to an ordinary audio file in an ordinary folder.

So this feature does not record anything. It **reads what the phone already
wrote**, works out which call — and therefore which CRM lead — each file belongs
to, and attaches the audio to that lead's timeline.

That distinction drives the whole design: the setting is called *sync*, the
permission copy says "read", and the screen's "How this works" note repeats it.

---

## What happens on a sync

Two steps, in this order, because the second one attaches to a row the first one
created.

### 1. Call log → `POST /api/crm/call-logs`

The device call log since the look-back window (7/14/30 days) is mapped to the
shape the endpoint already accepts:

```json
{ "callLogs": [ {
    "phoneNumber": "+919000000001",
    "callType": "OUTGOING",
    "duration": 63,
    "status": "CONNECTED",
    "startedAt": "2026-03-14T04:30:00.000Z",
    "hasRecording": true
} ] }
```

The server matches by the last ten digits of the number, windows ±3 minutes to
avoid duplicates, and returns `{ syncedCount, matchedLeadsCount, totalLogsInDb }`.

### 2. Recordings → `POST /api/crm/call-recordings`

Each matched recording is uploaded as `multipart/form-data` with
`file`, `leadId` and `phoneNumber`. The endpoint authenticates the **Supabase
bearer token** (it was written to support native Android uploads), stores the
audio in Cloudflare R2, links it to the `call_logs` row, and inserts a
`CALL_RECORDING` entry into `lead_history` so it appears on the lead's timeline.

**Both endpoints already existed.** Nothing on the server needed to change.

---

## The matching engine

This is the part that has to be right, so it is pure Dart with no device or
network dependency, and it is covered by `test/data/call_recording_match_test.dart`.

Two independent routes, because neither is reliable alone.

### Route 1 — call log + timestamp (strong)

For every call in the log that actually connected (duration > 0), whose number
matches a lead, find the recording whose file time is closest.

The subtlety that makes this work across OEMs: **recorders disagree about when
they stamp the file.** Some write it when the recording closes (call *end*),
others when it opens (call *start*). A five-minute call is therefore five minutes
away from the end stamp. So the delta is measured against **both** ends of the
call and the smaller one wins.

Confidence:

| Condition | Score |
|---|---|
| base | 0.55 |
| delta ≤ 10 s | +0.32 |
| delta ≤ 45 s | +0.26 |
| delta ≤ 120 s | +0.16 |
| delta ≤ tolerance | +0.06 |
| size-implied duration within 0.7–1.4× of call duration | +0.10 |
| size-implied duration wildly off (<0.35× or >2.5×) | −0.10 |

Capped to 0.05–0.99. An exact match scores ~0.97.

### Route 2 — the filename (weak)

Used only for recordings Route 1 did not claim. Several recorders name the file
after the contact or number (`Call_+919000000001_20260314.m4a`). A ten-digit
window slides across the digits in the name and is looked up in the lead index.
Fixed confidence **0.45**, which sits below the default 0.60 threshold — so a
filename match appears in the preview but does not upload without the user
lowering the threshold.

### Guarantees

- One recording is never claimed twice, and one call never claims two recordings.
  Candidates are sorted by confidence and assigned greedily.
- A missed or rejected call (`duration == 0`) can never claim a recording.
- A number that is not a lead never produces a match.

---

## The Android bridge

`android/app/src/main/kotlin/com/nobogent/app/CallRecordingsBridge.kt`, exposed
over the `nobogent/call_recordings` method channel by `MainActivity`.

Deliberately small and **read-only**. Matching, deciding and uploading all live in
Dart, where they are testable.

| Method | Purpose |
|---|---|
| `status` | permission snapshot |
| `requestPermissions` | system dialogs for call log + notifications |
| `openAllFilesSettings` | deep-link to the per-app toggle |
| `openNotificationSettings` | deep-link to notification settings |
| `recordingDirectories` | which known folders exist, and how many files |
| `scanRecordings` | candidate audio files modified since a timestamp |
| `callLogSince` | call log rows since a timestamp |
| `stageContentId` | copy a MediaStore-only entry into the app cache |

Scans run on a worker thread; results are posted back to the platform thread.

### Folders searched

24 known recorder paths, most-specific first — `MIUI/sound_recorder/call_rec`,
`Recordings/Call`, `Record/Call`, `Recorder/Call`, `Sounds/CallRecord`,
`Documents/Call Recordings`, `Android/media/com.miui.soundrecorder`, and so on —
plus any folder the user adds, plus a MediaStore query as a fallback for Android
13+ builds where All-files access was refused but audio access was granted.
Recursion is bounded to depth 4 and 400 files.

---

## Permissions, and why each one

All requested **at runtime, from the feature's own screen, with a rationale** —
never on first launch. An account that never opens this screen is asked for
nothing.

| Permission | Why | If refused |
|---|---|---|
| `MANAGE_EXTERNAL_STORAGE` | Read the OEM recorder's folder. No dialog exists — it is a Settings toggle, so the screen deep-links to it. Play Console requires a policy declaration for this permission. | Fall back to MediaStore via `READ_MEDIA_AUDIO` |
| `READ_MEDIA_AUDIO` | The narrower Android 13+ route to the same files | Feature cannot read files |
| `READ_CALL_LOG` | Know which number, when, and for how long — without it a recording is an orphan file | Filename matching only, at low confidence |
| `READ_PHONE_STATE` | Several OEM builds gate the call-log provider on the pair | — |
| `POST_NOTIFICATIONS` | Progress while a batch uploads | Syncs silently |

---

## Settings

Stored on the device in `SharedPreferences` under `callrec.settings.v1`.
Device-local by design: recording folder paths are meaningless on any other
phone, and none of this belongs in `profiles`.

| Setting | Default | Notes |
|---|---|---|
| `enabled` | **off** | Master switch. Nothing is read until this is on. |
| `autoSync` | on | Run on foreground, if due |
| `frequency` | every 15 min | Realtime / 15 min / 30 min / Manual |
| `onlyMatchedLeads` | **on** | Never upload a recording that has no lead |
| `minConfidence` | 0.60 | Lenient 0.40 / Balanced 0.60 / Strict 0.80 |
| `toleranceSeconds` | 180 | 1 / 3 / 10 minutes |
| `lookbackDays` | 14 | 7 / 14 / 30 days |
| `syncCallLog` | on | Push call metadata as well as audio |
| `wifiOnly` | off | — |
| `extraDirs` | `[]` | User-added folders and OEM presets |

Files already uploaded are remembered by
`path|sizeBytes|modifiedMs` in `callrec.synced.v1`, so a resync does not
re-upload. Receipts live in `callrec.history.v1`, capped at 200 entries.

---

## Automatic sync

`RecordingAutoSync` sits above the router in `app.dart` and runs on first frame
and on every `AppLifecycleState.resumed`, doing nothing unless
`settings.autoSyncDue` is true (enabled + autoSync + frequency elapsed).

This is the honest version of what the web app's `CallTrackingListener` does.
A phone will kill a background task without warning, so the rule is
"on foreground, if due" — the moment the owner actually opens the app — rather
than pretending to be a background service.

A failure in an automatic run is swallowed: it never surfaces a banner on launch.
The settings screen is where a failure is reported, with the reason per file.

---

## Verification

- `flutter analyze` — clean.
- `flutter test` — 113 tests, including 16 covering the matching engine.
- `flutter build apk --debug` — builds; the merged manifest carries all six
  permissions.

**Not verified on a physical phone.** No Android device or emulator was attached
during development, so the OEM paths, the All-files-access round trip and the
recording-file timestamps have not been exercised against real hardware. The
Kotlin compiles and the pure logic is tested; the device behaviour is the part
that still needs a real handset with a working call recorder.
