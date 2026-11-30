# Capability parity: what the sandboxed agent can and cannot reach

The v3 agent has eight verbs and no domain tools. Everything it can *do* to this app it must
reach through one of three doors:

1. **HTTP from inside the E2B sandbox**, holding only `Authorization: Bearer $SUPABASE_USER_JWT`.
2. **A script in `scratch/` that imports the app's own modules** and runs under `npx tsx`.
3. **PostgREST against Supabase** with the tenant's JWT, where RLS is the boundary.

This document inventories every `app/api/**/route.ts` handler (**298**) and every
`lib/agent/tools/*.ts` module (**51**) — **349 items** — and says which door each one is behind.

Paths are written relative to `app/api/` (`agent/v2/runs` is `app/api/agent/v2/runs/route.ts`);
module paths are relative to the repo root. Every table row is **one item**, so each section's row
count equals the number in its heading.

---

## 1. Summary

| Classification | Routes | Tool modules | Total | Share |
|---|---|---|---|---|
| **SANDBOX-REST** — plain HTTP from the sandbox works | 129 | 0 | **129** | 37% |
| **IMPORT-MODULE** — reachable by importing the app's own code | 64 | 45 | **109** | 31% |
| **SQL-ONLY** — reachable only as direct PostgREST/SQL | 23 | 0 | **23** | 7% |
| **NO** — genuinely unreachable | 82 | 6 | **88** | 25% |
| | **298** | **51** | **349** | |

The 129 SANDBOX-REST items split three ways: **52** accept the tenant's Bearer token and work in
one call, **12** accept the Bearer token but refuse without a real approval row, and **65** have no
caller authentication at all. The 88 unreachable items are dominated by **38** cron/worker routes
fenced by `CRON_SECRET` and **32** routes that need a browser session cookie and keep their logic
inline.

### The headline finding

**The fence is not where the documented design says it is.** `lib/agent/engine/prompt.ts:146` tells
the agent *"For anything that writes, import the app's own module so its rules and gates apply"*,
and `lib/agent/engine/session.ts:168` states that *"the sandbox deliberately holds NO vendor keys"*.
Both are true, but the consequence has not been followed through: **an imported module runs outside
the request pipeline, so every gate implemented inside a route handler — `CRON_SECRET`, the
approval check, cookie auth — evaporates on the import path.**

`lib/agent/engine/approval-guard.ts` was written precisely because v3 has no tool to intercept, and
its own header says so: *"v3 has no tools to wrap — it acts by calling the app's own HTTP
endpoints — so that gate covered nothing."* The fix it implements is real, but it only applies to
the 12 routes that call `requireApprovalFor`. The write *modules* never consult it. So
`lib/agent/tools/routine.ts:216` (`createRoutineTools`) and `lib/agent/tools/data-write.ts:185`
(`createDataWriteTools`) write without an approval, and the `create_routine` / `delete_data` gates
are a speed bump on the HTTP path and no obstacle at all on the import path.

The four capabilities a real customer would most notice the agent **cannot** reach:

1. **Connect an account.** Every OAuth entry point (`auth/google/*`, `auth/linkedin`,
   `facebook/connect`, `facebook/callback`, `auth/linkedin/callback`) needs a human in a browser
   completing provider consent. Six routes, all NO.
2. **Take money.** `payment/initiate`, `payment/verify`, `payment/razorpay/create-order` and
   `payment/custom-lead` are cookie-only, and two of them additionally need
   `RAZORPAY_KEY_SECRET` / PhonePe credentials that never leave the deployment.
3. **Change the voice engine.** `voice/sarvam/*` accepts the Bearer token via `requireUser` and then
   returns 403 from `requirePlatformAdmin` unless the caller is `super_admin` or one hardcoded
   email. `voice/kyc` needs an external provider's approval, not a database row.
4. **Create a teammate.** `team/create` and `team/update` are cookie-only *and* need the
   service-role key to mint auth users, which the sandbox does not have.

The most surprising *reachable* capability is the mirror image of a gap: **65 endpoints have no
caller authentication at all** — including `agent/strategy` (invokes Gemini), `flows/generate` and
`flows/mcp` (invoke DeepSeek), `demo/generate-creatives` (a full creative + video pipeline),
`crm/recalculate-score`, `voice/bill-call`, `voice/post-call-notify`,
`meta-ads/process-campaign-job` and `final-repair`. The agent can drive all of them with a bare
`curl` and no credential whatsoever.

---

## 2. SANDBOX-REST — plain HTTP works (129)

### 2a. Bearer token accepted, no approval needed (52)

These call `requireUser` (`utils/route-auth.ts:48–59`, which reads
`req.headers.get('Authorization')` and verifies it with `serviceAdmin().auth.getUser(token)`),
`resolveActingUser` (`utils/route-auth.ts:117`), `resolveRequestUser` (`utils/api-auth.ts:31–46`,
Bearer checked **first**), `resolveActionCaller` (`lib/agent/engine/approval-guard.ts:64–93`), or
carry an explicit bearer branch.

