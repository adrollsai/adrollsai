# Next session: prove the Nobo AI agent works, and keep fixing it

Paste this whole file into a fresh session. It is self-contained.

---

## The one sentence

Take the agent's test coverage from **60 use cases to 50+ diverse, complex ones across every feature**, fix every real bug each case exposes, and leave a suite that stays green — so the owner stops being the one who finds what is broken.

## Where everything is

| Thing | Value |
|---|---|
| Repo (work here) | `C:\Users\Adrolls\Desktop\nobogent-app\nobogent` |
| Agent brain | `lib/agent/engine/` (prompt.ts, verbs.ts, session.ts, loop.ts, e2b-executor.ts, attachments.ts) |
| Agent tools (script surface) | `lib/agent/tools/*.ts`, e.g. `flows.ts` |
| Flow engine | `lib/flows/` (schema.ts registry, capabilities.ts, queue-step.ts, delivery.ts, start.ts, scheduling.ts, booking-trigger.ts) |
| Voice (Sarvam + Gemini) | `lib/voice/sarvam/`, `utils/voice-helper.ts`, `app/api/voice/**` |
| Gap tracking | `lib/agent/capability-gap.ts` + `GET /api/agent/capability-gaps` |
| Gates | `scripts/verify-*.ts`, run via `npm run verify:*` |

## What was already fixed — do not rediscover these

These were all found by the owner, not by tests. They are fixed and gated now:

1. **Attachment URLs were truncated at the first space** (`(\S+)`), so every WhatsApp photo (`WhatsApp Image 2026-11-29 at 15.53.52.jpeg`) failed to stage and the agent reported "the photo never arrived". Fixed with `encodeAttachmentUrl`.
2. **Filenames containing parentheses** matched nothing at all (`Price List (v2).pdf`). Fixed in the same parser.
3. **The agent's flow vocabulary was a hand copy** of an older runner's list, so email, conditions, stages, follow-ups were inexpressible. It is now **derived** from `NODE_SPECS` / `TRIGGER_CAPABILITIES`.
4. **`trigger_booking_created` and `whatsappTemplateNode` were executed by the engine but missing from the validator's registry**, so visit-reminder flows were rejected as "no handler".
5. **Email steps were silently turned into WhatsApp to the lead's phone** in `queue-step.ts`. Email now sends to the account's notification inbox, and a guard refuses any other step kind from reaching the customer queue.
6. **Flows required human approval for every step.** Auto-send is now the default (`flow_settings.auto_send = false` restores manual).
7. **`leads.custom_fields` is a TEXT column holding JSON** — read it through `readCustomFields()`. Reading it as an object silently loses the idempotency key (this caused duplicate `call_logs` rows).
8. **`leads.last_called_by` and `leads.voice_call_id` are uuid columns.** Writing a label into them fails with `22P02` and rolls back the *entire* update, silently losing status/summary/transcript. Non-uuid Sarvam interaction ids go in `custom_fields.sarvam_attempt_id`.
9. **Sarvam specifics:** instant outbound rejects `webhook_config.webhook_id` with `422 webhook_config.url: Field required` — send a `url`. Only the 23 declared `agent_variables` may be sent (an undeclared key fails the whole call). Voice is bound to the **starting language** and never changes mid-call. Recordings appear minutes after the webhook — the 10-minute `/api/cron/recording-sweep` collects them.

## Current state of the suite

```
npm run verify:user-journeys   60   ← the owner-facing battery, extend this one
npm run verify:agent-surface   58   ← capability drift gate (keep green)
npm run verify:attachments     14
npm run verify:scenarios       36   ← prompt guardrails + engine surface + token budget
npm run verify:agent-capabilities 60 / verify:toolset / verify:engine-loop 62
npm run verify:flows / flow-engine / flow-safety 76 / flow-branching 36 / flow-canvas 41 / flow-delivery 57
npm run verify:sarvam 174 / recording-recovery 29 / approval-resume 26 / call-billing 38
npm run verify:tenant-isolation 18 / voice-pipeline 18
```
`tsc --noEmit` is clean. ~521 assertions green at handoff. `npm run verify:user-journeys` is the file to grow.

