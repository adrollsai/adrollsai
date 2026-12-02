# Parity ledger

Tracks the port of the web app (`nobogent-app/nobogent`) to this Flutter app.
Updated every round. A row is only `done` when the screen exists, compiles,
handles loading/empty/error, and its controls do what the web control does —
verified by `flutter analyze`, `flutter test`, and on the Redmi 9C.

Legend: **done** = native and verified · **part** = native but missing pieces ·
**web** = row/screen exists but opens the web page in a browser · **todo** = not started

---

## Bottom-bar tabs

| Web route | Screen | Status | Notes |
|---|---|---|---|
| `/dashboard/analytics` | Analytics | done | header, rep chip, ranges, custom date, metric tiles, drill-down lead lists, Action Manager / Action Report / Lead Manager tabs, stage distribution, inflow |
| `/dashboard/agent` | Nobo AI | done | welcome (real orb, Hello!, 6 cards), sidebar drawer, composer toolbar (attach / full file manager / catalogue / dictate / create / send), transcript with ThinkFeedRow + ToolFeedRow, ApprovalDock, ActionConfirmationCard, QuestionPanel, ProgressTrackerCard, harness details, attachment chips, HTML artifact preview |
| `/dashboard/ceo` | CEO | done | wallets, routines, needs-you, CeoFindingsCard wired |
| `/dashboard` | Catalog | part | list + create/edit ported; needs a final audit vs the 1,828-line page |
| `/dashboard/creation` | Creation | done | AI Creator: Image/Video, ratios/15s–2m, 17-locale language + accent, product + presenter, reference strips, design source, composer (16-image cap, badges, excluded chips), chat workspace (concepts, script review, Seedance prompt, voice/TTS, cost review, 4 launch actions), Batch Mode 5 steps, 4 modals. Full pipeline wired |
| `/dashboard/ads` | Ads | done | Account health + funds, summary ribbon, toolbar (9 presets, 6 sorts, table/cards), full 12-column Meta table + cards, 7 row actions, AI Launchpad (products, creatives, goals, audiences, locations, lead-form chips, blocker list, launch polling), CampaignLeadsModal, stats modal, AI diagnosis, AdRolls Strategist. Campaign Explorer not ported |
| `/dashboard/crm` | CRM | part | pipeline tabs, search, pagination, filter panel, lead cards wired to follow-up / call-feedback / history / ad-preview, CSV import + download + flow-approvals entry points. Missing: dialer tab, group distribution, campaign leads modal |
| `/dashboard/crm/[id]` | Lead detail | part | follow-up / call-feedback / history wired; needs audit vs 3,650-line page |
| `/dashboard/whatsapp` | WhatsApp | done | chat list (search, All/Unread), thread (lead panel, web bubble palette, media, template bodies, buttons, markdown, ticks, day separators, 24h service window), template + product senders, LivePreview, TemplateMediaPicker, GrowthTools |
| `/dashboard/distribute` | Distribute | done | web redirects to CRM; native opens the CRM branch |
| `/dashboard/assets` | Assets | done (audited) | ProductMediaPanel, filter card, exact sort + load-more, Campaign Ready batches, all tile states, per-asset actions, full share sheet, upload sheet with real R2, selection bar, render poll |
| `/dashboard/profile` | Profile hub | done | categorised index + credits/plan, your profile, business details form (currency/timezone pickers), workspace & presenter assets, notifications & email, integrations, legal footer. Web-only OAuth/upload domains hand off |

## Profile sub-pages

| Web route | Status |
|---|---|
| `/dashboard/profile` sections: forms, whatsapp, voice, calendar, flagged, legal | done (`profile_sections.dart`, 6 screens) |
| `/dashboard/profile/brand` | done (`BrandKitScreen`) |
| `/dashboard/profile/automation` | done (`ProfileAutomationScreen`) |
| `/dashboard/profile/creation-automation` | done (`CreationAutomationScreen`) |
| `/dashboard/profile/history` | done (`ActivityHistoryScreen`) |
| `/dashboard/profile/stages` | done (`PipelineStagesScreen`) |
| `/dashboard/profile/audiences` | done (`AudiencesScreen`) |

## Other dashboard routes

