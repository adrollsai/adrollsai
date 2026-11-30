# Why the agent wanders — measured audit, and what to cut / add

Written from the code, from `harness_events` / `harness_sessions` in production, and from
measurements taken against the live account (`verify:toolset` plus four scratch probes).

The short version: **the agent is not confused about what you asked. It is buried.** It
reads a 12,000-word instruction book before every thought, carries up to 114 tools to do
one job, has to ask the warehouse where each tool is before using it, never puts a tool
result down, and re-reads all of it at full price on every step. The model is fine. The
surroundings are not.

---

## 1. The measured facts

### 1.1 What is sent on every single step

| Request | Tool groups loaded | Tools | Tokens sent per step |
|---|---|---|---|
| `hello` | core, sandbox, media, research, vision, ops | 78 | **32,744** |
| `how many leads today` | core, reporting | 42 | **15,913** |
| `make a post for diwali` | + media, sandbox, research, publishing | 74 | **31,981** |
| `make a bhia dooj greeting image` | + automation (matched the word "greeting") | 93 | **39,808** |
| `pause my facebook campaign` | core, media, sandbox, research, meta, automation | 114 | **52,445** |
| everything (baseline) | all 12 groups | 136 | **57,828** |

Source: `npm run verify:toolset`, plus a per-group breakdown (scratch probe).

Per group, alone: `core` = 30 tools / 13,911 tok · `media` = 57 / 25,320 ·
`meta` = 58 / 30,623 · `automation` = 55 / 23,172 · `sandbox` = 39 / 18,483.

A 10-step turn at 32k tokens/step means the model reads **~320,000 tokens to answer one
sentence**. A creative turn (31 steps measured) reads **~1.2–1.6 million** — a 4,000-page
book per request.

### 1.2 The instruction book

`lib/agent/orchestrator.ts` assembles it. With all groups on:

- **71,576 characters · 604 lines · 11,922 words · ~17,894 tokens**
- 197 bullet points, 40 numbered steps
- **14** separate "do THIS *first*" mandates
- **96** "never", **49** "do not", **19** "must/ALWAYS"

The single biggest block is `MEDIA STUDIO` at **19,904 chars (~4,976 tokens)** — a manual
about image/video/voice generation that is loaded even for a question that needs none of it.

Four different answers to the same question, "how many questions may I ask?":

| Line (orchestrator.ts) | Rule |
|---|---|
| ~481 | "Ask at most **ONE** question" |
| ~618 | "ask the **2-4** questions whose answers change what you build" |
| ~692 | "Ask at most **two** questions in one message" |
| ~878 | "ask **ONE** short question instead of guessing" |

And two directly opposed habits:

| Line | Rule |
|---|---|
| ~558 `WORKING OUT LOUD` | "Before you start a piece of work, **one short line saying what you are about to check or do**" |
| ~635 `THE REPLY IS THE ANSWER` | "**Never put progress commentary in the reply**: no 'one second', 'checking', 'let me look'… Say nothing between tool calls" |

For a creative request the "first" rules that all apply at once: `plan_business_work` FIRST →
`query_account_data` first for counts → `get_ads_readiness` FIRST → `optimize_meta_campaign`
FIRST → `build_ad_creative_prompt` FIRST → `find_reference_creatives` BEFORE you write a
prompt → "LOOK AT WHAT ALREADY WORKS BEFORE YOU DESIGN" → `get_skill('video-shotcraft')`
BEFORE you design any film → `get_skill('nobogent-video-pipelines')` → `video_intake` first.
That is up to **nine mandatory preparatory steps before anything may be made**, and nothing
tells the model which of the nine wins when they collide. It resolves the collision by doing
most of them.

### 1.3 The discovery proxy (the biggest single round-trip tax)

`lib/agent/harness/runner.ts:383` → `buildDiscoverableTools()`. The model is given ~13
"hot" tools inline and **must ask where everything else is**:

```
find_tools("brand profile and catalogue") → returns 6 names + 6 full JSON schemas
call_tool("nobogent_brand_get_profile", {}) → runs it
```

Two extra model round trips per capability. In production the last 20,000 tool results show:

| tool | calls | avg result size | max result size |
|---|---|---|---|
| `find_tools` | 206 | **10,075 chars (~2,519 tok)** | 25,337 chars (~6,334 tok) |
| `call_tool` | 372 | 3,599 chars | **57,678 chars (~14,419 tok)** |
| `get_skill` | 19 | 11,272 chars | 25,303 chars |
| `query_account_data` | 165 | 1,078 chars | 29,698 chars |