| Route | What it does | How the agent reaches it | Evidence |
|---|---|---|---|
| `background-worker` | Resumes a generation job in the background | `fetch` + `Authorization: Bearer $SUPABASE_USER_JWT` | `requireUser(req)` :32 |
| `automation/settings` | Read/patch per-account automation settings | Bearer via helper | `resolveActingUser(request, …impersonate)` :58 |
| `audiences` | CRUD saved audiences | Bearer, or service-role passthrough | :22 `authHeader?.startsWith('Bearer ')` |
| `audiences/count` | Count an audience before a broadcast | Bearer | :21 same pattern |
| `crm/leads` | List/read CRM leads | Bearer | :34 `if (authHeader && authHeader.startsWith('Bearer '))` |
| `crm/lead-action` | One lead action (call, stage, note) | Bearer | :24–28 Bearer → `supabaseAdmin.auth.getUser(token)` |
| `crm/followup` | Read/set follow-up state | Bearer is the documented fast path | :20 "Fast-path: Check Bearer token in Authorization header" |
| `crm/call-logs` | Call log list/insert | Bearer | :23 "Try Bearer token in header (for native Android HTTP calls)" |
| `crm/call-recordings` | Upload/attach a call recording | Bearer | :19 same pattern |
| `crm/bulk-transfer` | Move leads between accounts | Bearer | `const user = await requireUser(req)` :33 |
| `crm/bulk-transfer/reverse` | Undo a bulk transfer | Bearer | `requireUser(req)` :61 and :155 |
| `crm/audiences/metadata` | Audience metadata for the CRM | Bearer | :20–26 Bearer branch |
| `domains` | Custom-domain setup | Bearer checked before the cookie | :89 "Bearer token first (server-to-server / mobile)" |
| `force-sync` | Force a CRM resync | Bearer | `requireUser(request)` :7 |
| `migrate-db` | Run pending migrations | Bearer | `requireUser(request)` :8 |
| `notifications` | In-app notification list | Bearer | :21–25 Bearer → `supabaseAdmin.auth.getUser(token)` |
| `notifications/preferences` | Notification preferences | Bearer | :27–31 same shape |
| `onboarding/complete` | Finish onboarding, provision the workspace | Bearer | `resolveRequestUser(request)` :56 |
| `payment/razorpay/verify` | Verify a Razorpay payment and activate | Bearer | `resolveRequestUser(req)` :43; the comment at :32 says cookie-only funding "cannot be reached" |
| `profile/creation-automation` | Creative-automation settings | Bearer | :51 Bearer branch |
| `questions/enrich` | Enrich agent questions for a lead | Bearer | `requireUser(req)` :14 |
| `questions/resolve` | Resolve/answer an open question | Bearer | `requireUser(req)` :17 |
| `subscription/usage` | Plan and usage counters | Bearer | `resolveActingUser` :20 |
| `team` | List/manage the team | Bearer on the mutating branch | `requireUser(req)` :456 |
| `team/credits/allocate` | Allocate credits to a sub-account | Bearer | `requireUser(req)` :19 |
| `team/features` | Feature flags for the workspace | Bearer | `requireUser(req)` :20 |
| `upload` | Server-side file upload to R2 | Bearer via the approval guard, no approval required | `resolveActionCaller(req, admin)` :106 |
| `upload/sign` | Signed direct-upload URL | Bearer, carrying the caller's own token | :17 `if (!user && authHeader?.startsWith('Bearer '))` |
| `mcp` | JSON-RPC MCP server over the app's own tools | Bearer by design | :16 "Auth: `Authorization: Bearer <supabase access token>`" |
| `meta-ads/search-locations` | Meta geo search | Bearer | `requireUser(request)` :21 |
| `meta-ads/campaign-job-status` | Poll a campaign job | Bearer | `requireUser(request)` :17 |
| `whatsapp/chat` | WhatsApp conversation read/send | Bearer, app-wide | :227–241 builds a token-scoped client |
| `whatsapp/templates` | List/create message templates | `resolveActionCaller` (no approval gate) | :36 `resolveActionCaller(req, admin)` |
| `whatsapp/broadcasts/preview` | Preview broadcast audience + copy | `resolveActionCaller` | :45 |
| `voice/audience-group` | Build a calling audience group | Bearer | :21–22 Bearer branch |
| `voice/sample` | Trigger a sample voice call | Bearer | :87–91 `cookieUser?.user ?? bearerUser` |
| `voice/test-call` | Place a test call | Bearer | :34–38 same shape |
| `voice/vobiz/agent-call` | Place an agent call via Vobiz | Bearer | :21–35 Bearer branch |
| `video/script` | Generate a video script | Bearer | :17–19 Bearer branch |
| `video/grok/tts` | Grok TTS generation | Bearer | :40–42 Bearer branch |
| `video/concepts` | Generate video concepts | Bearer | :17–19 Bearer branch |
| `agent/capability-gaps` | Self-report of agent capability gaps | Bearer | `requireUser(req)` :23 |
| `agent/ceo/findings` | CEO digest findings | Bearer **or** `CRON_SECRET` | :55 secret branch, :117 `resolveActingUser` |
| `agent/ceo/fix` | Apply a CEO-suggested fix | Bearer | `resolveActingUser(req, …)` :61 |
| `agent/ceo/today` | "Today" dashboard | Bearer | `resolveRequestUser(request)` :20 |
| `agent/skills` | List/enable agent skills | Bearer | :69, :126, :189, :218 `resolveActingUser` |
| `agent/v2/runs` | Queue/read v2 harness runs | Bearer | `resolveActingUser(req, requested)` :26 |
| `agent/v2/runs/[id]` | Read/patch one run | Bearer | `resolveActingUser(req, …impersonate)` :22 |
| `agent/v2/sessions` | List/create v2 sessions | Bearer | `resolveActingUser(req, requested)` :30 |
| `agent/v2/sessions/[id]` | Read/patch one session | Bearer | `resolveActingUser(req, requested)` :23 |
| `agent/v2/sessions/[id]/events` | Append/read session events | Bearer | `resolveActingUser(req, …impersonate)` :30 and :77 |
| `flows/deliveries` | Flow delivery queue | Bearer | `resolveActingUser(request, …impersonate)` :63, :101 |

### 2b. Bearer **plus** an unconsumed approval row (12)

All call `resolveActionCaller` then `requireApprovalFor(...)`. A cookie caller passes
(`if (caller.via === 'cookie') return { ok: true }`, approval-guard :156); a Bearer caller needs an
`agent_events` row with `event_type='PENDING_ACTION_APPROVAL'`, `status='approved'`, the matching
`payload->>actionType`, created within `APPROVAL_MAX_AGE_MINUTES = 120` (:56, :109–142). The agent
must therefore use `ask` with `kind: "approval"` and wait a turn before acting.

| Route | What it does | actionType needed | Evidence |
|---|---|---|---|
| `meta-ads/launch-campaign` | Launch a full Meta campaign (spends money) | `ad_spend` | :35 caller, :42 `requireApprovalFor(…, 'ad_spend')` |
| `meta-ads/update-status` | Pause/activate a campaign or ad set | `ad_spend` | :20, :26 |
| `meta-ads/optimize-campaign` | Apply optimisation actions | `ad_spend` | :20, :24 |
| `meta-ads/push-optimized-ads` | Push optimised ads to Meta | `ad_spend` | :31, :37 |
| `meta-ads/create-pixel` | Create a Meta pixel | `ad_spend` | :22, :26 |
| `meta-ads/delete-campaign` | Delete a campaign | `delete_data` | :17, :23 |
| `whatsapp/broadcasts/actions` | Start/pause/resume/cancel a broadcast | `whatsapp_broadcast` | :54, :60 |
| `whatsapp/test-send` | Send one template to one number | `whatsapp_broadcast` | :27, :32 |
| `agent/v3/media/image` | Generate one real image | `create_asset` | :51, :54 |
| `video/generate` | Generate a video | approval via `requireApprovalFor` | :356–359; bearer detected :326–333 |
| `agent/routines` | Create/start a recurring routine (standing spend) | `create_routine` | :37, :70, then `consumeApproval` :162 |
| `landing-page/generate` | Generate and publish a landing page | none — `resolveActionCaller` only | :29 |

### 2c. No caller authentication at all (65)

Anyone who knows the URL can call these. The sandbox needs no credential beyond
`NEXT_PUBLIC_APP_URL`, which makes this the richest part of the agent's HTTP surface and the weakest
part of the app's.