| Web route | Lines | Status |
|---|---|---|
| `/dashboard/accounts` | 841 | done (`AccountsScreen`; impersonation hands off) |
| `/dashboard/accounts/costing/[id]` | 299 | done (`AccountCostingScreen`) |
| `/dashboard/ai-call-demo` | 894 | done (`AiCallDemoScreen`) |
| `/dashboard/audiences` | 1,222 | done (`AudiencesScreen`) |
| `/dashboard/automations` | 69 (embeds `FlowsPage`) | done (`AutomationsScreen`) |
| `/dashboard/billing` | 765 | done (`BillingScreen`; checkout hands off — Razorpay is a browser SDK) |
| `/dashboard/delivery-plan` | 948 | done (`DeliveryPlanScreen`) |
| `/dashboard/feed` | 318 | done (`FeedScreen`) |
| `/dashboard/flows` | 6,705 | part | list native in `automations_screens.dart`; studio ported as an ordered step editor (`FlowStudioScreen`) and approvals queue (`FlowApprovalsScreen`). Canvas not reproduced (cannot fit a phone) |
| `/dashboard/flows/approvals` | 52 | done (`FlowApprovalsScreen`) |
| `/dashboard/flows/studio` | 428 | done as step editor (`FlowStudioScreen`) |
| `/dashboard/gbp` | 36 | done (native, un-advertised) |
| `/dashboard/gbp-audit` | 661 | part (native, un-advertised) |
| `/dashboard/gemini-tts-flash-demo` | 907 | done (`GeminiTtsDemoScreen`) |
| `/dashboard/inbound-demo` | 597 | done (`InboundDemoScreen`) |
| `/dashboard/notifications` | 887 | part |
| `/dashboard/onboarding` | 1,366 | done (`OnboardingScreen`, 4-step wizard) |
| `/dashboard/pages` | 2,720 | done (`PagesScreen`, 4 tabs; lander HTML editor hands off) |
| `/dashboard/plugins` | 651 | done (`PluginsScreen`; key minting hands off — cookie-only route) |
| `/dashboard/qualifying` | 1,252 | done (`QualifyingScreen`) |
| `/dashboard/reference-library` | 472 | done (`ReferenceLibraryScreen`) |
| `/dashboard/skills` | 230 | done (`SkillsScreen`) |
| `/dashboard/team` | 804 | done (`TeamScreen`; disable/offboard hands off — PATCH routes) |
| `/dashboard/usage` | 419 | done (`UsageScreen`) |
| `/dashboard/video-editor/[id]` | 824 | done (`VideoEditorScreen`) |
| `/dashboard/voice-agent` | 63 (embeds 186 KB component) | done (`VoiceAgentSettingsScreen`, 5 sections) |
| `/dashboard/whatsapp-automation` | 63 (embeds 137 KB component) | done (`WhatsAppAutomationScreen`, automation half) |

## Agent components (`components/agent`, 20 files)

| Component | Lines | Status |
|---|---|---|
| `AgentWelcome` | 229 | done |
| `NoboMascot` (orb) | 312 | done |
| `CataloguePicker` | 167 | done |
| `AgentChat` (composer toolbar) | 2,900 | done |
| `AssetPickerInline` | 111 | done |
| `FileManagerDrawer` | 632 | done |
| `SkillsDrawer` | 270 | done |
| `DictateButton` | 309 | done |
| `VoiceInputButton` | 81 | done |
| `CreatePanel` | 338 | done |
| `ProgressTrackerCard` | 71 | done |
| `HarnessDetails` | 195 | done |
| `HarnessTranscript` | 494 | done |
| `FeedRows` | 313 | done |
| `ApprovalDock` | 139 | done |
| `QuestionPanel` | 316 | done |
| `ActionConfirmationCard` | 392 | done |
| `AgentMarkdown` | 255 | done (`agentMarkdown` in `agent_widgets.dart`) |
| `HtmlArtifactPreview` | 112 | done (framed preview + open-in-browser; no HTML renderer) |
| `CeoFindingsCard` | 423 | done, wired into the CEO tab |

## Top-level components still to port (selected, by weight)

`GroupLeadDistributionModal` 92 KB · `VoiceAgentSettings` 187 KB ·
`WhatsAppSettings` 138 KB · `DownloadLeadsModal` 65 KB · `LeadHistoryModal` 58 KB ·
`UpdateFollowupModal` 55 KB · `VoipCallingModal` 45 KB · `CsvImportModal` 31 KB ·
`CampaignLeadsModal` 37 KB · `FileManagerDrawer` 30 KB ·
`CreateAudienceGroupModal` 21 KB · `SearchableSelect` 15 KB ·
`CallFeedbackModal` 15 KB · `PushManager` 23 KB · `QuotaManager` 14 KB

---

## Done outside the port, must keep working
- Call Recording Sync (native only): Kotlin bridge, matching engine, own settings
  page, auto-sync. Verified on device — found 293 real MIUI recordings.
- `NoboOrb`, `NoboMascot` — ported from the web SVG spec.
- Nav parity: Analytics · Nobo AI (Alpha) · CEO · Catalog · Creation · Ads · CRM ·
  WhatsApp · Distribute · Assets · Profile, with role gating.
- Debug `NOBO_INITIAL_ROUTE` for screenshot verification of deep screens.

---

## Sub-task breakdown for the big tabs