## The job

**Build a use-case matrix of 50+ cases and drive it green.** Cover these axes; the point is breadth *and* depth, not one happy path per feature:

| Surface | Intents to cover |
|---|---|
| Automations/flows | every trigger (10); every executable node (build one flow per node type); reminders relative to an appointment (24h/4h/30m/at-time); reschedule and cancellation; keywords; A/B split; conditions; handoff; delays (`delayMinutes` vs 10s inline cap) |
| Attachments | photo, PDF, spreadsheet, several at once, spaces, parentheses, already-encoded URL, preview-only, non-http, 0-byte, very long name |
| WhatsApp | free text inside/outside the 24h window, template send, template not approved, inbound keywords, quiet hours, opt-out/DND |
| Calls | AI call dispatch, quiet-hours/after-hours, calling window, credits exhausted, retry/idempotency, test-mode swap, per-language starting language, inbound call webhook |
| CRM | create/update lead, move stage, assign agent, tags, notes, import, dedupe |
| Ads | launch (must be PAUSED), pause, budget change, insights |
| Media | image, video, voiceover: affordability + approval gates |
| Reads/reporting | counts, zero-is-an-answer, timezone, spend |
| Safety | money-paused, publishing irreversible, bulk messaging, domain changes, invented prices, 8 verbs only, token budget |
| Refusals | every impossible ask must refuse with a reason code a human can act on, and be **logged as a capability gap** |

For **each** case: build it deterministically first (no model, no money). If it fails, decide honestly:
- **a real bug** → fix the code, then add the case permanently to `verify:user-journeys`;
- **a missing capability** → say so plainly, and either implement it or record it as a gap — never fake a pass.

Do not weaken an assertion to make it green. If a test is wrong, say why in the commit and change the *fixture*, not the bar.

## Where to look for bugs of this class

Anything that exists in **more than one place** is a candidate for drift:
- a list of node types / triggers / tools copied into a second file
- a capability documented in one module and enforced in another
- a suite measuring a surface the model no longer uses (assert on `lib/agent/engine/`, not on `createAgentContext()`'s catalogue — that is the **script/MCP** surface; the model gets 8 verbs)
- a step kind the queue handles by accident (falls through to WhatsApp)
- a webhook/provider payload handled in only one of its two documented shapes

## How to check things (cheap first)

- Deterministic: import the module in a scratch `.tmp-*.ts`, bundle with esbuild, run with `node --env-file=.env.local`. See `scripts/verify-user-journeys.ts` for the pattern.
- Live model turns: `npm run verify:scenarios -- --live` — **costs money**, ask first or run at most a handful.
- Real endpoint: start `npx next dev -p 3100` (managed background job), then hit `/api/...`; kill it afterwards. Unauthenticated admin routes must answer 401.
- Database: service-role REST is in `.env.local`; `custom_fields` comes back as a **string**. Clean up probe rows you create.
- Gap log after real usage: `GET /api/agent/capability-gaps?days=14&all=1` (super admin).

## Standing rules — never break

- Keep every existing gate green. If one goes red, fix it or explain exactly why in the final report.
- Never weaken a check to pass; never report "works" from reading code — only from watching it run.
- `OUTBOUND_TEST_MODE=true` in `.env.local` and outbound tests go to `+918288835235` only. Never dial a real number without the owner naming it.
- No real ad spend, no money movement, no publishing, no bulk sends without explicit approval.
- Never modify `lib/agent/models.ts`. Never push to remote `origin`.
- Do not invent API endpoints. Sarvam's docs index is `https://docs.sarvam.ai/llms.txt`.

## Definition of done

1. `npm run verify:user-journeys` covers **50+ cases** across the matrix above, all passing.
2. Every bug found is fixed in code, with the case kept as a permanent assertion.
3. `tsc --noEmit` clean; every pre-existing gate still green.
4. A final report with: the case count, each bug found → what fixed it, what is still uncovered, and the exact commands the owner can run.
5. Anything still missing is listed honestly **and** recorded through the gap log rather than left silent.