| Route | What it does | How the agent reaches it | Evidence |
|---|---|---|---|
| `agent/strategy` | Generate campaign angles with Gemini | bare `POST`, JSON body | no caller check in `POST` :27; body read from `req.json()` :38 |
| `flows/generate` | Turn English into an automation-flow JSON via DeepSeek | bare `POST` | `createClient` imported :3 but `auth` never called; handler :418 |
| `flows/mcp` | Same capability, exposed as MCP tools | bare `POST` | :3 vs :68, no auth call |
| `demo/generate-creatives` | Full demo creative + video pipeline | bare `POST` | body straight into `generateDualDemoCreatives(body)` :17 |
| `demo/send-whatsapp` | Demo WhatsApp send | bare `POST` | service-role client :6, no caller check |
| `demo/trigger-call` | Demo outbound call | bare `POST` | service-role client :7, no caller check |
| `demo/website` | Demo website build | bare `POST` | no caller check |
| `demo/audio-status` | Demo audio poll | bare `GET` | no caller check |
| `demo/creative-status` | Demo creative poll | bare `GET` | no caller check |
| `demo/lead-status` | Demo lead poll | bare `GET` | service-role client :6 |
| `demo/video-status` | Demo video poll | bare `GET` | no caller check |
| `check-status` | Proxy a KIE job query using the server's key | bare `POST {taskId}` | :36–37 forwards `Bearer ${process.env.KIE_API_KEY}` for whoever asks |
| `final-repair` | One-off data repair with the service-role client | bare `GET` | :4 `GET()` with no argument and no check |
| `crm/recalculate-score` | Recompute a lead's score | bare `POST {leadId}` | :10–16 into `updateLeadScoreInDB` |
| `feed/notify` | Notify a post owner | bare `POST {postId, ownerId}` | :5–8 |
| `meta-ads/process-campaign-job` | Execute a queued campaign job | bare `POST {jobId, payload}` | :7–16 `runCampaignJob(jobId, payload)` |
| `voice/bill-call` | Charge a completed call | bare `POST {leadId, userId, callSid}` | :15–22; `userId` taken from the body |
| `voice/post-call-notify` | Post-call summary + WhatsApp + booking | bare `POST` | :12–20 destructures body, no guard |
| `public/website-data` | Public website data | bare `GET` | service-role client at module scope :8, no caller check |
| `public/booking-profile` | Public booking profile | bare `GET` | service-role client :8 |
| `public/booking/[lead_id]` | Public booking by magic link | bare `GET` | capability token in the path (:15 comment), no session |
| `shared/catalog` | Public catalogue by identifier | bare `GET ?identifier=` | :9 reads `identifier` from the query string |
| `shared/inquiry` | Public inquiry form | bare `POST` | service-role client :25 |
| `shared/capi-event` | Public Meta CAPI relay | bare `POST` | :18 service role, uses the owner's pixel token |
| `shared/landing-page/lead` | Embedded landing-page lead capture | bare `POST` with CORS open | :46 `Access-Control-Allow-Headers: Content-Type, Authorization` |
| `shared/booking/create` | Public booking creation | bare `POST` | :17 service role |
| `shared/booking/profile` | Public booking profile | bare `GET` | :8 service role |
| `shared/booking/public-create` | Public booking creation (v2) | bare `POST` | :7 service role |
| `shared/booking/slots` | Public slot availability | bare `GET` | :17 service role + Google refresh token |
| `forms/public/[slug]` | Public form definition + submit | bare `GET`/`POST` | :25 no auth |
| `booking/[lead_id]` | Public booking flow | bare `GET`/`POST` | service-role client :8 |
| `booking/[lead_id]/slots` | Public slot lookup | bare `GET` | :6 service role |
| `booking/preview/profile` | Booking preview | bare `GET` | :8 service role |
| `creatives/picker-session` | Creative picker for a WhatsApp session | in-band `?token=` | :15 `searchParams.get('token')` → `verifyCreativeSessionToken` |
| `creatives/picker-session/locations` | Picker location list | in-band `?token=` | :16 same |
| `creatives/upload-direct` | Picker upload | in-band `formData token` | :17 `formData.get('token')` |
| `contact` | Public contact form → admin notification | bare `POST` | :66–72 |
| `fetch-image` | Server-side image proxy, host allowlist | bare `GET ?url=` | :55–64, `isAllowedMediaUrl` only |
| `video/thumbnail` | Generate/cache a video thumbnail | bare `GET ?url=&assetId=` | :19–28 |
| `video/callback` | Vendor video callback writer | bare `POST` | service-role writer :21, no signature |
| `video/render/callback` | Renderer callback writer | bare `POST` | service role :13, no signature |
| `upload-scene` | Upload a raw video scene | bare `POST` (arrayBuffer) | :6–13 |
| `payment/callback` | PhonePe webhook | public; Basic auth only if the env vars are set | :16–26 `if (authHeader && authHeader.startsWith('Basic ') && expectedUser)` |
| `payment/redirect` | PhonePe return handler | bare `GET`/`POST` | :11–12 `handleReturn(req)` for both verbs |
| `profile/calendars` | List a user's Google calendar events | bare `GET ?userId=`; the app holds the refresh token | :16–21 service role + `google_refresh_token` |
| `cron/agent-events` | Disabled stub | bare `GET` returns static JSON | :18–26 returns a constant, no guard |
| `cron/optimize-ads` | Disabled stub | bare `GET` returns static JSON | :3–8 |
| `webhooks/facebook` | Meta webhook receiver | bare `POST`; only the GET handshake checks `hub.verify_token` | :50 token check on the GET path only |
| `webhooks/housing/[token]` | Housing.com lead ingest | token in the path — readable from the tenant's rows | :50–52 `const { token } = await params` |
| `webhooks/99acres/[token]` | 99acres lead ingest | token in the path | :48–50 same |
| `webhooks/magicbricks/[token]` | MagicBricks lead ingest | token in the path | :5–8 `handleMagicbricksGet(request, token)` |
| `webhooks/magicbricks` | MagicBricks ingest (pathless) | bare `POST` | no caller check |
| `gbp/places/search` | GBP place/keyword discovery | bare `GET` | :3 handler, no guard |
| `gbp/keywords/suggest` | GBP keyword suggestions | bare `GET` | :4 handler, no guard |
| `gbp/audit/generate` | Generate a GBP audit | bare `POST` | :6–18 body destructured, no guard |
| `gbp/audit/[id]` | Fetch any audit report by id or share token | bare `GET` | `getAuditReport(id)` :11 with no ownership check |
| `health/vision` | Vision-model health probe | bare `GET` | :20 `GET()` with no argument |
| `manifest` | PWA manifest | bare `GET` | :7 reads only `uid` from the query |
| `org-icon` | PWA icon | bare `GET` | :45 reads only `type`/`uid` |
| `voice/twiml` | TwiML for a live call | public by design; callable with the same params | service role :12, no caller check |
| `voice/status-callback` | Telephony status callback | public | service role :11, no caller check |
| `voice/vobiz/xml` | Vobiz call XML | public | :8 service role; `authToken` from query or env :367 |
| `voice/vobiz/tts-flash-xml` | Vobiz TTS XML | public | :23 service role, `vobizAuthToken` from query :77 |
| `voice/vobiz/status-callback` | Vobiz status callback | public | :13 service role, `vobizAuthToken` from query :65 |
| `auth/forgot-password` | Send a password-reset mail | bare `POST {email}` | :14 only builds an admin client |

---

## 3. IMPORT-MODULE — the agent writes a script (109)

The mechanism, in the app's own words (`lib/agent/engine/prompt.ts:146`): *"For anything that
writes, import the app's own module so its rules and gates apply."* Every module below is a plain
ESM export that takes an injected `SupabaseClient`, so a `scratch/x.ts` script builds its own client
from `SUPABASE_URL` + `SUPABASE_ANON_KEY` + `SUPABASE_USER_JWT` and calls it directly. **No vendor
key is needed for any row in this section** — that is exactly why they are here and not in NO.

### 3a. `lib/agent/tools/*.ts` factories (45)

One shape throughout: `export function createXxxTools(supabase: SupabaseClient, userId: string)`
returning `{ tool_name: tool({ inputSchema, execute }) }`. The agent reads the file, reads the
`inputSchema`, and calls `execute({...})` — the `ai`/`zod` wrapper is inert outside the loop.
Example: `lib/agent/tools/ads.ts:49` `createComposedAdTools(supabase, userId)`.