In interactive sessions **32 of 62 sessions used `find_tools`, and the proxy accounted for
191 of ~250 tool calls.** The agent spends more steps finding its tools than using them —
and the search answer, not the tool result, is the largest thing in its context.

### 1.4 Nothing is ever put down

There is no truncation at the tool boundary (`lib/agent/tool-output.ts` is a UI unwrapper, not
a budget). Whatever a tool returns enters the conversation verbatim and is re-sent on every
later step of the turn. Measured per-session tool-result volume:

| session | tool-result text re-sent every step |
|---|---|
| "Run today's marketing: make one strong creative…" | **390 KB (~99,869 tok)** |
| "Make a 15-second 9:16 video wishing our clients Happy Diwali" | 228 KB (~58,306 tok) |
| "Let's make a new campaign to promote our photography course" | 168 KB (~42,942 tok) |

`get_skill('meta-ads-creative')` alone dumps an 11–25 KB document into the conversation, and
the photography-course session loaded it **twice** (once per turn).

### 1.5 The cache never hits

Fresh input costs **₹26.4 per 1M tokens**; cached input costs **₹0.53 per 1M** — 50× cheaper
(`lib/agent/pricing.ts`). Provider prefix caching only works on an identical prefix.

The prompt is built with `renderNowBlock()` at **line 5 of 604**:

```
You are Nobogent Harness, an autonomous AI operator.
You operate with complete autonomy…
You are multimodal: images… 

RIGHT NOW: Friday, 27 November 2026 at 18:28 (Asia/Kolkata).   ← changes every minute
```

One changing line near the top invalidates the cache for the whole 17.9k-token prompt *and*
the 8–40k of tool schemas behind it. On top of that the tool-group selection is re-derived
from the last four user messages each turn, so unrelated turns reorder whole prompt sections.

**Consequence:** we pay the 50× fresh rate for the entire surface, every step, by accident.
This one line is the most expensive line in the product.

### 1.6 Hidden, unmetered model calls

Tools that call the model themselves, whose tokens never reach the usage meter
(`addModelUsage` is only called from `runner.ts:690` and the legacy chat route):

- `plan_business_work` — a nested `generateText` with `maxOutputTokens: 9000`
  (`lib/agent/creative/business-plan.ts:237`), and the prompt tells the agent to call it
  FIRST for *any* marketing request.
- `lib/agent/creative/page-pipeline.ts` — 4 separate generations.
- `lib/agent/creative/design-page.ts` — 1.
- `lib/agent/harness/compaction.ts` — 1 per compaction.
- **`spawn_dynamic_subagent`** (`lib/agent/tools/delegation.ts`) — an un-capped,
  un-metered sub-agent whose *persona and system prompt are invented by the model*
  ("RERA Compliance Auditor", …). No tools, no step limit, no cost limit, not billed.

### 1.7 There are two agent brains, and they behave differently

| | `/api/agent/v2/runs/stream` (the page uses this) | `/api/agent/v2/chat` (fallback) |
|---|---|---|
| Tools offered | ~13 inline + discovery proxy | **every tool, full schema, inline** |
| Max steps | 30 (`route.ts:70`) | **150** (`turn-limits.ts:97`) |
| Time per turn | 270s | **1,700s (28 min)** |
| Idempotency ledger | yes | **no** |
| Continuations | via queue | up to **40 × 28 min ≈ 18 h** |

`lib/agent/harness/runner.ts` vs `app/api/agent/v2/chat/route.ts`. Same product, same
session, different agent — depending on which path the turn happened to take.

### 1.8 What real sessions actually look like

**"Make creatives for me"** — 96 events, 297 s, 31 tool calls (5 `find_tools`, 20 `call_tool`):

```
find_tools ×3  →  plan_business_work, brand, inventory  →  pick_skill, get_creative_rules
get_skill('meta-ads-creative')  →  list_reference_creatives  →  find_tools ×2
product_media ×3, get_playbook, assets_list  →  build_ad_creative_prompt ×3
credits_explainer  →  build_ad_creative_prompt ×2 (headlines came back 145 chars vs Meta's 40)
assets_list  →  sandbox_bash_run (download photos)  →  sandbox_bash_run (pip install Pillow)
sandbox_bash_run (which chromium)  →  sandbox_bash_run (download more frames)  →  composeCreative ×3
```

Two things worth naming: it spent ~60 s and four sandbox calls building toward an HTML
composition it then **abandoned** for the image model — a dead branch. And it **never asked
the owner a single question**, though the book tells it to ask 2–4. Three posters were built
on inferred format, offer and count.

