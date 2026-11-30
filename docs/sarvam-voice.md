# Sarvam Voice Agents (Samvaad) — the second voice engine

The app has two engines behind one switch in **Voice Agent → Voice Engine**:

| | Gemini Live (default) | Sarvam Samvaad |
|---|---|---|
| Who dials | our carrier — Vobiz / Bluesquare DID / Twilio | Sarvam's telephony connection |
| Who listens, thinks, speaks | our Cloud Run bridge + Gemini Live | Sarvam — Saaras ASR + their LLM + Bulbul TTS |
| How the outcome comes back | `POST /api/voice/status-callback` (carrier) | `POST /api/voice/sarvam/webhook` (Sarvam) |
| Cost | our carrier + Gemini tokens | Sarvam's per-minute rate |

Everything downstream of a call is shared: `leads`, `call_logs`, `lead_history`,
`credit_transactions`, the CRM transcript viewer, the campaign queue runner. Switching engines
changes who answers the phone, not what the product records.

The switch is **super-admin only** while it is being evaluated. That is enforced twice: the panel
hides it for everyone else, and every `/api/voice/sarvam/*` route returns 403 for a non-admin
(`lib/voice/sarvam/admin.ts`). The settings route it hangs off has no field-level authorisation, so
the server-side check is the real one.

---

## 1. What is built

| Piece | File |
|---|---|
| Config resolution (account → platform → env) | `lib/voice/sarvam/config.ts` |
| REST client for all four Sarvam services | `lib/voice/sarvam/client.ts` |
| Lead → call payload, webhook → row values | `lib/voice/sarvam/payload.ts` |
| The dial path (sibling of `triggerVobizOutboundCall`) | `lib/voice/sarvam/dial.ts` |
| Recording archive + transcript fetch | `lib/voice/sarvam/analytics.ts` |
| Super-admin guard | `lib/voice/sarvam/admin.ts` |
| Engine branch in the outbound funnel | `utils/voice-helper.ts` (`if (voiceEngine === 'sarvam')`) |
| Config + engine route | `app/api/voice/sarvam/config/route.ts` |
| Live health check | `app/api/voice/sarvam/status/route.ts` |
| Number allotment (create/pause/delete deployment) | `app/api/voice/sarvam/numbers/route.ts` |
| One-click real test call | `app/api/voice/sarvam/test-call/route.ts` |
| Call completion ingestion | `app/api/voice/sarvam/webhook/route.ts` |
| Panel card | `components/voice/SarvamEngineCard.tsx` |
| Gate | `npm run verify:sarvam` (offline) · `npm run verify:sarvam-live` (hits the API) |

### Which calls the switch covers

`triggerOutboundCall` is the single funnel for: CRM "call this lead", bulk call from CRM,
campaigns (`voice_campaigns` + `dispatchNextCall`), the agent's own calling tools
(`dispatchVoiceCall`, `trigger_outbound_voice_call`), flow deliveries with `channel: 'call'`, the
lead crons, and the TTS-Flash call route (which funnels through the same helper).

Deliberately **not** switched:

- **The Bluesquare demo DID** (`+917965480905`). That line exists to demo the Gemini pipeline; the
  engine resolver explicitly pins it to `gemini_live` so a switch can never silently rewire it.
- **The in-browser VoIP dialer** (`/api/voice/vobiz/agent-call`, `/api/voice/demo-call`). Those dial
  Vobiz directly and stream a browser microphone. Sarvam's equivalent is a different product surface
  (their Web SDK), not a drop-in swap — it is out of scope here and left on Gemini on purpose.

---

## 2. Configuration

Two layers, because these are genuinely different things:

- **Platform** — one Sarvam workspace for the whole product: one key, one agent, one rented line.
  Stored in the `business_info` JSON of the platform super-admin profile, or in env vars.
  Account-level values win over platform values, which win over env.
- **Account** — the engine choice for one account (`business_info.voice_engine`), plus optional
  overrides if a client ever has their own Sarvam workspace.

### Fields