Each big web page is a container over these components. Port the components
first, then rebuild the page around them — that is what makes these tractable,
and it is why the same component can then be reused by Analytics and Assets.

### CRM (`/dashboard/crm`, 5,680 lines)
`UpdateFollowupModal` (55 KB) · `LeadHistoryModal` (58 KB) ·
`GroupLeadDistributionModal` (92 KB) · `DownloadLeadsModal` (65 KB) ·
`CsvImportModal` (31 KB) · `VoipCallingModal` (45 KB) · `CrmDialerTab` (21 KB) ·
`CallFeedbackModal` (15 KB) · `LeadAdPreviewModal` (16 KB) ·
`LeadScoreBadge` (5 KB) · `SearchableSelect` (15 KB) ·
`WhatsAppTemplateMediaPicker` (25 KB) · `CRMErrorBoundary`

### Ads (`/dashboard/ads`, 6,780 lines)
`CampaignLeadsModal` (37 KB) · `ads/MapLocationPicker` ·
`ProductSearchableSelect` (23 KB) · `ImagePreviewModal` · `LazyVideo`

### Creation (`/dashboard/creation`, 3,877 lines)
`ProductSearchableSelect` · `ImagePreviewModal`

### WhatsApp (`/dashboard/whatsapp`, 2,349 lines)
`WhatsAppTemplateMediaPicker` · `WhatsAppLivePreview` (10 KB) ·
`whatsapp/WhatsAppGrowthTools`

### Assets (`/dashboard/assets`, 2,027 lines)
`catalog/ProductMediaPanel` · `ProductSearchableSelect` ·
`ImagePreviewModal` · `LazyVideo`

### Analytics (`/dashboard/analytics`, 4,744 lines)
Reuses the CRM modals: `LeadHistoryModal` · `UpdateFollowupModal` ·
`LeadScoreBadge` · `SearchableSelect` · `CRMErrorBoundary`

### Catalog (`/dashboard`, 1,828 lines)
`ImagePreviewModal` · `LazyVideo`

Shared, port once and reuse everywhere: `ImagePreviewModal`, `LazyVideo`,
`SearchableSelect` / `ProductSearchableSelect`, `LeadScoreBadge`,
`CRMErrorBoundary`, `LatestVideo`.

---

## Shared components ported (reused by many screens)

`lib/features/shared/media_widgets.dart` — `showImagePreviewModal` (reuses the
existing `/media` viewer route), `LazyVideo` (dependency-free viewport gating).
`lib/features/shared/selects.dart` — `SearchableSelect<T>`, `SelectOption<T>`,
`ProductSearchableSelect`, `LeadScoreBadge` (web bands: ≥70 Hot rose, 40–69 Warm
amber, <40 Cold slate), `WebSectionError`.

`lib/features/crm/crm_modals.dart` — `showUpdateFollowupSheet` (→
`POST /api/crm/followup`), `showCallFeedbackSheet` (→ `POST /api/crm/lead-action`
with `outcome`), `showLeadHistorySheet` (`lead_history`), `showLeadAdPreviewSheet`.

## Known honest hand-offs (browser, not faked)

These need a capability the native client genuinely lacks; each screen says so in
the UI and opens the dashboard rather than pretending to succeed:

- Razorpay checkout (billing plan/trial/top-up) — browser SDK.
- Webhook key minting, team member disable/edit/offboard, broadcast pause/resume,
  flow canvas editing, broadcast composition — cookie-session-only API routes or
  `PATCH`/`DELETE` verbs `NoboHttp` does not send.
- Dictation uses the keyboard's own voice input; no speech-recognition dependency
  was added.
---

## Outstanding integration work (raised by porting passes, not yet wired)

These are real capability gaps the porters hit. Add them in one integration pass,
not per-screen, because `workspace_repository.dart` is shared.

### Requested repository methods
- `markWhatsAppChatRead(chatId)` — so the unread badge clears when a chat is
  opened. The WhatsApp thread currently leaves `unread_count` untouched.
- `sendWhatsAppTemplate({chatId, templateName, language, headerMediaUrl,
  variableValues})` and `sendWhatsAppProduct({chatId, propertyId})` — the
  WhatsApp port calls `noboHttp` directly on `/api/whatsapp/chat` and
  `/api/whatsapp/send-products` as a stopgap; move these behind the repository
  for consistency.
- `setWhatsAppChatAiPaused(chatId, paused)` + `flowAnswers` parsed onto
  `WhatsAppChat` — needed for the web's "AI Bot: ACTIVE/PAUSED" toggle.
- `updateWhatsAppLead(...)` / chat↔lead link — the thread's CRM lead panel is
  read-only until this exists ("Open lead in CRM" is the stand-in).