| Module | Exported factory | What it gives the agent |
|---|---|---|
| `lib/agent/tools/accounts.ts` | `createAccountTools`, `accountLeadCount` | Account list and scoping helpers |
| `lib/agent/tools/ad_creative.ts` | `createAdCreativeTools` | Ad copy, angle and prompt composition |
| `lib/agent/tools/ad-launchpad.ts` | `createAdLaunchpadTools` | End-to-end launch pad |
| `lib/agent/tools/ad_video.ts` | `createAdVideoTool` | Ad video; posts to the app's own API via `NEXT_PUBLIC_APP_URL` :25 |
| `lib/agent/tools/ads.ts` | `createComposedAdTools` | `get_ads_readiness`, `launch_meta_campaign`, `launch_meta_retargeting`, `optimize_meta_campaign` via `lib/ads/launch-service.launchCampaignAsAgent` |
| `lib/agent/tools/audiences.ts` | `createAudienceTools` | Audience build/save |
| `lib/agent/tools/automation.ts` | `createAutomationTools` | Automation toggles |
| `lib/agent/tools/business_plan.ts` | `createBusinessPlanTools` | Business-plan authoring |
| `lib/agent/tools/calling.ts` | `createCallingCampaignTools` | Outbound calling campaigns |
| `lib/agent/tools/catalogue.ts` | `createCatalogueTools`, `buildCatalogueRow` | Catalogue/product rows |
| `lib/agent/tools/code_runner.ts` | `createCodeRunnerTool` | `execute_data_code` in a `vm` sandbox — no env needed, redundant with `run` |
| `lib/agent/tools/crm.ts` | `createCrmTools` | CRM reads |
| `lib/agent/tools/crm-writes.ts` | `createCrmWriteTools` | CRM writes |
| `lib/agent/tools/data-query.ts` | `createDataQueryTools` | `query_account_data`; `adminClient()` returns `null` without a service key and falls back to the injected client (:302–312) |
| `lib/agent/tools/data-write.ts` | `createDataWriteTools` | `update_account_data`; same graceful fallback (`adminClient() \|\| supabase`, :186) |
| `lib/agent/tools/file_manager.ts` | `createFileManagerTools` | Workspace file operations |
| `lib/agent/tools/flows.ts` | `createFlowAuthoringTools`, `buildFlow` | Flow authoring with validation |
| `lib/agent/tools/http.ts` | `createHttpTools`, `checkUrl`, `isPublicAddress` | SSRF-guarded `http_request` |
| `lib/agent/tools/human_approval.ts` | `createHumanApprovalTool` | Writes `PENDING_ACTION_APPROVAL` rows |
| `lib/agent/tools/hyperframes-render.ts` | `buildHyperFramesRenderScript`, `planRenderSpans`, `decideRenderSlice` | Render planning and script generation (pure) |
| `lib/agent/tools/inventory.ts` | `createInventoryTools` | Inventory rows |
| `lib/agent/tools/leads-import.ts` | `createLeadImportTools` | CSV / lead import |
| `lib/agent/tools/media_studio.ts` | `createMediaStudioTools` | Media creation orchestration |
| `lib/agent/tools/messaging.ts` | `createMessagingTools` | Message composition |
| `lib/agent/tools/notifications.ts` | `createNotificationTools` | Notification creation |
| `lib/agent/tools/outbound.ts` | `sendWhatsAppTemplate`, `sendWhatsAppText`, `dispatchVoiceCall` | Senders that take credentials **as parameters**; the tenant's `profiles.whatsapp_access_token` is readable over PostgREST |
| `lib/agent/tools/page-edit.ts` | `createPageEditTools` | Section-level page edits |
| `lib/agent/tools/pages.ts` | `createPageAuthoringTools`, `buildLandingPage`, `slugify` | Landing-page authoring |
| `lib/agent/tools/pipeline.ts` | `createPipelineTools` | `start_pipeline` |
| `lib/agent/tools/playbook.ts` | `createPlaybookTools` | Playbook read/patch |
| `lib/agent/tools/product-media.ts` | `createProductMediaTools` | Product imagery |
| `lib/agent/tools/publishing.ts` | `createPublishingTools` | Publish to channels |
| `lib/agent/tools/recipes.ts` | `createRecipeTools` | Recipes (pure) |
| `lib/agent/tools/reference_bank.ts` | `createReferenceBankTools` | Reference bank |
| `lib/agent/tools/reference_creatives.ts` | `createReferenceCreativeTools` | Reference creatives |
| `lib/agent/tools/registration-forms.ts` | `createRegistrationFormTools` | Form authoring |
| `lib/agent/tools/reporting.ts` | `createReportingTools` | Report generation |
| `lib/agent/tools/reverse-skill.ts` | `createReverseSkillTools`, `measureReference`, `planReverse` | Reverse-engineer a reference video (ffmpeg comes from `run`) |
| `lib/agent/tools/routine.ts` | `createRoutineTools`, `validateRoutinePatch`, `creditsRefusal` | Routine CRUD — **unguarded on the import path**; the `create_routine` approval lives only in `app/api/agent/routines` |
| `lib/agent/tools/scheduler.ts` | `createSchedulerTools` | Scheduling |
| `lib/agent/tools/sites.ts` | `createSiteTools` | Site publishing via `NEXT_PUBLIC_APP_URL` :22 |
| `lib/agent/tools/skills.ts` | `createSkillTools`, `formatSkillCatalogue` | Skill registry |
| `lib/agent/tools/video-skill.ts` | `createVideoSkillTools`, `planVideo`, `planImage` | Video/image planning (pure) |
| `lib/agent/tools/voice.ts` | `createVoiceTools`, `createRegisteredVoiceTools`, `normaliseVoice` | Voice config and registered voices |
| `lib/agent/tools/whatsapp.ts` | `createWhatsAppTools` | WhatsApp operations |

The other six `lib/agent/tools/*.ts` modules are in §5d: `composition`, `deepseek_search`,
`video_vision`, `mcp_24fps`, `reference_search`, `sandbox_tools`.

### 3b. Routes whose work is a single exported lib function (64)

Each route is cookie-only, so HTTP answers 401 — but the handler delegates to an exported function
that takes an injected client. Import *that*, not the route.