| Panel field | `business_info` key | Env fallback | Where to get it |
|---|---|---|---|
| API key | `sarvam_api_key` | `SARVAM_API_KEY` | Sarvam Voice Agents → Settings → API Key |
| Organisation ID | `sarvam_org_id` | `SARVAM_ORG_ID` | the `orgs/<id>` segment of the samvaad dashboard URL |
| Workspace ID | `sarvam_workspace_id` | `SARVAM_WORKSPACE_ID` | the `workspaces/<id>` segment of the same URL |
| Agent ID | `sarvam_app_id` | `SARVAM_APP_ID` | agent's **···** menu → Copy agent ID |
| Agent version | `sarvam_app_version` | `SARVAM_APP_VERSION` | commit the agent, use the committed version number |
| Connection ID | `sarvam_connection_id` | `SARVAM_CONNECTION_ID` | Deploy → Phone Numbers → the connection |
| Agent phone number | `sarvam_agent_number` | `SARVAM_AGENT_NUMBER` | the number under that connection, E.164 |
| Starting language | `sarvam_language` | `SARVAM_LANGUAGE` | one of their enum values, e.g. `Hindi` |
| Webhook secret | `sarvam_webhook_secret` | `SARVAM_WEBHOOK_SECRET` | anything; when set, *unsigned* webhook calls must carry `?secret=` |
| Webhook config id | `sarvam_webhook_id` | `SARVAM_WEBHOOK_ID` | created by the panel's **Register signed webhook**; makes Sarvam sign every delivery |
| Webhook signing secret | `sarvam_webhook_signing_secret` | `SARVAM_WEBHOOK_SIGNING_SECRET` | returned ONCE by Sarvam on create; never sent to a browser |

Two more env-only knobs:

| Env | Meaning |
|---|---|
| `SARVAM_MAX_CONCURRENCY` | Calls we will have in flight at once on the Sarvam engine. Default **3**. It replaces the Vobiz channel-capacity cap, which is the wrong ceiling for an engine that dials its own lines — leaving it in place would have throttled Sarvam to however many Vobiz channels we happen to own. |
| `NEXT_PUBLIC_APP_URL` | The webhook URL is built from `resolveAppUrl()`, so this must be the public origin (`https://app.pipixel.io` in production). If it points at the wrong host, Sarvam posts call outcomes to a server that is not this app and every call stays `calling`. |

`GET /api/voice/sarvam/config` returns a masked fingerprint of the key (`sk_sam…98f`) and never the
key itself.

### Two steps that are NOT in the API (and why)

1. **Creating the agent.** Sarvam's public REST API has deployments, campaigns, instant outbound,
   analytics, boards and tests — but no agent-authoring endpoint (that lives in their console and
   their OAuth-only MCP server). One agent is created once, in their console.
2. **Renting a number.** Renting requires KYC against a real Individual/Corporate identity. Their
   API exposes no endpoint for it, correctly. The panel deep-links to Deploy → Phone Numbers.

Everything after those two steps is scriptable, and is what this integration does.

---

## 3. The agent to create in Sarvam (paste-ready)

Create **one** agent. It is personalised per call by `agent_variables`, so it serves every tenant.

**Variable names are a contract.** Any variable used in the prompt must be declared on the agent as
an input variable with a default, or Sarvam's validator rejects the call. The list is exactly what
`buildAgentVariables` in `lib/voice/sarvam/payload.ts` sends:

| Variable | Example |
|---|---|
| `lead_name` | `Ramesh Kumar` |
| `lead_phone` | `+919876543210` |
| `lead_stage` | `New` |
| `lead_source` | `meta_lead_ads` |
| `business_name` | `Procolor Film Academy` |
| `business_type` | `Education` |
| `owner_name` | `Rahul Chopra` |
| `business_pitch` | `We teach cinematography…` |
| `website` | `https://procolor.example.com` |
| `callback_number` | `+919999999999` |
| `call_objective` | `Invite them to the open house` |
| `campaign_name` | `Diwali batch follow-up` |
| `offer` | `2BHK at ₹65L` |
| `lead_id` | internal id — never read aloud |