- `setAgentSkillEnabled` precedent: some screens write PostgREST directly with
  `.eq('user_id', _uid)` because `NoboHttp` has no PATCH/DELETE verb. If more
  screens need those verbs, add them to `NoboHttp` rather than spreading direct
  writes.

### Requested model fields (block richer parity)
- `LeadSeed` has no `custom_fields`, `assigned_to`, `budget`, `booked_time`,
  `campaign_id`, lead-form or audience fields. Consequences already visible:
  - CRM/Analytics lead **score** is omitted (web computes it from
    `custom_fields` + `booked_time`); the old invented "NN Warm" pill was deleted.
  - Analytics **next-action type** renders as Call for every action;
    `reopened_count` is derived from notes; the score breakdown popover is absent.
  - CRM filters for **assignee / campaign / lead form / CSV audience** cannot be
    offered.
- `WhatsAppChat` needs `flow_answers` and `meta_ad_origin` for the AI-bot toggle
  and the ad-creative lightbox.

Adding these fields to the seed projections is the single highest-leverage change
for closing the remaining behavioural gaps.

### Requested routes
- `Routes.analyticsLeads = '/analytics/leads'` + a `GoRoute` so Analytics
  drill-down lists are addressable. The drill-down currently works from every
  tile as an in-app push; only deep-linking is missing.

---

## Density calibration (round 12)

The user reported the app looked oversized and cluttered. Root cause found in the
web app's own CSS: `app/globals.css` sets `html { font-size: 14.5px }` below
640px, so every Tailwind `rem` is 9.4% smaller on a phone, and the same block
forces `p-6`/`p-8`/`px-6`/`px-8` down to `1rem`. The native ramp had been built at
desktop scale.

Retuned to the phone values:
`display 26/32 · title 22/28 · headline 17/23 · subtitle 14.5/20 · body 13.5/19 ·
label 12.5/17 · caption 11/15 · micro 10/13`, `gutter 14`, radii capped at 18
(`rounded-[2rem]` renders at 1.25rem on a phone), stat values 24 not 28.

**If the web app's root font-size changes, this ramp must move with it.**

## Test harness

`noboTestWidgets` now calls `SharedPreferences.setMockInitialValues({})`, because
every settings screen reads persisted state at build time and otherwise fails on
`!timersPending` instead of on anything it did. `screens_render_test.dart` covers
all eleven tabs plus the Profile hub at every phone size, both platforms, dark
mode and 1.3x Dynamic Type (117 tests total).
---

## Density, second pass

The owner asked for one more step down. Final ramp:
`display 24/30 · title 21/26 · headline 16/21 · subtitle 14/19 · body 13/18 ·
label 12/16 · caption 10.5/14 · micro 9.5/12.5`, `gutter 12`, `sectionGap 18`.
Title held at 21 deliberately — below that a screen stops having a legible title.

## Remaining

Only `/dashboard/flows` (studio canvas + approvals queue) is unported. The Flows
*list* is native inside `automations_screens.dart`; what is missing is the studio
editor (a canvas cannot fit a phone — it needs to become an ordered step editor)
and the approvals queue. One subagent attempt stalled mid-write and the partial
file was removed rather than shipped broken.
---

## Navigation architecture (deliberate divergence from the web app)

The web app runs eleven tabs in a horizontally-scrolling bottom bar. That was
reproduced faithfully at first and then replaced, because on a 360dp phone it is
the wrong shape: five items already fill the bar, so the section you are in is
usually scrolled off the edge, and two of the eleven (Accounts, Pages) are
administration.

The phone bar is now **five fixed destinations**:

| Slot | Label | Branch |
|---|---|---|
| 1 | Home (Analytics) | 0 |
| 2 | Catalogue | 3 |
| 3 | **NOBO AI** (raised gradient disc) | 1 |
| 4 | CRM | 6 |
| 5 | Account (opens the drawer) | — |

Everything else lives in the **right-hand Account drawer**
(`lib/core/ui/account_drawer.dart`): CEO, Creation, Ads, WhatsApp, Distribute
(conditional), Assets, Profile & settings, plus Notifications and App settings.
Each row carries a one-line description, and the row matching the current branch
is marked.

Design reasoning:

- **NOBO AI is the centre action, not a peer.** It is the product, the most-used
  surface, and the one still in alpha. It gets the agent's own violet→pink
  gradient so it is recognisable without reading the label.
- **The drawer is on the right** so it reads as "more, without losing where I am";
  a left drawer reads as the app's main navigation and competes with the bar.
- **The drawer carries the account identity** (name, email, workspace, credits),
  which the web app puts in a topbar a phone does not have.
- **When the current screen is a drawer destination, the Account item reads as
  active** rather than the bar showing nothing selected.
- All eleven branches are still allocated and reachable, and a test asserts that
  every branch is exposed exactly once across bar + drawer — so moving a
  destination between them cannot orphan a screen.