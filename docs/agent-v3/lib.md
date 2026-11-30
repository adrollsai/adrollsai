# `lib/` — the product

355 modules, one line each. **This is the section to grep.**
Each row is a file, its length, and what it is for. `lib/agent/` is the agent itself;
everything else is what the agent operates on.

## lib/ads/

- `lib/ads/account-performance.ts` (383L) — What this business's advertising actually did — read once, used everywhere.
- `lib/ads/ad-review-monitor.ts` (174L) — Watch what Meta thinks of our live ads.
- `lib/ads/advantage-plus.ts` (721L) — How a launched campaign is configured on Meta, in one place.
- `lib/ads/attribution.ts` (201L) — What a campaign actually earned.
- `lib/ads/campaign-plan.ts` (383L) — The one place that decides what a launched campaign actually IS.
- `lib/ads/creative-checks.ts` (302L) — Read an image's dimensions, and say whether it can actually be advertised.
- `lib/ads/creative-learning.ts` (501L) — Closing the loop: what ran, how it did, and what the next creative should argue instead.
- `lib/ads/creative-performance.ts` (318L) — What each creative actually did, and what to do about it.
- `lib/ads/creative-specs.ts` (609L) — Ad copy the platform will actually accept, and copy a human would not be embarrassed by.
- `lib/ads/graph-error.ts` (115L) — Turning Meta's Graph errors into something an agent — or a person — can act on.
- `lib/ads/graph-version.ts` (29L) — One Graph API version for the ads surface.
- `lib/ads/launch-idempotency.ts` (170L) — One click must not create two campaigns.
- `lib/ads/launch-service.ts` (784L)
- `lib/ads/launchpad.ts` (395L) — The ads launchpad, as a conversation.
- `lib/ads/lead-form.ts` (120L) — Building the `questions` array for a Meta instant form.
- `lib/ads/learning-phase.ts` (160L) — What stage of learning is this ad set actually in?
- `lib/ads/preflight.ts` (167L) — Ask Meta whether it would accept the object BEFORE we create it.
- `lib/ads/token-health.ts` (180L) — Is this tenant's Meta connection still usable?

## lib/agent/