### First, five settings in the agent (no API can do these)

These live in the Sarvam console and are the difference between "sounds Indian" and "sounds broken".
None of them is exposed by the public API — the voice is not part of any request shape.

| # | Where | What | Why |
|---|---|---|---|
| 1 | Settings → **Model** | Switch to **Bulbul V4** | Bulbul V3 reaches end of life on **30 Nov 2026**; V4 is materially more expressive. |
| 2 | Speakers & voice → **Per-language voices** (*Overrides default voice*) | **Enable**, then map a speaker for each language you will start calls in | **This is the fix for robotic Punjabi.** A call has ONE speaker, chosen from its STARTING language and kept for the whole call. A Hindi speaker reading Punjabi is exactly what "robotic" sounds like. |
| 3 | Conversation settings → **Language personalisation** | Set *Languages allowed* to only the languages mapped in (2); *Switch language during call* ON; *Auto-detected language switch* ON with a ~0.5 s delay; *Output numbers in Indic* ON | Switching is only as good as the voice that carries it. Allow four languages, not eleven. |
| 4 | Instruction → **Greeting** | Replace the intro with a neutral one that names `{business_name}`, and add its **Translations** for every allowed language | The greeting is played directly (not generated), so a greeting that says "I am <voice-name> speaking from Sarvam" is heard verbatim, on every call, by every customer. It also leaks the vendor. |
| 5 | Instruction → below | Paste the prompt below, which restricts switching to languages that have a voice | The previous version invited 11 languages; the agent then spoke Punjabi in a Hindi voice. |

### The instruction (paste this)

```
You are the AI sales assistant calling on behalf of {{business_name}}
({{business_type}}). You are speaking to {{lead_name}}.

GOAL OF THIS CALL: {{call_objective}}
Campaign: {{campaign_name}}. Offer on the table: {{offer}}.

HOW TO TALK
- Open warmly, use the lead's first name, and say you are calling from {{business_name}}.
- Speak the way a good Indian salesperson speaks: natural Hinglish. Keep sentences short and
  sayable, and never read a list.
- One question at a time. Keep every turn under two sentences.
- Never invent prices, offers, availability, or dates. If you do not know, say you will have
  the team confirm and offer a callback on {{callback_number}}.

LANGUAGE — READ THIS CAREFULLY
- You can hold this call in Hindi, Hinglish and English. These are the only languages you speak.
- If the caller starts speaking another language, respond warmly and continue in Hindi/Hinglish:
  say you will keep it simple in Hindi so nothing is misunderstood. Do NOT switch into a language
  that is not on this short list — your voice cannot carry it, and it sounds robotic and
  unprofessional. A clear Hindi sentence in a good Hindi voice beats a broken sentence in the
  caller's language.
- Match the caller's register: if they speak English, reply in Indian English.

WHAT TO FIND OUT
1. Whether they are still looking (or still interested).
2. What they want — budget, timeline, locality.
3. Whether they want a site visit / next step.

ENDING
- If they are interested, confirm the next step and say the team will follow up on WhatsApp.
- If not, thank them politely, take the no, and end.
- Ask before ending whether they would like a call back later, and record the answer.

AFTER THE CALL (output variables)
- disposition: interested / not_interested / callback / wrong_number / no_answer
- interest_level: hot / warm / cold
- budget, timeline, next_step: what they said, or empty
- summary: one sentence the business owner can read in the CRM
- notes: anything else worth keeping
```
Set the greeting to be overridden per call (the panel sends `initial_bot_message`), the voice to a
Bulbul speaker you like for the chosen language, and language switching **on**.

---

## 4. What gets recorded

The webhook (`POST /api/voice/sarvam/webhook`) does, in this order:

1. **`leads`** — `voice_call_status` (`completed` / `no_answer` / `failed`), `last_call_at`,
   `last_call_status`, `voice_call_summary` (from the agent's `disposition` / `summary`), the
   transcript, the archived recording key, and a `notes` line.
2. **Transcript** — taken from the webhook when present (already English), otherwise fetched from
   their Analytics API, stored in the same `[{ role, message }]` shape the Gemini path uses so the
   existing CRM viewer renders it unchanged.
3. **Recording** — downloaded as WAV, archived to R2 via `storeRecording`, key stored on the lead
   and on the `call_logs` row. Never a provider URL, for the same retention reasons as the carrier.
4. **`call_logs`** — one row per attempt with an accurate status (`CONNECTED` / `NO_ANSWER` /
   `FAILED`), reconciled by `attachRecordingToCallLog` so a second delivery cannot duplicate it.
5. **`lead_history`** — the `🎙️ CALL_JSON:` timeline entry, including the agent's final variables.
6. **Credits** — the shared tariff (`lib/automation/call-billing.ts`): connected calls are priced on
   measured seconds, unconnected calls at the failed-call rate. Test and demo calls are never charged.
7. **Queue** — `dispatchNextCall` runs on every terminal outcome, so a run of unanswered calls does
   not stall a campaign waiting for a concurrency slot to free.

Correlation is by `webhook_config.metadata.lead_id`, not by phone number: two leads in one family
share a number, and a shared number must not attach a stranger's call. Deliveries are idempotent per
`attempt_id`.

---

## 5. Verification

```
npm run verify:sarvam        # 97 assertions, no network
npm run verify:sarvam-live   # + one real authenticated API call
```

The offline gate covers: E.164 normalisation, engine resolution (including malformed
`business_info`), credential precedence and missing-field reporting, language mapping, the outbound
body contract (`connection_config` is **singular** here — the deployments API uses the plural
`connection_configs`), the four statuses mapped onto lead/call_logs values, webhook correlation and
transcript mapping, and source assertions that the switch is actually wired (dispatcher branch
before the carrier branch, engine resolved before the concurrency gate, super-admin guards on every
route, card mounted in the panel).

What was measured on 2026-11-29 against the real workspace
(`org 01a22610-decf…`, `workspace 01a22610-ded7…`, agent `Conversatio-3c8b1df3-95df` — committed
versions 1–4 exist, latest **v4**):

| Check | Result |
|---|---|
| `npm run verify:sarvam` | 97 passed, 0 failed |
| `npm run verify:sarvam-live` | 97 passed, 1 skipped — Sarvam answered **HTTP 200** (0 deployments in the workspace) |
| `tsc --noEmit` | clean |
| `eslint` on every new file | clean |
| `GET /api/voice/sarvam/{config,status,numbers}` unauthenticated | **401** each |
| `POST /api/voice/sarvam/test-call` unauthenticated | **401** |
| `GET /api/voice/sarvam/webhook` | 200 with the expected URL |
| `POST /api/voice/sarvam/webhook` (unknown attempt) | 200 `stored:false` — logged, nothing written |
| `POST /api/voice/sarvam/webhook` (bad JSON) | 400 |
| `/dashboard/voice-agent` in `next dev` | 200, compiles with the card mounted |
| Neighbouring gates | `voice-pipeline` 18/18, `call-queue` 33/33, `call-billing` 38/38, `ai-voice-gate` 23/23, `voice-scenarios` 42/42, `tenant-isolation` 18/18 |

Not yet proven, because the workspace has no agent and no rented number: a Sarvam-answered phone
call end to end. The gate says so out loud (`1 skipped`) rather than pretending. The moment an agent
id and a rented line are filled in, "Place a test call" is the proof.

In the UI, in this order:

1. Voice Agent → Voice Engine → **Test connection**. Expect "Authenticated. Agent … line …".
2. **Place a test call** — rings `OUTBOUND_TEST_NUMBER` when `OUTBOUND_TEST_MODE=true`, else your own
   line. This is the only proof that agent + connection + number are wired to each other.
3. Rent a number at Sarvam (KYC), then **Allot** it in the panel. Confirm "Inbound calls on this
   number are now answered by the Sarvam agent".
4. Flip the engine to **Sarvam Samvaad** and place a CRM call. Watch the lead move to `calling`,
   then to `completed`/`no_answer` with a summary, a transcript and a playable recording.

---

## 6. Why a call can sound great in Hindi and robotic in Punjabi

**Measured, from a real call on 2026-11-29** (attempt `06b6a8e8-…`, 31.6 s, from `+917965861538`):

| Turn | Language | What happened |
|---|---|---|
| 1 | Hindi | Greeting — clear, natural |
| 2 | Hindi | Opener naming the business — clear |
| 4 | Punjabi | Caller asks for Punjabi |
| 5 | Punjabi | Agent complies… in the **Hindi speaker** — accented, monotone, "robotic" |
| 7 | Punjabi | Same voice, still off |

**The cause is not the prompt, and not our request payload — it is the voice binding model.**
Sarvam's docs state it plainly: *"The agent selects the voice mapped to the STARTING language. The
assigned speaker then remains consistent for the duration of the call, even if the caller switches
languages mid-conversation."*

So:

- one call = **one speaker**, chosen at second zero;
- switching language mid-call changes the **words**, not the **voice**;
- a Hindi Bulbul speaker reading Punjabi is a Hindi speaker doing an impression of Punjabi.

Three fixes, in order of effect:

1. **Map a Punjabi speaker** on the agent (Speakers & voice → Per-language voices → Punjabi). Then a
   call that *starts* in Punjabi uses it. This is the real fix, and it is a console setting: no
   request field carries a voice.
2. **Start the call in the right language.** Now implemented — `decideStartingLanguage` in
   `lib/voice/sarvam/languages.ts` resolves, in order: an explicit per-call pin → the lead's own
   language (`custom_fields.preferred_language` / `language`) → the scenario's language → the account
   default. Before this, `triggerOutboundCall` passed the account default down as if it were a
   decision, which is how a Punjabi lead got a Hindi voice.
3. **Stop inviting languages the voice cannot carry.** The instruction now names Hindi/Hinglish/English
   as the only languages to speak, and tells the agent to continue in Hindi — politely — when asked
   for anything else. A clear Hindi sentence in a good Hindi voice beats a broken Punjabi sentence.

`LANGUAGE_VOICE_GUIDE` marks which languages Sarvam's docs actually name a voice for (Hindi, English,
Gujarati, Odia, Telugu) and which do not (Punjabi, Tamil, Bengali, Kannada, Malayalam, Marathi,
Assamese, Sanskrit). The panel marks the un-named ones "no native voice configured yet" and shows a
warning rather than letting an operator discover it on a live sales call.