**"Let's make a new campaign to promote our photography course"** — 74 events, the *second*
turn re-fetched everything the first turn already knew: `nobogent_credits_explainer`,
`pick_skill`, `get_skill('meta-ads-creative')`, `get_creative_rules` — and ran
`find_tools("build ad creative prompt…")` for a tool it had called 30 seconds earlier.
It also re-ran `plan_business_work`, a 9,000-token nested generation.

**"resend to the recipients that were not delivered"** — ~20 tool calls probing six tables
for a column that does not exist anywhere (`whatsapp_campaign_recipients`,
`whatsapp_broadcasts.status`, `whatsapp_chats.direction`, `lead_history.event_type`,
`campaign_jobs.job_type`, `agent_events.event_type`), re-querying the same table four times
with different column guesses. The capability genuinely does not exist; ~40 minutes to say so.

**"How many leads do I have right now?"** — 1 tool call, 15 s, correct answer. The plumbing
*can* be fast. Everything above is ceremony, not capability.

### 1.9 The tool that would have caught all of this is not used

`evals/cases/*.json` supports `maxSteps` and `maxCostInr` per case
(`lib/evals/metrics.ts:191`). **33 cases exist. One uses a budget** —
`reliability-greeting-is-cheap` (`maxSteps: 3`, `maxCostInr: 3`). There is no case that says
"making one poster must cost less than 8 steps", so nothing has ever failed for being wasteful.

---

## 2. What needs to go away

| # | Remove | Where | Why |
|---|---|---|---|
| 1 | **The discovery proxy as the default.** `find_tools` → `call_tool` | `lib/agent/harness/tool-proxy.ts`, `runner.ts:383` | 2 extra round trips per capability; 191 of ~250 interactive calls are proxy overhead; the search result is the largest blob in context (avg 10 KB, max 25 KB) |
| 2 | **11 of the 14 "FIRST" mandates**, and `plan_business_work` as a mandatory opener | `orchestrator.ts` ~1028 | Up to 9 mutually competing "start here" rules per creative request. This is where the wandering comes from |
| 3 | **The 19,904-char MEDIA STUDIO block** and the 4,002-char BRIEF DISCIPLINE block from the always-on prompt | `orchestrator.ts` ~728, ~672 | ~6,000 tokens of manual loaded for requests that need none of it. It belongs in a skill, loaded only when a creative is actually being made |
| 4 | **Three of the four question rules**; keep exactly one | `orchestrator.ts` ~481/~618/~692/~878 | Contradiction → one session asks none, the next asks four |
| 5 | **One of `WORKING OUT LOUD` / `THE REPLY IS THE ANSWER`** | `orchestrator.ts` ~558, ~635 | Directly opposed instructions in the same prompt |
| 6 | **The timestamp from the prompt prefix.** Move `renderNowBlock()` to the last message, or to the end of the prompt | `orchestrator.ts:384` | Breaks prefix caching for 17.9k + 8–40k tokens on every turn. 50× cost difference |
| 7 | **Regex tool-group matching** as the router | `lib/agent/tool-groups.ts` | `"greeting"` pulls the automation suite; `hello` pulls 78 tools / 32k tokens. Greedy by design ("a MISSING group costs a failed task") |
| 8 | **The legacy loop** `app/api/agent/v2/chat/route.ts` | same | 150 steps / 28 min / all schemas inline / no ledger. One brain or none |
| 9 | **`spawn_dynamic_subagent`** | `lib/agent/tools/delegation.ts` | Model-invented personas, no tools, no step cap, no cost cap, never billed. Pure downside |
| 10 | **Unbounded continuation** — 40 slices × 28 min (~18 h) | `turn-limits.ts:156` | A runaway costs 18 hours of run time before anything stops it. Replace with a task budget + "this is too big, here is my plan" |
| 11 | **Whole tool results in context** | no boundary exists | Up to 57 KB from one call, re-sent on every later step |
| 12 | **Duplicate Meta surfaces** (`meta_official_*` needs a permission no token has; `meta-ads-mcp` legacy launcher) | `orchestrator.ts:340-355` | ~22k tokens of schema in the `meta` group; two ways to do one thing is a decision the model pays for |

---

## 3. What needs to be added

### A. A task router with a budget — the single most valuable change

One cheap decision at the start of a turn (rule-based on the ask, or one tiny model call),
producing: **task shape + tool set + step cap + time cap**, then handed to the loop as
non-negotiable.

| shape | tools | steps | time | behaviour |
|---|---|---|---|---|
| `look` (a number, a list, "what is X") | `query_account_data` + 3 | **3** | 20 s | one call, then answer. No skills, no planning, no references |
| `answer` (product/docs question) | `get_playbook`, `get_skill`, `deepseek_web_search` | **4** | 30 s | no creation tools at all |
| `make` (an image/video/page) | the 6–10 tools that job needs | **12** | 3 min | ask once, then build. No `plan_business_work` |
| `campaign` (ads, broadcast, calling) | pipeline + meta + approval | **20** | 8 min | preflight questions, approval, done |
| `investigate` (open-ended) | wide set | 30 | 10 min | the only shape that gets the big surface |