| Route | Delegates to | What it does |
|---|---|---|
| `admin/ledger` | `lib/automation/credit-reconcile.readLedger` | Credit ledger + reconciliation |
| `agent/live/session` | `lib/agent/live/protocol` | Ephemeral live-voice tokens |
| `agent/live/settle` | `lib/agent/pricing` | Settle a live conversation's charges |
| `agent/live/tool` | `lib/agent/orchestrator.createAgentContext` | In-call tool execution |
| `agent/reference-templates` | `utils/reference-templates-data` | Reference template catalogue |
| `agent/transcribe` | `lib/agent/stt.transcribeAudio` | Speech-to-text |
| `assets/compress` | `utils/r2.getR2Client` | Compress and re-upload an asset |
| `crm/capi-event` | `utils/meta-capi.sendMetaCapiEvent` | Server-side Meta CAPI event |
| `crm/notify-assignment` | `utils/notification-helper.sendPushNotification` | Push a lead-assignment notice |
| `crm/sync` | `utils/external-apis.fetchFacebookLeads` + `utils/campaign-matcher` | Sync Meta leads into the CRM |
| `facebook/forms` | `utils/external-apis.fetchLeadForms` | Read the tenant's Meta lead forms |
| `facebook/pages` | `createMetaGraphTools` → `meta_graph_list` | Read the tenant's Meta pages |
| `facebook/pixels` | `utils/external-apis.fetchFacebookPixels` | Read the tenant's pixels |
| `facebook/subscribe` | `utils/meta-subscription.ensureWabaSubscribed` | Subscribe the page/WABA to webhooks |
| `gbp/campaigns` | `utils/gbp-audit-storage.getCampaignBySlug` / `saveCampaign` | GBP audit campaigns |
| `gbp/geotag` | `utils/gbp-suite-storage.getGBPOptimizationData` | GBP geotagging |
| `gbp/optimize-ai` | `utils/external-apis.callGeminiWithUsage` | AI GBP optimisation |
| `gbp/posts` | `utils/gbp-suite-storage.saveGBPPost` / `getGBPPosts` | GBP posts |
| `gbp/suite` | `utils/gbp-suite-storage.*` | GBP suite reads/writes |
| `gbp/website-audit` | `utils/gbp-suite-storage.*` | GBP website audit |
| `inbound/line` | `lib/inbound/receptionist.loadReceptionist` / `saveReceptionist` / `checkReadiness` | Inbound receptionist config |
| `landing-page/edit` | `lib/site/page-sections.editSection` / `verifyEdit` | Edit one section of a live page |
| `meta-ads` | `createMetaGraphTools` → `meta_graph_query` | Arbitrary Graph endpoint |
| `meta-ads/analyze-campaign` | `utils/campaign-analyzer` | Campaign analysis |
| `meta-ads/campaign-details` | `createMetaGraphTools` → `meta_graph_get` | One campaign's detail |
| `meta-ads/campaign-insights` | `createMetaGraphTools` → `meta_graph_insights` | Insights breakdowns |
| `meta-ads/campaigns` | `createMetaGraphTools` → `meta_graph_list` | Campaign list |
| `meta-ads/check-account` | `createMetaGraphTools` → `meta_graph_account` | Ad-account check |
| `meta-ads/confirm-leadgen-tos` | `createMetaGraphTools` → `meta_graph_create` | Accept lead-gen ToS |
| `meta-ads/custom-audiences` | `createMetaGraphTools` → `meta_graph_create` / `_query` | Custom audiences |
| `meta-ads/generate-variations` | `utils/external-apis.callDeepSeekWithUsage` | AI ad variations |
| `meta-ads/launch-remarketing` | `lib/ads/launch-service.launchRetargetingAsAgent` | Retargeting campaign |
| `meta-ads/learning-status` | `lib/ads/learning-phase` | Learning-phase verdict |
| `meta-ads/page-lead-forms` | `createMetaGraphTools` → `meta_graph_leads` | Page lead forms |
| `meta-ads/remarketing-strategy` | `utils/external-apis.callDeepSeekWithUsage` | AI remarketing strategy |
| `meta-ads/search-interests` | `createMetaGraphTools` → `meta_graph_search_targeting` | Interest targeting search |
| `meta-ads/update-campaign-node` | `createMetaGraphTools` → `meta_graph_update` | Update a campaign node |
| `meta-ads/video-source` | `createMetaGraphTools` → `meta_graph_upload_image` | Video source resolution |
| `onboarding/extract-website` | `lib/agent/scraping.extract` | Scrape a business site |
| `onboarding/status` | `lib/automation/onboarding-spine.evaluateSpine` / `nextQuestion` | Onboarding state |
| `ops/ask` | `lib/ops/repo.searchRepo` (+ `lib/agent/deepseek`) | Ask about the repo |
| `ops/incidents` | `lib/ops/incidents.listIncidents` / `observe` | Incident list |
| `post/linkedin` | `utils/external-apis.postToLinkedin` | Publish to LinkedIn |
| `post-instagram` | `utils/external-apis.postToInstagram` | Publish to Instagram |
| `post-social` | `utils/external-apis.postToFacebook` / `postToInstagram` | Publish to social |
| `post-universal` | `utils/external-apis.postToFacebook` / `postToInstagram` | Publish to any channel |
| `profile/brand-kit` | `lib/automation/ceo.getActivePlaybook` | Brand kit / playbook |
| `review/feedback` | `utils/gbp-suite-storage.saveReviewFeedback` | Review feedback |
| `test-notification` | `utils/notification-helper.sendPushNotification` | Send a test push |
| `upload/video` | `utils/r2.getR2Client` | Upload a video to R2 |
| `video/captions/generate` | `utils/gemini-video.transcribeVideoWithGemini` + `utils/caption-optimizer.optimizeCaptionsForRetention` | Captions |
| `video/sync` | `utils/video-sync-helper.syncVideoTasksForUser` | Reconcile video tasks |
| `voice/call` | `utils/voice-helper.triggerOutboundCall` | Place a call |
| `voice/campaign/start` | `utils/voice-helper.dispatchNextCall` | Advance a calling campaign |
| `voice/demo-call` | `lib/voice/sarvam/dial` | Demo call |
| `voice/numbers` | `utils/vobiz-helper.getAvailableVobizNumbers` | Available numbers |
| `voice/provision` | `utils/vobiz-helper.createVobizSubAccount` | Provision a sub-account |
| `voice/recording/stream` | `lib/automation/recording-store.playableRecordingUrl` | Playable recording URL |
| `voice/tts-flash/call` | `utils/vobiz-helper.triggerVobizOutboundCall` | TTS-flash outbound call |
| `voice/vobiz/call` | `utils/vobiz-helper.triggerVobizOutboundCall` | Vobiz outbound call |
| `voice/vobiz/numbers` | `utils/vobiz-helper.getOwnedVobizDids` | Owned DIDs |
| `whatsapp/audiences` | `lib/whatsapp/audience.readAudience` | Audience preview |
| `whatsapp/broadcast-audiences` | `lib/whatsapp/audience.resolveBroadcastAudience` + `lib/audiences/filters.leadMatchesFilters` | Broadcast audience resolution |
| `whatsapp/health` | `lib/whatsapp/health.whatsAppHealth` | Messaging health and limits |

---

## 4. SQL-ONLY — direct PostgREST is the only way (23)

Cookie-only handlers that are thin CRUD wrappers: importing them buys nothing over a `fetch` to
`${SUPABASE_URL}/rest/v1/<table>` with `apikey: SUPABASE_ANON_KEY`,
`Authorization: Bearer $SUPABASE_USER_JWT` and `Prefer: count=exact` — the recipe recorded in
`lib/agent/engine/prompt.ts:146` and built in `lib/agent/engine/session.ts:153–164`.

| Route | Tables it touches | How the agent reaches it |
|---|---|---|
| `agent/v3/approvals` | `agent_events` | `GET /rest/v1/agent_events?event_type=eq.PENDING_ACTION_APPROVAL&status=eq.pending` |
| `analytics` | `profiles`, `leads`, `assets`, `campaigns` | PostgREST aggregate/filter |
| `assets` | `assets` | PostgREST select/delete (R2 bytes need `utils/r2`, §3b) |
| `crm/backfill-whatsapp` | `leads`, `whatsapp_chats` | PostgREST update/insert |
| `crm/update-stage` | `leads` (`stage`, `updated_at`) | `PATCH /rest/v1/leads?id=eq.…` |
| `debug-session` | `profiles` | PostgREST select |
| `flows` | `flows` | PostgREST CRUD (validate with `lib/flows/schema.validateFlow`) |
| `forms` | `lead_forms` | PostgREST CRUD |
| `forms/[id]` | `lead_forms` | PostgREST CRUD |
| `forms/[id]/registrations` | lead registrations, `leads` | PostgREST select |
| `inventory` | `inventory` | PostgREST CRUD |
| `plugins/generate-webhook` | webhook / API-key table | PostgREST insert of a generated token |
| `profile/history` | `profiles` (history JSON) | PostgREST select |
| `profile/pipeline-stages` | `pipeline_stages` | PostgREST CRUD |
| `profile/update` | `profiles` | PostgREST `PATCH` (logo bytes via `utils/r2`) |
| `projects/allocate-delivery` | `projects`, `inventory`, `leads` | PostgREST update |
| `questions/list` | `questions` | PostgREST select |
| `voice/campaign` | voice campaign + `leads` tables | PostgREST CRUD |
| `voice/campaign/progress` | voice campaign progress rows | PostgREST select |
| `voice/settings` | `profiles` (`voice_*` columns) | PostgREST `PATCH` |
| `web-push/subscribe` | push-subscription table | PostgREST insert |
| `whatsapp/flows` | WhatsApp flow tables | PostgREST CRUD |
| `whatsapp/question-flows` | WhatsApp question-flow tables | PostgREST CRUD |