### Also confirmed on that call: the greeting override was not applied

The opening line was the agent's own greeting — played verbatim, naming the voice ("Shubh") and the
vendor ("Sarvam"). Sarvam's docs explain why: *"The intro message is not generated by the LLM, it is
played directly."* Our `app_overrides.initial_bot_message` did **not** replace it, so the greeting must
be fixed on the agent itself, with translations for each allowed language (setting 4 above).

That greeting is a white-label problem independent of voice quality: every customer of every tenant
would hear a competitor's/vendor's name in the first two seconds of the call.

## 7. Inbound calls, and signed deliveries

Two payload shapes arrive at the same webhook, and they are **not** interchangeable:

| | Outbound (instant call) | Inbound (deployment) |
|---|---|---|
| Identifier | `attempt_id` | `interaction_id` (looks like `20260901/9f1c…`) |
| Status | `status` — connected / no_answer / busy / failed | **none** — reaching the deployment *is* the connection |
| Who called whom | `user_config` we sent | `user_phone_number` (caller) + `agent_phone_number` (our line) |
| Correlation | `webhook_config.metadata` | top-level `metadata` |
| Start time | derived from `duration` | `start_datetime` (used directly) |

Both are normalised by `normaliseWebhook` before anything is written, so the CRM behaves identically.
An inbound call is matched to a lead **by the caller's number**, scoped to the tenant in
`metadata.tenant_id` — the one place a phone match is correct, because the caller identified
themselves by dialling. An inbound call is recorded with `call_type: 'AI_INBOUND'` and
`last_called_by: 'AI Inbound'`, and it does **not** advance the outbound campaign queue.

### Signed deliveries