- `lib/agent/animatic.ts` (183L) — The animatic: the storyboard as something you can actually watch, for zero media credits.
- `lib/agent/approval-notify.ts` (154L) — The session id is ours, but it lands in a URL: never interpolate it unescaped.
- `lib/agent/approval-outcome.ts` (95L) — What "approved" means, and what the API is allowed to say about it.
- `lib/agent/attachment-inventory.ts` (282L) — Ingesting what the owner attached, so their own footage can outrank generation.
- `lib/agent/attachment-probe.ts` (131L) — The real attachment probe: `ffprobe` inside the sandbox, and the vision pass injected.
- `lib/agent/baselines.ts` (157L) — This business's own normal — so an insight can say "compared to what?".
- `lib/agent/capability-gap.ts` (161L) — Scheduled now so an ops board can sort by recency without joining created_at.
- `lib/agent/ceo-findings.ts` (976L) — The CEO's daily findings: what the numbers say, what it means, and what we would do about it — reported, never done.
- `lib/agent/ceo-fix.ts` (696L) — THE CEO'S FIXES, DONE WITHOUT THE AGENT.
- `lib/agent/ceo-metrics.ts` (613L) — Yesterday's numbers, gathered from the tables that actually have them.
- `lib/agent/ceo-today.ts` (141L) — --- independent: four queries in one round trip ---
- `lib/agent/create-intent.ts` (77L) — The chat message a Create panel submission turns into.
- `lib/agent/creative/ad-prompt-compiler.ts` (659L) — The default ad-creative system: turn a brief into a prompt that makes a high-converting Meta ad.
- `lib/agent/creative/business-plan.ts` (318L) — Plan everything from the business's real state, then execute.
- `lib/agent/creative/design-page.ts` (156L) — Model-designed pages: the two design skills decide the composition, then QA decides whether it ships.
- `lib/agent/creative/media-strategy.ts` (142L)
- `lib/agent/creative/page-pipeline.ts` (436L) — The page pipeline: plan → author → render → critique → revise → publish.
- `lib/agent/creative/page-publish.ts` (175L) — The page path: plan → author → screenshot → critique → revise → publish.
- `lib/agent/creative/reference-bank.ts` (182L)
- `lib/agent/creative/skill-routing.ts` (131L) — Which skills a task REQUIRES, decided from the request rather than from the model's memory.
- `lib/agent/creative/video-pipelines.ts` (403L) — Video pipeline shapes: the beat structure of each kind of film a business actually asks for.
- `lib/agent/data/column-map.ts` (108L) — Which tables and columns the scoped data query may touch.
- `lib/agent/deepseek.ts` (414L) — DeepSeek requires every assistant message to have either non-empty content or non-empty tool_calls
- `lib/agent/digest-batch.ts` (120L) — Who gets a CEO email on this run, and which email.
- `lib/agent/digest-ledger.ts` (151L) — CAN THIS DAY'S EMAIL SAY ANYTHING YET?
- `lib/agent/digest.ts` (145L) — The two emails the CEO sends every day.
- `lib/agent/engine/approval-guard.ts` (183L) — The approval guard for the app's own action endpoints.
- `lib/agent/engine/attachment-kinds.ts` (84L) — How to open an attached file, decided by what it IS rather than by what it is called.
- `lib/agent/engine/attachments.ts` (103L) — Reading the attachment markers out of a user message.
- `lib/agent/engine/e2b-executor.ts` (891L) — The E2B adapter for the v3 verbs.
- `lib/agent/engine/loop.ts` (681L) — The v3 loop.
- `lib/agent/engine/prompt.ts` (201L)
- `lib/agent/engine/proof.ts` (140L) — The proof gate — the difference between an agent that is useful and one that lies.
- `lib/agent/engine/see.ts` (57L) — The `see` verb, actually wired.
- `lib/agent/engine/session.ts` (664L) — Composes the v3 engine into a turn the app can actually run.
- `lib/agent/engine/verbs.ts` (501L) — The eight verbs.
- `lib/agent/engine/whatsapp.ts` (143L) — The owner's WhatsApp bot, on the v3 engine.
- `lib/agent/engine/worker.ts` (237L) — The durable worker's view of the v3 engine.
- `lib/agent/engine/workspace.ts` (324L) — The fence around the v3 agent's workspace.
- `lib/agent/faq-cache.ts` (69L) — 1.
- `lib/agent/feedback-engine.ts` (120L) — 1.
- `lib/agent/harness/acting-db.ts` (75L) — The database client a harness request should actually read and write with.
- `lib/agent/harness/attachments.ts` (120L) — Turns attachments referenced in a user message into real model content.
- `lib/agent/harness/compaction.ts` (140L) — Model-context compaction for durable runs.
- `lib/agent/harness/cron-auth.ts` (84L) — Cron/operator authentication with support for a zero-downtime secret rotation.
- `lib/agent/harness/events.ts` (132L) — Harness event vocabulary.
- `lib/agent/harness/idempotency.ts` (251L) — Exactly-once side effects for durable runs.
- `lib/agent/harness/persist.ts` (212L) — Writes a streamed agent step into the harness event log.
- `lib/agent/harness/projection.ts` (471L) — Harness projections: pure, synchronous folds from the event log to UI state.
- `lib/agent/harness/runs.ts` (886L) — Durable run queue: enqueue, claim, heartbeat, checkpoint, finish, cancel.
- `lib/agent/harness/store.ts` (393L) — Harness session store — the only place that touches the event log tables.
- `lib/agent/harness/transcript-filter.ts` (67L) — What the transcript is allowed to hide.
- `lib/agent/harness/turn-guard.ts` (223L) — TURN GUARDS — the rules that stop a turn going rogue, enforced in code.
- `lib/agent/harness/useHarnessSession.ts` (583L) — ── durable background runs ────────────────────────────────────────────
- `lib/agent/harness/useRunStream.ts` (411L)
- `lib/agent/house-skills.ts` (442L) — The platform's own rules, as skills the agent loads.
- `lib/agent/house-skills/product-guide/index.ts` (7L) — GENERATED by scripts/ui-guide.mjs — do not edit by hand.
- `lib/agent/lead-orchestrator.ts` (282L) — Autonomous lead evaluation agent is strictly disabled to eliminate background AI token spend.
- `lib/agent/live/protocol.ts` (322L) — Live voice — shared constants and pure helpers.
- `lib/agent/mcp/client.ts` (194L) — Minimal Model Context Protocol client over HTTP.
- `lib/agent/mcp/meta-ads-mcp.ts` (667L)
- `lib/agent/mcp/meta-graph.ts` (1003L) — A leading zero is a national-format trunk prefix, never part of the E.164 number.
- `lib/agent/mcp/meta-official-mcp.ts` (137L)
- `lib/agent/mcp/nobogent_app_mcp.ts` (607L)
- `lib/agent/mcp/supabase-mcp.ts` (72L)
- `lib/agent/mcp/vercel-mcp.ts` (93L)
- `lib/agent/mcp/web-fetch-mcp.ts` (47L) — Strip HTML tags and script/style tags for clean readable content
- `lib/agent/media-models.ts` (374L) — Media model registry — the single source of truth for every generated artefact (image, video, voice, music).
- `lib/agent/media-ratios.ts` (181L) — The single owner of image aspect ratios, and of the one provider rule that goes with them.
- `lib/agent/media/brand-kit.ts` (97L) — Standing directives, if the account (or the CEO) has written any.
- `lib/agent/models.ts` (48L) — Single source of truth for DeepSeek model IDs.
- `lib/agent/orchestrator.ts` (441L)
- `lib/agent/owner-orchestrator.ts` (122L) — The owner's WhatsApp bot.
- `lib/agent/pipelines/registry.ts` (560L) — The registry: every repeatable workflow in the app, as a spec the agent can run.
- `lib/agent/pipelines/types.ts` (169L) — Pipelines: the app's own workflows, available to the agent as a headstart.
- `lib/agent/preflight.ts` (507L)
- `lib/agent/presentation.tsx` (276L) — ── E2B sandbox ──────────────────────────────────────────────────────
- `lib/agent/previous-plan.ts` (124L) — What the job said it would do yesterday, so today can be held to it.
- `lib/agent/pricing.ts` (161L) — What the agent actually costs us, in INR, in one auditable place.
- `lib/agent/recipes/index.ts` (391L) — Reference recipes — tested pipelines the agent can pull in instead of rediscovering from scratch.
- `lib/agent/resume-prompt.ts` (73L) — The sentence the chat sends back to the agent when a human approves a staged action.
- `lib/agent/review-gate.ts` (806L) — The review gate: a tool that spends money or reaches a customer cannot run unreviewed.
- `lib/agent/routine-executor.ts` (329L) — THE ROUTINE RUNS THE PIPELINE.
- `lib/agent/routine-schedule.ts` (148L) — WHEN a routine actually runs.
- `lib/agent/routines.ts` (816L) — ---------------------------------------------------------------- time helpers
- `lib/agent/sandbox.ts` (713L) — In-memory cache of active sandboxes by userId attached to globalThis
- `lib/agent/sandbox/artefact.ts` (144L) — `artefactExists` for the durable sandbox runner: does the artefact this step produces already live in R2?
- `lib/agent/sandbox/credits.ts` (380L)
- `lib/agent/sandbox/e2b.ts` (403L) — E2B adapter for the durable sandbox runner.
- `lib/agent/sandbox/log.ts` (36L) — The one logger shape the sandbox package shares.
- `lib/agent/sandbox/pipeline.ts` (407L)
- `lib/agent/sandbox/runner.ts` (247L) — Durable pipeline runner for E2B sandboxes.
- `lib/agent/sandbox/store.ts` (223L)
- `lib/agent/scraping/cache.ts` (256L) — The raw-response cache: R2, keyed by a hash of the URL **and the definition version**, with a TTL.
- `lib/agent/scraping/extract.ts` (1226L) — Stored extraction definitions, and the pure function that turns a document into rows.
- `lib/agent/scraping/fetch.ts` (923L) — The polite fetch: SSRF guard → robots → rate-limit wait → one honest request → classify → retry ONLY on 429/5xx.
- `lib/agent/scraping/index.ts` (507L) — The scraping capability, assembled: definitions → polite fetch → rows → an honest report.
- `lib/agent/scraping/rate-limit.ts` (287L) — Per-host politeness: a token bucket, a `Retry-After` memory, and a queue that guarantees ONE in-flight request per host.
- `lib/agent/scraping/robots.ts` (419L) — `robots.txt`: fetch it, parse it, cache the parse, and answer `isAllowed`.
- `lib/agent/skill-router.ts` (153L) — The skill ROUTER: pick the skill that applies, instead of loading all of them.
- `lib/agent/skills-vendor/ad-creative-ref-awareness-headlines.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-creative-review-page.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-creative-roadmap.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-generative-tools.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-hook-system.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-imessage-video-ads.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-meta-creative-formats.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-motion-video-ads.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-platform-specs.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-short-form-video-specs.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative-ref-static-ad-templates.ts` (31L) — VENDORED REFERENCE — do not hand-edit.
- `lib/agent/skills-vendor/ad-creative.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/banner-design.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/impeccable-craft-floor.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/impeccable-critique.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/impeccable.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/index.ts` (259L) — The vendored, third-party skills we ship.
- `lib/agent/skills-vendor/landing-art-direction.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/landing-copywriting.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/landing-structure.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/meta-ads-creative.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/scroll-craft.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/ui-ux-pro-max.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/ux-guardrails.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/skills-vendor/video-shotcraft.ts` (34L) — VENDORED SKILL — do not hand-edit.
- `lib/agent/spec/adapt.ts` (129L) — Adapt a compiled spec to the footage you actually have.
- `lib/agent/spec/compile.ts` (223L) — Compile any reference video into an executable spec.
- `lib/agent/spec/measure.ts` (241L) — Measure a reference instead of trusting a model's description of it.
- `lib/agent/spec/render-cloud.ts` (384L) — Render a spec inside an E2B sandbox instead of on the caller's machine.
- `lib/agent/spec/schema.ts` (240L) — The spec: what a compiled reference becomes.
- `lib/agent/spend.ts` (348L) — The one place vendor spend gets recorded.
- `lib/agent/storyboard-gate.ts` (192L) — Putting the storyboard in front of the owner, through the gate that already exists.
- `lib/agent/storyboard.ts` (242L) — The storyboard gate: the cheap artefact that decides whether the film is worth making.
- `lib/agent/stt.ts` (261L)
- `lib/agent/tool-groups.ts` (54L) — Tool groups — NAMES ONLY.
- `lib/agent/tool-output.ts` (155L) — Reading a tool result the way the UI needs to read it.
- `lib/agent/tools.ts` (562L) — ----------------------------------------------------
- `lib/agent/tools/accounts.ts` (237L) — "GNR Homes" must match "GNR HOMES" and "gnrhomes97@gmail.com" — normalise whitespace and case,
- `lib/agent/tools/ad_creative.ts` (275L) — The ad-creative compiler, as a tool.
- `lib/agent/tools/ad_video.ts` (136L)
- `lib/agent/tools/ad-launchpad.ts` (244L) — A profile read failure must not stop the conversation; the defaults are honest.
- `lib/agent/tools/ads.ts` (390L)
- `lib/agent/tools/audiences.ts` (256L)
- `lib/agent/tools/automation.ts` (237L) — NOTE: never fall back to the raw node type here.
- `lib/agent/tools/business_plan.ts` (91L) — The planner, as a tool the agent calls before it makes anything.
- `lib/agent/tools/calling.ts` (149L)
- `lib/agent/tools/catalogue.ts` (188L)
- `lib/agent/tools/code_runner.ts` (98L) — Create safe sandbox environment
- `lib/agent/tools/composition.ts` (577L) — The live `assets` table has no `title` column (the repo migration is
- `lib/agent/tools/crm-writes.ts` (228L) — Best effort by design: the lead change already happened, and a history insert failing must not
- `lib/agent/tools/crm.ts` (310L)
- `lib/agent/tools/data-query.ts` (633L)
- `lib/agent/tools/data-write.ts` (402L)
- `lib/agent/tools/deepseek_search.ts` (146L) — Query DeepSeek search endpoint or standard fallback search
- `lib/agent/tools/file_manager.ts` (127L)
- `lib/agent/tools/flows.ts` (806L) — Authoring an automation flow, which the agent could not do at all.
- `lib/agent/tools/http.ts` (186L)
- `lib/agent/tools/human_approval.ts` (253L) — Persist to agent_events table
- `lib/agent/tools/hyperframes-render.ts` (545L) — Builds the shell script that renders a HyperFrames composition inside E2B.
- `lib/agent/tools/inventory.ts` (113L)
- `lib/agent/tools/leads-import.ts` (199L)
- `lib/agent/tools/mcp_24fps.ts` (147L)
- `lib/agent/tools/media_studio.ts` (615L)
- `lib/agent/tools/messaging.ts` (153L)
- `lib/agent/tools/notifications.ts` (97L)
- `lib/agent/tools/outbound.ts` (517L) — Real outbound: a WhatsApp template message and an AI voice call.
- `lib/agent/tools/page-edit.ts` (250L)
- `lib/agent/tools/pages.ts` (671L) — Generating a landing page, which the agent could not do at all.
- `lib/agent/tools/pipeline.ts` (271L) — Defaults stay honest; a profile read failure must not stop the conversation.
- `lib/agent/tools/playbook.ts` (96L) — Always surface the button contract so the agent never proposes
- `lib/agent/tools/product-media.ts` (149L) — Product media, as the agent uses it.
- `lib/agent/tools/publishing.ts` (176L)
- `lib/agent/tools/recipes.ts` (65L)
- `lib/agent/tools/reference_bank.ts` (101L)
- `lib/agent/tools/reference_creatives.ts` (170L)
- `lib/agent/tools/reference_search.ts` (641L) — Find real reference creatives on the open web, and hand the agent URLs it can actually use.
- `lib/agent/tools/registration-forms.ts` (80L) — REGISTRATION FORMS AS A TOOL — so a landing page or website the agent builds can use one.
- `lib/agent/tools/reporting.ts` (900L) — Any read of "all matching rows" goes through here: PostgREST caps a response at 1000 rows and
- `lib/agent/tools/reverse-skill.ts` (184L) — The reverse skill, as the agent can reach it.
- `lib/agent/tools/routine.ts` (584L) — ── the routine row: readable, and editable in words ─────────────────────────
- `lib/agent/tools/sandbox_tools.ts` (1150L) — Check if an
- `lib/agent/tools/scheduler.ts` (146L)
- `lib/agent/tools/sites.ts` (366L) — A redirect to a DIFFERENT host means this domain is not serving the page itself.
- `lib/agent/tools/skills.ts` (303L) — A database problem must not hide the platform rules.
- `lib/agent/tools/skills/image/index.ts` (635L) — The `image` skill: brief + facts + reference URLs -> ONE kie image call -> one finished PNG in R2 -> the R2 key recorded on `agent_runs`.
- `lib/agent/tools/skills/image/prompt.ts` (352L) — The `image` skill's PROMPT BUILDER.
- `lib/agent/tools/skills/reverse/analyse.ts` (1314L) — analyse.ts — MEASURE a reference film, so it can be rebuilt instead of guessed.
- `lib/agent/tools/skills/reverse/compare.ts` (319L) — compare.ts — reference vs rebuild, as numbers and as frames side by side.
- `lib/agent/tools/skills/reverse/index.ts` (271L) — The `reverse` skill: an existing MP4 -> a measurement -> a SPEC.md -> a `beats.json` the `video` skill validates and emits -> a render -> a frame-by-frame comparison.
- `lib/agent/tools/skills/reverse/rebuild.ts` (1114L) — rebuild.ts — the measurement, turned into a `beats.json` the EXISTING video skill validates and emits.
- `lib/agent/tools/skills/reverse/spec.ts` (388L) — spec.ts — the measured analysis, written as a SPEC.md in the house style.
- `lib/agent/tools/skills/scrape/index.ts` (280L) — The `scrape` skill: a stored definition + inputs → structured rows, and a report of exactly what was read.
- `lib/agent/tools/skills/video/beats.ts` (780L) — beats.json — the `video` skill's input contract.
- `lib/agent/tools/skills/video/emit.ts` (1523L) — emit.ts — beats.json + timing.json -> the HyperFrames project, as strings.
- `lib/agent/tools/skills/video/index.ts` (1750L) — The `video` skill: beats.json -> measured timing -> HyperFrames project -> render -> R2, with the artefact key recorded on `agent_runs`.
- `lib/agent/tools/skills/video/intake.ts` (385L) — The intake: what to ask BEFORE writing a beats file.
- `lib/agent/tools/skills/video/timing.ts` (417L) — timing.ts — the measured clock.
- `lib/agent/tools/video_vision.ts` (103L) — Billing happens inside analyzeVideoWithGemini (the vendor wrapper), so
- `lib/agent/tools/video-skill.ts` (259L) — The video skill, as the agent uses it.
- `lib/agent/tools/voice.ts` (506L) — "Hindi+English", "Hindi English", "Indian English" are all one answer in the owner's hands.
- `lib/agent/tools/whatsapp.ts` (136L)
- `lib/agent/turn-limits.ts` (195L) — How long and how far a single agent turn may run.
- `lib/agent/types.ts` (65L)
- `lib/agent/usage.ts` (262L) — Usage metering for the agent.
- `lib/agent/video-plan.ts` (732L) — The video-creation decision core: resolution, lane, cost, and the checks that stop a bad batch.
- `lib/agent/video-scene-briefs.ts` (160L) — WHICH LINE DOES THIS SHOT SAY, AND WHAT SHOULD IT SHOW?
- `lib/agent/weekly-recap.ts` (229L) — Last week, in one sentence the owner could have said himself.
- `lib/agent/whatsapp-policy.ts` (170L)

## lib/audiences/

- `lib/audiences/filters.ts` (305L) — What an audience group IS, decided in one place.
- `lib/audiences/groups.ts` (314L)
- `lib/audiences/targets.ts` (190L) — Either storage counts.

## lib/auth/

- `lib/auth/redirects.ts` (59L) — Where the auth flows are allowed to send someone.

## lib/automation/

- `lib/automation/artefact-qa.ts` (155L) — Artefact QA: the checks that decide whether a file or a page is ALLOWED OUT.
- `lib/automation/billing.ts` (714L) — ----------------
- `lib/automation/call-billing.ts` (82L) — What one AI phone call costs, in credits.
- `lib/automation/call-log-sync.ts` (261L) — Keeping `call_logs` and `leads` in agreement about a recording.
- `lib/automation/call-queue.ts` (305L) — The calling queue: which leads are in it, in what order, and why the rest are not.
- `lib/automation/call-receipt.ts` (681L)
- `lib/automation/calling-cadence.ts` (249L) — Deterministic calling cadence for "fresh" leads that have not accepted an answer yet.
- `lib/automation/calling-campaign.ts` (408L)
- `lib/automation/calling-scenarios.ts` (249L) — Different calls need different words and a different voice.
- `lib/automation/calling-script.ts` (168L) — The calling script the voice agent uses — and the default it falls back to.
- `lib/automation/catalogue-cta.ts` (251L) — WHAT KIND OF THING IS THIS BUSINESS SELLING?
- `lib/automation/ceo-rollup.ts` (97L) — Bounded history for the CEO tab.
- `lib/automation/ceo.ts` (223L)
- `lib/automation/creative-directive-gate.ts` (129L) — A pre-migration database has no column; that is "no directives", not a failure.
- `lib/automation/creative-directives.ts` (265L)
- `lib/automation/creative-verification.ts` (144L) — One extra, because a creative whose headline is unreadable or misspelled is not deliverable either.
- `lib/automation/credit-grants.ts` (249L) — The ONE place a payment becomes credits.
- `lib/automation/credit-reconcile.ts` (439L) — Reconciliation: did the wallet move by exactly what the work cost?
- `lib/automation/credit-tiers.ts` (343L) — The plan table: what a rupee buys, in credits.
- `lib/automation/email-billing.ts` (100L) — Emails cost us money, so they cost the account double that.
- `lib/automation/eod-report.ts` (1001L) — End-of-day report content.
- `lib/automation/festival-allowlist.ts` (146L) — Who is allowed to receive an automatic festival creative.
- `lib/automation/industry.ts` (114L) — Industry vocabulary.
- `lib/automation/journey-store.ts` (665L)
- `lib/automation/journey.ts` (1123L)
- `lib/automation/lead-message-policy.ts` (143L) — The per-message policy for anything we send a LEAD.
- `lib/automation/observance-calendar.ts` (358L) — The observance calendar: days a business can build a creative around that are NOT festivals.
- `lib/automation/onboarding-plan.ts` (186L)
- `lib/automation/onboarding-spine.ts` (480L) — The onboarding spine: the one ordered path from "signed up" to "the agent can go to work", and the answer to "what is the single next thing to do?".
- `lib/automation/pipeline-flag.ts` (149L) — A run that is still working may yet produce today's artefact; firing the
- `lib/automation/plan-validity.ts` (137L) — When should the app warn an owner that their plan is about to end?
- `lib/automation/playbook-service.ts` (228L)
- `lib/automation/qualifying-questions.ts` (88L) — The qualification questions an account gets when it has not saved its own.
- `lib/automation/recipes.ts` (134L) — First-draft recipes.
- `lib/automation/recording-link.ts` (175L) — Reading a stored call recording: what shape is this value, and where does it live?
- `lib/automation/recording-store.ts` (158L) — Storing a call recording in Cloudflare R2, and minting a URL to play it.
- `lib/automation/reference-selection.ts` (172L)
- `lib/automation/routine-composer.ts` (587L) — The daily brief, composed from the playbook instead of from code.
- `lib/automation/site-builder.ts` (550L)
- `lib/automation/test-mode.ts` (45L) — Fail loud rather than silently sending to the customer.
- `lib/automation/video-delivery.ts` (242L) — One read serves three purposes: the idempotency guard, and recovering the
- `lib/automation/video-script.ts` (154L)
- `lib/automation/vobiz-recordings.ts` (204L) — Listing the carrier's recordings and matching them to leads — without needing a call uuid.
- `lib/automation/voice-channels.ts` (154L) — The Vobiz calling channels: one place that knows how many calls can be in flight, and which number each one dials from.
- `lib/automation/weekly-broadcast.ts` (126L) — Which template the Saturday check-in uses, per industry.
- `lib/automation/whatsapp-button-menu.ts` (108L) — THE THREE BUTTONS ARE A CONTRACT, NOT A SETTING.

## lib/catalog/

- `lib/catalog/find-product.ts` (242L) — FIND THE THING THE OWNER JUST NAMED.
- `lib/catalog/product-media.ts` (218L) — A product's own media: what a business can attach to an offering, and how the agent sees it.

## lib/crm/

- `lib/crm/lead-pagination.ts` (149L) — How the CRM loads a large lead book without freezing.
- `lib/crm/reopen-owner.ts` (141L) — What to do with a lead's OWNER when it re-enquires, and what the new owner may see.
- `lib/crm/transfer-filters.ts` (120L) — Multi-value filter normalisation for the CRM "filtered bulk transfer" feature.

## lib/design/

- `lib/design/contrast.ts` (33L) — WCAG contrast maths, in one place.

## lib/entitlements.ts/

- `lib/entitlements.ts` (199L) — Who is allowed to use the product without paying, and who is not.

## lib/env-local.ts/

- `lib/env-local.ts` (9L) — Import FIRST in any script.

## lib/evals/

- `lib/evals/cases.ts` (303L) — A typo'd field is a case that silently asserts nothing.
- `lib/evals/criteria.ts` (65L) — The reply-quality rubric, as data.
- `lib/evals/index.ts` (38L) — Public surface of the agent eval system.
- `lib/evals/judge.ts` (249L) — The rubric itself lives in ./criteria so the offline self-test can validate it
- `lib/evals/metrics.ts` (501L) — ---------------------------------------------------------------------------
- `lib/evals/parse.ts` (38L) — Small pure helpers for reading model output.
- `lib/evals/report.ts` (345L) — ── failures first: the reason anyone is reading this ──────────────────────
- `lib/evals/runner.ts` (435L)
- `lib/evals/store.ts` (378L)
- `lib/evals/types.ts` (306L) — Types for the agent eval system.

## lib/flows/

- `lib/flows/booking-trigger.ts` (163L) — Bookings as an event a sequence can hang off.
- `lib/flows/branching.ts` (258L) — Branching in flows: a condition evaluated at STEP TIME, and the branch it does not take skipped.
- `lib/flows/canvas-translation.ts` (343L) — Translating what the canvas draws into what the runner can execute.
- `lib/flows/capabilities.ts` (225L) — The foundation: what each trigger actually hands you, and what each action actually needs.
- `lib/flows/conflicts.ts` (63L) — Triggers are validated against the runner's vocabulary by the flow builder; this module only needs their identity, so it stays free of that dependency.
- `lib/flows/delivery.ts` (463L)
- `lib/flows/dry-run.ts` (167L) — A WhatsApp message needs a number exactly as much as a call does — this is the check that
- `lib/flows/engine.ts` (448L) — Flow execution engine: branch-aware traversal and condition evaluation.
- `lib/flows/ingress.ts` (263L)
- `lib/flows/internal.ts` (234L) — An agent name is not an id.
- `lib/flows/json-column.ts` (48L) — Reading a JSON-shaped TEXT column.
- `lib/flows/queue-step.ts` (202L)
- `lib/flows/scheduling.ts` (351L) — Durable waiting, safe sending.
- `lib/flows/schema.ts` (250L) — Single source of truth for what a flow node is and whether anything runs it.
- `lib/flows/sequence.ts` (210L) — Sequences: when this happens, send that — now, then again later, or relative to an appointment.
- `lib/flows/start.ts` (664L)
- `lib/flows/store.ts` (240L) — `payload` is read here because a step's branch gates live in it: without the payload a

## lib/forms/

- `lib/forms/lead-forms.ts` (251L) — WEBINAR / REGISTRATION FORMS.
- `lib/forms/record-registration.ts` (192L) — Turning a submitted form into a lead — the half that makes the audience work.
- `lib/forms/registrations.ts` (176L) — WHO REGISTERED — counted and listed from the leads that hold them.

## lib/inbound/

- `lib/inbound/caller-intake.ts` (264L) — An Indian mobile starts 6-9.
- `lib/inbound/overflow.ts` (859L) — The first button's label is decided in exactly one place for the whole product, so the
- `lib/inbound/receptionist.ts` (911L)

## lib/leads/

- `lib/leads/import-spreadsheet.ts` (358L) — A SPREADSHEET OF CONTACTS BECOMES LEADS, AND THEN A META AUDIENCE.

## lib/media/

- `lib/media/frame.ts` (125L) — Already exact?
- `lib/media/gemini-tts-direct.ts` (285L) — Gemini 3.8 Flash TTS, straight from Google.
- `lib/media/mirror.ts` (52L) — Making a provider's short-lived media URL permanent.

## lib/ops/

- `lib/ops/detectors.ts` (894L) — What the watchdog watches.
- `lib/ops/healer.ts` (331L) — One sweep: look, record, fix what is safe, tell the owner what is not.
- `lib/ops/incidents.ts` (329L) — The incident store: one row per condition, however many times the sweep sees it.
- `lib/ops/repairs.ts` (535L) — The only code in this system that writes to production, and the rules that keep it small.
- `lib/ops/repo.ts` (275L) — Finding the right file for a question, deterministically.
- `lib/ops/types.ts` (181L) — The vocabulary of the ops watchdog.

## lib/routing/

- `lib/routing/host.ts` (169L) — Which host is this, and what should it serve?

## lib/site/

- `lib/site/design-system.ts` (307L) — The house design system for generated pages: tokens, stylesheet, motion and copy rules.
- `lib/site/image-relevance.ts` (93L) — Only put an image on a page if it belongs there.
- `lib/site/page-edit-request.ts` (143L) — What an edit request is asking for, decided before anything is touched.
- `lib/site/page-sections.ts` (728L) — Editing a generated page without re-rolling it.

## lib/supabase/

- `lib/supabase/paged.ts` (143L)

## lib/voice/

- `lib/voice/gemini-credit-gate.ts` (196L) — DO NOT DIAL A PHONE IF THE AI ON THE OTHER END CANNOT SPEAK.
- `lib/voice/sarvam/admin.ts` (80L)
- `lib/voice/sarvam/analytics.ts` (121L) — 2 s, then 5 s — enough for a just-ended call to be finalised upstream.
- `lib/voice/sarvam/client.ts` (466L)
- `lib/voice/sarvam/config.ts` (261L) — Ours are lowercase English names; theirs are capitalised.
- `lib/voice/sarvam/dial.ts` (307L)
- `lib/voice/sarvam/index.ts` (61L) — Sarvam Voice Agents (Samvaad) — one entry point for the rest of the app.
- `lib/voice/sarvam/languages.ts` (176L) — How Sarvam binds a VOICE to a LANGUAGE — and why a call that sounds great in Hindi can sound robotic the moment the caller switches to Punjabi.
- `lib/voice/sarvam/payload.ts` (462L)
- `lib/voice/sarvam/recording-sweep.ts` (212L) — Candidates: a Sarvam call that connected, has no recording yet, and still carries its
- `lib/voice/sarvam/signature.ts` (70L) — Verifying that a webhook really came from Sarvam.
- `lib/voice/sarvam/types.ts` (191L) — Sarvam Voice Agents (Samvaad) — shared types.

## lib/webinar/

- `lib/webinar/sequence.ts` (189L) — A webinar, as one object instead of five manual jobs.

## lib/whatsapp/

- `lib/whatsapp/audience.ts` (586L) — WHO A BROADCAST WILL ACTUALLY MESSAGE — one answer, computed one way.
- `lib/whatsapp/broadcast-progress.ts` (313L)
- `lib/whatsapp/broadcasts.ts` (303L)
- `lib/whatsapp/health.ts` (284L)
- `lib/whatsapp/template-variables.ts` (133L) — WHAT EACH TEMPLATE PLACEHOLDER IS FILLED WITH.
- `lib/whatsapp/templates.ts` (413L) — Reached only if the upload step was skipped: a media header with no handle is refused by

## lib/worker-auth.ts/

- `lib/worker-auth.ts` (19L) — Authentication for calls to our own Cloud Run workers (stitcher, renderer).

## astro-sites/bioque-estates/

- `astro-sites/bioque-estates/src/lib/supabase.ts` (96L)

## astro-sites/deccan-realtors/

- `astro-sites/deccan-realtors/src/lib/supabase.ts` (66L)