---

## 5. NO — genuinely unreachable (88)

### 5a. Cron and worker routes fenced by `CRON_SECRET` (38)

The guard is `cronAuthGuard(req)` from `lib/agent/harness/cron-auth.ts:73`, which answers 503 when
`CRON_SECRET` is unconfigured and 401 when `safeEqual` fails (:52–67). `session.ts:141–179` injects
only `SUPABASE_*` and `NEXT_PUBLIC_APP_URL` into the sandbox — no `CRON_SECRET`, no
`CRON_SECRET_NEXT`. Importing the route handler does not help: the guard would run inside the
sandbox process and answer 503.

Where the delegated work is a **tenant-scoped** lib function, the equivalent capability is named in
the last column and is often already reachable through §3b.

| Route | Deciding line | Tenant-scoped alternative |
|---|---|---|
| `cron/agent-evals` | `cronAuthGuard(req)` :70 | `lib/evals/runner.runSuite` — platform-wide, needs service role |
| `cron/analyze-campaigns` | `cronAuthGuard(request)` :51 | `utils/campaign-analyzer` (already §3b) |
| `cron/auto-blog` | `if (!process.env.CRON_SECRET \|\| cronSecret !== …)` :28 | none |
| `cron/auto-generate` | secret compared :31 | `lib/agent/routines.materialiseDueRoutines` — platform-wide |
| `cron/auto-generate/festival` | secret at :37 | none (vendor keys) |
| `cron/auto-generate/worker` | secret at :38 | none (vendor keys) |
| `cron/auto-generate-video` | secret at :50 | `lib/agent/routines` — platform-wide |
| `cron/booking-reminders` | `cronAuthGuard(request)` :31 | none |
| `cron/booking-reminders/worker` | `cronAuthGuard(request)` :86 | none |
| `cron/ceo-digest` | `cronAuthGuard(req)` :44 | partly — `agent/ceo/findings` is Bearer-accessible (§2a) |
| `cron/ceo-rollups` | `if (auth !== \`Bearer ${secret}\`)` :28 | `lib/automation/ceo-rollup` — platform-wide |
| `cron/eod-report` | `cronAuthGuard(request)` :46 | none |
| `cron/eod-report/worker` | triple secret check :172–173 | none |
| `cron/flows` | `auth === \`Bearer ${secret}\`` :35 | `lib/flows/delivery.dispatchApprovedDeliveries` — tenant-scoped, safe to import |
| `cron/harness-runner` | `cronAuthGuard(req)` :82 | `lib/agent/engine/worker.executeEngineSlice` — needs `mintScopedToken` |
| `cron/meta-ad-issues` | `cronAuthGuard(request)` :155 | none |
| `cron/meta-warmup` | `cronAuthGuard(request)` :33 | none |
| `cron/ops-watchdog` | `cronAuthGuard(request)` :51 | `lib/ops/incidents` is readable via `ops/incidents` (§3b) |
| `cron/pending-leads` | `cronAuthGuard(request)` :47 | none |
| `cron/recording-sweep` | secret compared :50 | `lib/automation/recording-store` — tenant-scoped |
| `cron/recurring-debit` | `if (authHeader !== \`Bearer ${process.env.CRON_SECRET}\`)` :17 | none — takes money |
| `cron/remind-post` | `cronAuthGuard(request)` :49 | none |
| `cron/reminders` | `cronAuthGuard(request)` :39 | none |
| `cron/reminders/worker` | `cronAuthGuard(request)` :34 | none |
| `cron/routine-runner` | `secret` compared :21 | `lib/agent/routines` — platform-wide |
| `cron/subscription-reminders` | `cronAuthGuard(request)` :205 | none |
| `cron/sync-meta-leads` | `cronAuthGuard(request)` :92 | `crm/sync` equivalent is §3b |
| `cron/video-watchdog` | secret at :51 | `utils/video-sync-helper.syncVideoTasksForUser` (already §3b as `video/sync`) |
| `cron/voice-caller` | secret at :72 | `lib/automation/calling-cadence.evaluateCadence` — tenant-scoped |
| `cron/voice-caller/worker` | `cronAuthGuard(request)` :34 | `utils/voice-helper.dispatchNextCall` (already §3b) |
| `cron/website-builder` | secret at :50 | `lib/automation/site-builder.ensureTenantSite` — tenant-scoped |
| `cron/whatsapp-broadcasts` | `cronAuthGuard(req)` :48 | `lib/whatsapp/broadcast-progress` — tenant-scoped |
| `cron/whatsapp-followup` | `cronAuthGuard(request)` :123 | `lib/automation/journey.processDueSteps` — tenant-scoped |
| `cron/whatsapp-templates` | secret at :47–51 | `utils/whatsapp/template-seeder.registerDefaultTemplates` |
| `agent/v2/runs/health` | `cronAuthGuard(req)` :18 | none |
| `assets/cleanup` | `const isCron = process.env.CRON_SECRET && authHeader === \`Bearer ${process.env.CRON_SECRET}\`` :13, otherwise cookie | `assets` deletion via SQL (§4) |
| `flows/start` | `internal = !!secret && (auth === \`Bearer ${secret}\` …)` :22, otherwise cookie | `lib/flows/*` |
| `whatsapp/broadcasts/worker` | cron secret **or** cookie (:41–52) | `lib/whatsapp/broadcast-progress` — tenant-scoped |

### 5b. Needs a browser session cookie, with no importable seam (32)

These call `createClient()` from `utils/supabase/server.ts:4–6`, which reads `next/headers`
`cookies()`, and keep their logic inline — so neither `fetch` nor a route import can satisfy them
(`cookies()` throws outside a request scope).