Everything the current prompt says in prose ("ANSWER THE SMALL QUESTION SMALL", "FAST PATH
FOR ONE IMAGE", "ASK FIRST") becomes a step cap the loop enforces. A prompt asks; a budget
*stops*. Measured today: the simple path already works in 1 call — the other shapes need the
same treatment.

### B. Cache-shaped prompt assembly

- Static prefix first (identity, rules, tool guidance) — frozen per session.
- Volatile last (`RIGHT NOW`, the account's live facts, the conversation).
- **Freeze the tool-group selection for the life of the session**, not per turn, so the
  prefix stops reshuffling. Re-derive only when the user changes the subject explicitly.
- Budget: ≤ 2,500 tokens for the `look`/`answer` shapes, ≤ 5,000 for `make`.

Expected: input cost ÷ 15–20 on the static part. This is the cheapest large win available.

### C. Tool-result budgets at the boundary

A single truncation/summary function applied to every tool result before it enters context:
cap ~2,000 chars, always keep the fields the model chose, and append one `next:` line saying
how to page or narrow. `find_tools` should return names + one-line descriptions only, with
schemas given only for the one tool the model picks.

### D. A schema directory, and a real "this does not exist" answer

- `describe_table(name)` — columns, types, and the joins this account can read. One call,
  then the query. Ends the six-table, four-guess hunt.
- After two failed probes on the same question, return a capability statement: what does not
  exist, what does, and what it would take — instead of a third guess. `SEARCH_MISS_LIMIT`
  already does this for `find_tools`; extend it to `query_account_data`.

### E. A per-session brief, so a second turn is not a first turn

The photography session re-fetched brand, creative rules, credits, playbook and the plan on
turn two. Cache them in a small "account brief" attached to the session (brand kit, catalogue
summary, current campaign state, open approvals) that tools read instead of re-querying, and
show it in the prompt as already-known facts.

### F. Meter everything, and show the bill

- `meterOf()?.addModelUsage()` inside every nested `generateText` (business-plan,
  page-pipeline, design-page, compaction).
- Show steps + ₹ in the transcript header for the turn ("9 steps · ₹2.40"). People tolerate
  cost they can see and stop cost they cannot.

### G. Efficiency as a test, not an aspiration

Every eval case gets `maxSteps` and `maxCostInr`. Concretely:

```json
{ "id": "make-one-poster", "prompt": "Make a Diwali greeting image for the brand",
  "expectAnyTool": ["generate_ai_image"], "maxSteps": 8, "maxCostInr": 6 }
{ "id": "lead-count-one-call", "prompt": "How many leads do I have right now?",
  "expectAnyTool": ["query_account_data"], "maxSteps": 3, "maxCostInr": 1 }
{ "id": "absent-capability-says-so", "prompt": "Resend to the recipients that were not delivered",
  "replyMustContain": ["not available"], "maxSteps": 6 }
```

1 of 33 today → all 33. Plus a nightly report on p50 steps and ₹ per case: today we can say
nothing about whether the agent got cheaper, because nothing measures it.

---

## 4. Order of work, and the expected effect

| Step | Change | Effort | Expected effect |
|---|---|---|---|
| 1 | Timestamp out of the prefix; freeze groups per session | small | input cost **÷15–20** on the static surface |
| 2 | Kill the discovery proxy; select tool sets server-side | medium | **−2 steps per capability**, −10 KB per context |
| 3 | Tool-result budgets at the boundary | small | conversation bloat **−50–60%** |
| 4 | Task router + step caps (A) | medium | "make creatives" **31 → ~12 steps**; greetings stay 3 |
| 5 | Prune the prompt: 17.9k → 5k tokens, one question rule, one narration rule | medium | 32k → ~9k tokens/step on creative work |
| 6 | Delete the legacy loop, `spawn_dynamic_subagent`, duplicate Meta surfaces | small | one behaviour instead of two |
| 7 | `describe_table` + capability answers (D) | small | the 20-call hunt becomes 2 |
| 8 | Session brief (E), metering (F), eval budgets (G) | medium | second turns stop re-deriving; waste becomes visible |

Steps 1–3 are ~a day and remove most of the cost. Step 4 is the one that fixes the *behaviour*
people complain about. Nothing here touches what the agent can *do* — every capability stays
reachable; the difference is that a request no longer pays for all of them.