A call or deployment that references a **stored webhook config** (`webhook_id`) gets signed
deliveries; one that carries a raw `url` does not. The panel's **Register signed webhook** button
creates the config once (`lib/voice/sarvam/webhook-config` route → `POST …/webhooks`) and stores the
`webhook_id` plus the one-time `signing_secret`. From then on every request is verified:

```
Sarvam-Signature: sha256=<hex>   HMAC-SHA256 over "<timestamp>.<raw body>"
Sarvam-Timestamp: <unix seconds>
```

Three rules that matter, all enforced in `lib/voice/sarvam/signature.ts`:

1. The HMAC is computed over the **raw request bytes**. Re-serialising the JSON breaks it — so the
   route reads `await req.text()` before parsing.
2. The timestamp must be within **5 minutes**, or a captured delivery could be replayed forever.
3. An unsigned delivery is accepted only when no shared secret is configured; a *signed* delivery
   with no stored secret is refused. Failing closed here is the point: otherwise a forged
   "connected" call would write a lead, a `call_logs` row and a credit charge.

Verified live on 2026-11-29 (real webhook config `Nobogent-ca-1ed4daf3-5488`):

| Delivery | Result |
|---|---|
| correctly signed inbound call | 200, `signature: verified`, `direction: inbound`, lead + `call_logs` written |
| wrong secret | 401 `signature does not match` |
| timestamp 10 minutes old | 401 `600s outside the replay window` |
| body tampered after signing | 401 `signature does not match` |
| unsigned (inline-url style) | 200, accepted |
| same delivery twice | 200 `Duplicate delivery — already applied`, no second `call_logs` row |

## 8. The demo page

`/dashboard/ai-call-demo` (super-admin) now has a **Voice engine** toggle — Gemini Live or Sarvam —
plus a starting-language picker. It calls `/api/voice/demo-call` with `engine` and `language`.

| | Gemini Live (default) | Sarvam |
|---|---|---|
| Who dials | Vobiz + Bioque virtual line | Sarvam's rented line |
| Prompt | the demo script, via the voice campaign | the demo script, as the agent's `call_objective` |
| Greeting | extracted from the script | same, as `initial_bot_message` |
| Number | exactly as typed | exactly as typed |

Everything the demo already protected stays on both paths: a real lead row, `is_demo_call` /
`skip_credit_deduction`, after-hours allowed, and zero credits billed.

**"Call any number" is deliberate, and scoped.** `triggerSarvamOutboundCall` gained
`allowAnyRecipient`, which dials the number as given instead of swapping in `OUTBOUND_TEST_NUMBER`.
Only the demo route passes it — `npm run verify:sarvam` asserts it appears in no other caller, so the
queue, campaigns and the agent's calling tools still obey the test-mode guard.

The demo also passes `force: true`, so a prospect demo works without flipping the account's engine
switch — the switch stays per-tenant config, the demo stays a demo.

## 9. What the agent actually costs per turn

Measured from the engine, not from the legacy catalogue — the two are very different, and confusing
them leads to the wrong optimisation:

| | Tools offered | Fixed cost per turn |
|---|---|---|
| **The model (v3 engine)** — chat route, worker, WhatsApp bot | **8 verbs**: read, search, write, edit, run, see, ask, todo | **~4,117 tokens** (≈2,704 prompt + ≈1,413 JSON Schema) |
| Legacy catalogue — scripts and `/api/mcp` | 138–142 tools | ~41,000 schema tokens, **never sent to the model** |

`npm run verify:scenarios` now guards that number: it measures the verb surface and fails if the
per-turn fixed cost passes **6,000 tokens**, and it asserts no dangerous capability
(`generate_grok_video`, `meta_graph_set_status`, domain writers) is reachable from the model at all.
Suite: **36/36**.

## 10. Known limits

- **Tenants never touch Sarvam.** Everything a customer does — switching the engine, allotting a
  number, placing calls, reading transcripts and recordings, being billed in credits — happens in
  our panel. Sarvam is the engine underneath, the same way Meta is underneath the ad tools. The
  Sarvam console is touched **once, by the platform owner, at setup**, never per tenant.
