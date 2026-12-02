# Play Store release runbook

Everything here is either a Play Console click (nobody can do it for you) or a
build step. Read the two questions at the top first — they decide which path you
are on.

---

## Q1: Do we have the keystore that signed versionCode 3?

**No.** Verified on this machine:

- the only keystore on disk is `C:\Users\Adrolls\.android\debug.keystore`
- no `android/key.properties` exists in either the Capacitor or the Flutter project
- `android/app/build.gradle` (the Capacitor shell) has **no `signingConfigs` block
  at all**, so versionCode 3 was never signed by a release key stored in this repo
- no `*.jks` / `*.keystore` was ever committed to git

So whatever signed code 3 is not here. Practically that is fine **if Play App
Signing is enrolled** (it is mandatory for apps published since 2021): Google
holds the *app signing key* and you only ever needed an *upload key* — which can
be replaced.

**Play Console → your app → Setup → App signing → "Request upload key reset".**
Takes 1–2 business days. After it is approved you generate a fresh key and
everything below works.

Do not delete or re-create the Play listing. The app signing key never changes;
only the upload key does.

## Q2: Which build is "current"?

| | applicationId | versionCode | versionName | notes |
|---|---|---|---|---|
| Capacitor shell (root `android/`) | `com.nobogent.app` | 3 | 1.0.2 | the existing listing |
| Flutter app (`mobile/`) | `com.nobogent.app` | 4 | 2.0.0 | this port |

Same applicationId, so the Flutter build publishes as an **update**, not a new
app. `4 > 3`, so it is accepted.

**Fastest route to Production: promote the build already sitting in closed
testing.** No rebuild, no signing, no keystore needed. If you only need "the app
live on Play" today, do that and treat the Flutter app as the next release.

---

## Path A — promote the existing closed-testing build (no build needed)

1. Play Console → your app → **Testing → Closed testing**
2. Pick the track that has a build with **"Available to testers"**
3. **Promote track → Production**
4. Fill: **release notes**, **countries**, then **Start rollout to Production**
   (use a **staged rollout** — 20% first)
5. Clear the **"Declare your trader status"** banner in the dashboard — rollout
   is blocked until it is answered
6. If the Play Console shows **"Apply for access to production"**, that is the
   account gate, not a publish button: click it and answer the questionnaire
   (it is about whether you have tested with real users, and you have three
   testing items ticked, so answer using those). Approval can take a few days.

Declarations you will be asked for, whichever path you take:

- **Data safety** — this app collects name, email, phone, and call recordings.
  Call recording is the one to be careful with: declare audio collection, say it
  is optional and user-initiated, and that it is transmitted.
- **Account deletion URL** — required for any app with accounts.
- **Content rating** questionnaire
- **Ads** — does the app contain ads (the app *manages* ads; it does not display
  third-party ads)
- **Target audience**

---

## Path B — ship the Flutter app (2.0.0 + 4)

### 1. Get an upload key

Only after the upload-key reset is approved:

```powershell
keytool -genkey -v -keystore nobogent-upload.jks `
  -keyalg RSA -keysize 4096 -validity 10000 -alias upload
```

Create `mobile/android/key.properties` (gitignored — never commit it):

```properties
storeFile=../nobogent-upload.jks
storePassword=…
keyAlias=upload
keyPassword=…
```

**Back this file and the .jks up somewhere permanent.** Losing them again means
another 1–2 day reset.

`mobile/android/app/build.gradle.kts` already reads that file and switches to the
`upload` signing config automatically. Without it, release builds fall back to the
debug key **and print a loud warning** — because a debug-signed `.aab` builds
fine and is only rejected later, at upload.

### 2. Build the bundle

```powershell
cd mobile
flutter build appbundle --release `
  --dart-define=NOBO_SUPABASE_URL="https://hpssqssdewmkmafxlfud.supabase.co" `
  --dart-define=NOBO_SUPABASE_ANON_KEY="<anon key>" `
  --dart-define=NOBO_API_BASE_URL="https://app.nobogent.com"
```

Output: `mobile/build/app/outputs/bundle/release/app-release.aab`

### 3. Prove the signing before uploading

```powershell
keytool -printcert -jarfile mobile\build\app\outputs\bundle\release\app-release.aab
```

You want `CN=` from **your** upload key, not `CN=Android Debug`. If it says
Android Debug, the Play Console will reject the upload — go back to step 1.

Also worth proving the backend is baked in, the same way CI does for iOS:

```powershell
Select-String -Path mobile\build\app\outputs\bundle\release\app-release.aab -Pattern "hpssqssdewmkmafxlfud" -SimpleMatch
```

No match = the app will open in demo mode.

### 4. Upload

Play Console → **Testing → Internal testing** first (fast review, small
audience), then promote through Closed → Production. Uploading straight to
Production works but wastes a full review cycle if anything is wrong.

---

## What is still not publishable, and why

- **No upload keystore** — blocks Path B until the reset is approved.
- **`com.nobogent.app` is shared with the Capacitor shell** — correct, but it
  means you cannot have both installed side by side.
- **Call-recording permissions need a Play declaration.** `MANAGE_EXTERNAL_STORAGE`
  is a restricted permission: Play requires a written justification and manual
  review, and will reject the app if it thinks a narrower API would do. The honest
  case here is "read the user's own call recordings from the OEM recorder folder,
  only when the user enables it" — which is a legitimate use, but it is the single
  most likely cause of a rejection. Consider shipping first **without**
  `MANAGE_EXTERNAL_STORAGE` (MediaStore + `READ_MEDIA_AUDIO` only) and adding the
  restricted permission in a later, separately-reviewed update.