| Route | Why NO |
|---|---|
| `chat` | Cookie-only AI chat; the v2 tool payloads are assembled inline |
| `agent` | Cookie-only v1 chat endpoint |
| `agent/v2/action` | Cookie-only harness action endpoint |
| `agent/v3/chat` | Cookie-only — **this is the endpoint that hosts the sandbox**, so a sandbox cannot call it to spawn another turn |
| `agent/v3/runs/stream` | Same: `auth.getUser()` :72, :216 and `getSession()` :113 |
| `admin/costing` | Cookie-only **and** admin-role gated |
| `analytics/ai` | Cookie-only; Gemini call inline |
| `assets/analyze-upload` | Cookie-only; inline Gemini vision |
| `assets/direct-post` | Cookie-only; Meta publishing inline (no direct-post helper exists) |
| `assets/generate-caption` | Cookie-only; inline AI caption |
| `auth/linkedin/callback` | OAuth code exchange — needs the browser redirect that produced the code |
| `facebook/callback` | OAuth consent must be completed by a human at Meta |
| `facebook/connect` | Same |
| `linkedin/pages` | Cookie-only; no importable LinkedIn page helper |
| `payment/custom-lead` | Cookie-only (creates a lead + payment intent) |
| `payment/initiate` | Cookie-only **and** needs a PhonePe merchant credential |
| `payment/razorpay/create-order` | Cookie-only **and** needs `RAZORPAY_KEY_SECRET` (`utils/razorpay.ts`) |
| `payment/verify` | Cookie-only **and** needs the PhonePe secret |
| `team/create` | Cookie-only **and** minting an auth user needs the service-role key |
| `team/update` | Same |
| `video/render` | Cookie-only **and** needs `WORKER_SECRET` to reach the renderer (`lib/worker-auth.ts:15`) |
| `voice/kyc` | Needs an external KYC/compliance approval, not a database row |
| `voice/tts-flash/preview` | Cookie-only; every call needs the TTS vendor key |
| `voice/tts-flash/status` | Cookie-only; vendor key |
| `voice/tts-flash/voice` | Cookie-only; vendor key |
| `whatsapp/media-proxy` | Cookie-only; proxies Meta media with the tenant's token at request time |
| `whatsapp/onboard` | Needs a Meta embedded-signup `code` from a browser redirect plus the app secret |
| `whatsapp/profile` | Cookie-only; all Meta calls inline |
| `whatsapp/send-products` | Cookie-only; Meta commerce calls inline |
| `whatsapp/status` | Cookie-only; Meta status calls inline |
| `whatsapp/templates/auto-seed` | Cookie-only; seeds templates against Meta |
| `whatsapp/broadcasts` | Cookie-only; its `CRON_SECRET` at :702 is *outbound* to its own worker |

### 5c. Needs `super_admin`, an HMAC secret, or a provider handshake (12)

| Route | Why NO | Deciding line |
|---|---|---|
| `voice/sarvam/config` | `requirePlatformAdmin` → 403 for a tenant JWT | `admin.ts:58` `role === 'super_admin' \|\| email === PLATFORM_OWNER_EMAIL` |
| `voice/sarvam/numbers` | same | `requirePlatformAdmin(req)` :50 |
| `voice/sarvam/status` | same | :15 |
| `voice/sarvam/test-call` | same | :25 |
| `voice/sarvam/webhook-config` | same | :33 |
| `voice/sarvam/webhook` | HMAC with the stored Sarvam signing secret | `verifySarvamSignature` :47 |
| `payment/razorpay/webhook` | `x-razorpay-signature` vs `RAZORPAY_WEBHOOK_SECRET` | :18 + `verifyRazorpayWebhookSignature` |
| `webhooks/elevenlabs` | `ElevenLabs-Signature` HMAC | :18 |
| `auth/google/callback` | A human must complete Google consent in a browser | `grant_type: 'authorization_code'` :37 |
| `auth/google/signin` | Same | OAuth consent |
| `auth/google/gbp` | Same | OAuth consent |
| `auth/linkedin` | Same, at LinkedIn | OAuth consent |

### 5d. Tool modules that need a key or a second sandbox (6)

| Module | Why NO |
|---|---|
| `lib/agent/tools/composition.ts` | Calls `utils/external-apis.createKieTask` directly; needs `KIE_API_KEY`, which the sandbox does not hold (`session.ts:168`) |
| `lib/agent/tools/deepseek_search.ts` | `(process.env.DEEPSEEK_API_KEY \|\| '')` :6 — not injected into the sandbox |
| `lib/agent/tools/video_vision.ts` | Needs a Gemini key for the vision model |
| `lib/agent/tools/mcp_24fps.ts` | Needs an external 24fps MCP server and its credential |
| `lib/agent/tools/reference_search.ts` | `process.env.GOOGLE_CSE_KEY \|\| GOOGLE_SEARCH_API_KEY` :167 — not injected |
| `lib/agent/tools/sandbox_tools.ts` | `executeInE2BSandbox` from `lib/agent/sandbox` needs `E2B_API_KEY` to create a *new* microVM; the agent is already inside one (`code_runner.ts` covers the same need with no key) |

---

## 6. The gap — ranked by how much a real customer would care

Only SQL-ONLY and NO items. The ranking is by customer consequence; every proposed fix prefers
importing the app's own module, because that keeps the app's rules, credit checks and review policy
in force.

| # | Item | Class | Why a customer cares | One-line fix |
|---|---|---|---|---|
| 1 | `agent/v3/chat` · `agent/v3/runs/stream` · `agent` · `agent/v2/action` | NO | The agent cannot hand a long job to another turn, resume a run, or trigger its own continuation — anything that finishes over hours needs the human to come back | Lift the turn body of `agent/v3/chat` into an exported `runEngineTurn()` and expose it under `resolveActionCaller`, exactly as the 12 approval routes already do |
| 2 | `payment/razorpay/create-order` · `payment/verify` · `payment/initiate` · `payment/custom-lead` | NO | "Buy credits / upgrade my plan" is the most common owner request, and the agent can only tell them to click | Move order creation into `lib/billing/razorpay-order.ts` and add `resolveActionCaller`; the secret stays server-side because the module runs server-side |
| 3 | `team/create` · `team/update` | NO | "Add Priya as a teammate" is everyday onboarding | Wrap the admin-auth user creation in one exported `lib/team/provision.ts` taking the service-role client, called from a `resolveActionCaller` route |
| 4 | `voice/sarvam/config` · `numbers` · `status` · `test-call` · `webhook-config` | NO | The agent can switch calling on but cannot change the *engine*; a stuck Sarvam config becomes a support ticket | `requirePlatformAdmin` already accepts `requireUser`; add a Bearer + approval path so the owner authorises it from the approval inbox |
| 5 | `video/render` | NO | Long-form render is the one media job with no agent path at all | Attach `workerSecretHeaders()` in a `lib/media/` module so `lib/agent/tools/composition.ts` can render server-side instead of calling KIE from the sandbox |
| 6 | `composition.ts` · `deepseek_search.ts` · `video_vision.ts` · `reference_search.ts` | NO | Four of the five media/research tools are dead in the sandbox, so the agent routes around them and re-implements worse | Point each at the app's own endpoint (`NEXT_PUBLIC_APP_URL` + Bearer) — the pattern `ad_video.ts:25` and `sites.ts:22` already use |
| 7 | `whatsapp/onboard` · `profile` · `status` · `send-products` · `media-proxy` · `templates/auto-seed` | NO | "Is my WhatsApp connected, and why did that send fail?" is the top support question; the agent can read `profiles` but cannot run the live Meta checks | Extract the per-tenant Meta calls into `lib/whatsapp/tenant-meta.ts` taking `(supabase, userId)`; the token comes from the row the agent can already read |
| 8 | `assets/analyze-upload` · `generate-caption` · `direct-post` · `analytics/ai` | NO | Every creative loop ends at "I cannot see what I uploaded" or "I cannot caption it" | `utils/image-analysis.analyzeImageWithGemini` and `callGeminiWithUsage` are importable but need a key — expose them behind one `resolveActionCaller` route gated on `create_asset` |
| 9 | `auth/google/callback` · `signin` · `gbp` · `auth/linkedin` · `facebook/connect` · `facebook/callback` · `auth/linkedin/callback` | NO | The agent cannot connect an account at all, so every "set up my Meta / my calendar" task ends in a hand-off | Have `agent/capability-gaps` return `needsHuman: true` plus a deep link, so the agent says this in one step instead of probing six routes |
| 10 | `cron/routine-runner` · `cron/auto-generate` · `cron/voice-caller` · `cron/whatsapp-followup` · `cron/flows` · `cron/website-builder` · `cron/recording-sweep` | NO | These are the product's own background loops; the agent can create a routine but cannot make it fire now, so "run it today, not at 9am" is impossible | Their delegated functions are tenant-scoped and take a client — add one `POST /api/agent/run-now` under `resolveActionCaller` + `create_routine` approval |
| 11 | `voice/kyc` | NO | Blocks provisioned numbers in some regions with no agent-visible reason | Surface KYC state read-only through `agent/capability-gaps` as an out-of-system blocker |
| 12 | `sandbox_tools.ts` | NO | Rendering and ffmpeg work in a *fresh* microVM is lost, though the agent's own sandbox has the tools | Delete it in favour of `code_runner.ts` plus the `run` verb, which need no `E2B_API_KEY` |
| 13 | `whatsapp/broadcasts/worker` · `assets/cleanup` · `flows/start` · `agent/v2/runs/health` · `cron/reminders` · `cron/reminders/worker` · `cron/booking-reminders` · `cron/booking-reminders/worker` · `cron/sync-meta-leads` · `cron/pending-leads` · `cron/remind-post` · `cron/subscription-reminders` · `cron/eod-report` · `cron/eod-report/worker` · `cron/ceo-digest` · `cron/ceo-rollups` · `cron/analyze-campaigns` · `cron/meta-ad-issues` · `cron/meta-warmup` · `cron/auto-blog` · `cron/auto-generate/festival` · `cron/auto-generate/worker` · `cron/auto-generate-video` · `cron/whatsapp-broadcasts` · `cron/whatsapp-templates` · `cron/video-watchdog` · `cron/voice-caller/worker` | NO | Reminders, drips and digests that the owner expects to fire; the agent cannot trigger any of them | Add the `run-now` route from #10 and have it dispatch to the tenant-scoped ones; leave the platform-wide sweeps documented as operator-only |
| 14 | `cron/ops-watchdog` · `cron/harness-runner` · `cron/agent-evals` · `cron/recurring-debit` | NO | Platform health, eval and billing sweeps — a damage-causing agent here is worse than a missing capability | Keep them NO, and list them in the prompt's "do not attempt" set so the model stops spending steps probing them |
| 15 | the 23 SQL-ONLY routes (§4) | SQL-ONLY | Not a gap — `query_account_data` and PostgREST cover these — but the agent must know the table names or it guesses | Generate the table list from `docs/agent-v3/schema.md` into the `map/` the sandbox already mounts |