- **Three things can only be captured once, from the console**, because Sarvam's public API does not
  expose them:
  1. **KYC** — legally must be a real Individual/Corporate identity.
  2. **The agent** — there is no agent-authoring endpoint (it lives in their console and their
     OAuth-only MCP server). Created once; we store its id + committed version.
  3. **The telephony `connection_id`** — required by both `/outbounds` and `/deployments`
     (`connection_id: Field required`), and it cannot be discovered: `/connections` answers
     `{"detail":"Not authenticated"}` for the workspace key on both GET and POST — it is a
     dashboard-session route, not part of the public API. Renting a number does not expose its
     connection through any list we can read either (deployments/campaigns/attempts all stay empty
     until something is routed).

     The cheapest source is **Deploy → Deploy with code** in the Sarvam console, whose API recipe
     shows the real `connection_id`, agent id and version together. Store it once in the panel; it is
     platform config, not per-tenant config.
- **One agent serves all tenants**, personalised by variables. That is a deliberate design choice:
  the API cannot create agents, and one prompt is easier to improve than N.
- **Number renting needs KYC** in Sarvam's console. Allotment (binding a number to an account's
  agent) is automated; renting is not, and cannot be.
- **The number inventory comes from deployments.** A number that is rented but not routed to any
  agent does not appear in any list the API exposes, so the panel says
  `inventorySource: 'deployments'` rather than implying the number was deleted.
- **Recordings arrive late, and are now collected.** Sarvam stitches the two sides of a call into one
  stereo WAV *after* it ends, so the webhook is always early: measured `404 No audio` at webhook time
  on both real calls, the same files served fine minutes later (1.5 MB and 3.7 MB). Rather than block
  the webhook, the handler stamps `sarvam_recording_sweeps: 0` and the existing **10-minute**
  `/api/cron/recording-sweep` — which already existed for the Vobiz carrier — now has a Sarvam pass.
  It is idempotent (only leads with no recording are candidates), gives up after 7 attempts, and
  attaches the WAV to the **existing** `call_logs` row rather than adding a second one. Proven on the
  83-second Punjabi call: `voice_recording_url` went from `null` to an R2 key, the call log was
  updated in place, and the presigned link returned HTTP 200 with a 3.68 MB RIFF WAV.
- **Sarvam answers 401 for an unknown org/workspace id**, not 404 — identical to a bad API key. The
  status route carries that hint because it cost time to discover.
- **`leads.custom_fields` is a TEXT column holding JSON.** PostgREST hands it back as a *string*, so
  reading `lead.custom_fields.x` yields `undefined` and writing a fresh object silently drops every
  key already there. Two bugs were found this way: the webhook's duplicate-delivery guard never
  matched (so a redelivered call inserted a second `call_logs` row), and every dial would have wiped
  the lead's bookkeeping. Both now go through `readCustomFields()`.
- **`leads.last_called_by` and `leads.voice_call_id` are uuid columns.** Writing the label
  "AI Caller" to `last_called_by` fails with `22P02` and **rolls back the entire update** — status,
  summary and transcript all silently lost. Sarvam outbound `attempt_id`s are uuids and fit
  `voice_call_id`; inbound `interaction_id`s are not, so they live in
  `custom_fields.sarvam_attempt_id` instead. (The same `last_called_by: 'AI Caller'` write exists on
  the Gemini path in `app/api/voice/status-callback/route.ts` — worth checking there too.)
- **The DND list has no public API.** Sarvam documents it as cursor-managed (manually, in bulk, or
  "through the DND API") but ships no endpoint for it — there is no DND path in
  `openapi/voice-agents.json`. Nothing was invented here: honouring our own DNP list therefore stays
  in our dialer, and Sarvam's org-wide DND list is managed in their console.
- **Bulk campaigns still run through our own queue**, one instant call per lead, so the CRM keeps
  one place where a campaign's state lives. Sarvam's own campaign API is wrapped in the client
  (`createCampaign`, `updateCampaignStatus`) for a future path that hands a whole cohort over.