**The one structural fix that closes the most rows.** Make
`lib/agent/engine/approval-guard.ts` importable *and mandatory at the module layer*, not just at the
route layer. `createRoutineTools` (`lib/agent/tools/routine.ts:216`) and `createDataWriteTools`
(`lib/agent/tools/data-write.ts:185`) write without consulting `requireApprovalFor`, so the
`ask`-then-wait design in `verbs.ts:70–80` is enforceable over HTTP and bypassable on import. Moving
the check into the write functions costs nothing and makes the approval inbox the real gate rather
than a checkpoint on one of two roads.

---

## 7. How this was determined

Read-only. No source file was modified other than creating this one; nothing was installed,
deployed, or run against a database or network.

1. **Enumerated the surface.** `Get-ChildItem -Recurse -Filter route.ts` under `app/api` → **298**
   handlers (two more than the "296 route handlers" in `docs/agent-v3/routes.md`);
   `lib/agent/tools/*.ts` → **51** modules.
2. **Read the auth primitives in full rather than inferring them:** `utils/route-auth.ts`
   (`requireUser` — cookie **then** Bearer verified with the service-role admin client, :36–62;
   `resolveActingUser` :117–146), `utils/api-auth.ts` (`resolveRequestUser` — Bearer **first**,
   :31–59), `utils/supabase/server.ts` (`createClient()` → `next/headers` `cookies()`),
   `lib/agent/harness/cron-auth.ts` (`cronAuthGuard` / `safeEqual` :52–83),
   `lib/agent/engine/approval-guard.ts` (all 182 lines), `lib/voice/sarvam/admin.ts`
   (`requirePlatformAdmin` → `super_admin` only :37–70), `lib/worker-auth.ts` (`WORKER_SECRET`),
   and `lib/agent/engine/verbs.ts` (the eight verbs).
3. **Scanned all 298 handlers for the deciding marker** and cross-tabulated: an inbound
   `headers.get('authorization')`, an auth helper, `cronAuthGuard`/`CRON_SECRET`, a
   `createClient()` + `auth.getUser()`, and `SUPABASE_SERVICE_ROLE_KEY`. First pass:
   59 inbound-bearer, 27 helper, 42 cron-flagged, 120 cookie-only, 87 no-marker. Each bucket was
   then narrowed **by reading the file** — which is how the 14 `resolveActionCaller` routes were
   separated from the 87, and `whatsapp/templates` + `landing-page/generate` from the 120. Three
   dual-path routes (`assets/cleanup`, `flows/start`, `whatsapp/broadcasts/worker`) and
   `payment/callback` were only found by the final set-difference check.
4. **Cross-checked the sandbox's actual environment** instead of assuming it: `session.ts:141–179`
   (`scopedEnv`) builds exactly `NOBOGENT_SCOPE`, `NOBOGENT_USER_ID`, `SUPABASE_URL`,
   `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_ANON_KEY`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`,
   `SUPABASE_USER_JWT`, `NOBOGENT_APP_URL`, `NEXT_PUBLIC_APP_URL` — and its comment at :168 states
   no vendor keys are present. This is what puts every vendor-key-dependent item in NO rather than
   IMPORT-MODULE.
5. **Tested the documented intent against the code.** `prompt.ts:146` documents the PostgREST
   recipe (`apikey` = anon key, `Authorization` = user JWT) and the "import the app's own module"
   rule; `verbs.ts:70–80` documents out-of-band approval. Both were then checked against the 51
   tool factories, which take an injected `(supabase: SupabaseClient, userId: string)` — the reason
   IMPORT-MODULE works at all — and against `data-query.ts:302` / `data-write.ts:131`, whose
   `adminClient()` returns `null` without a service key and falls back to the injected client.
6. **For every IMPORT-MODULE row, extracted the real export** from the named file
   (`export (async) function|const|class`), so the module and function names in the tables are not
   guesses. Spot-verified by reading: `lib/ads/launch-service.ts`,
   `lib/agent/mcp/meta-graph.ts:63` (`createMetaGraphTools(supabase, userId)`),
   `lib/agent/mcp/nobogent_app_mcp.ts:10`, `lib/ops/incidents.ts`, `lib/flows/delivery.ts`.
7. **Verified the inventory is complete and disjoint.** A final set-difference check asserted that
   the union of the four classification lists equals the 298 route files exactly, with no
   duplicates and nothing unassigned (the check is what surfaced `payment/callback`), and that the
   per-section row counts equal the numbers in this document's headings.
8. **Judgement calls, stated plainly.** (a) A route that accepts a Bearer token *and* requires an
   approval row is still SANDBOX-REST — reachable, just in two turns — and is isolated in §2b so the
   cost is visible. (b) A route guarded only by `if (env) { check }` (e.g. `payment/callback`,
   `webhooks/elevenlabs`) is treated as effectively closed, because the deployment sets the
   variable. (c) Cron routes are NO even where the delegated lib function is importable, because
   the *route's* capability is what was asked about; the importable alternative is named in the last
   column rather than silently reclassified. (d) The 65 unauthenticated routes are called what they
   are — reachable — rather than classified NO on the assumption someone will add auth later.
