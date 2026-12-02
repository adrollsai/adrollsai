# Recipes — the eleven jobs that used to be explored

Read **only the recipe for the job you are doing**, then work. Do not read this file end to end.

Two rules that apply to all of them:

- **Read the file the recipe names before calling it.** A recipe tells you *where*, the code tells you *what arguments*. If the two disagree, the code wins and this recipe is out of date - say so.
- **Every recipe ends by proving the result.** Reading the row back, fetching the file, looking at the image. A recipe followed without proof is just a longer guess.

Every recipe here exists because a measured run fumbled that exact job: the step counts are from real
turns, and the "don't" lines are the specific steps that were wasted. They are short on purpose — the
hard part of most jobs is knowing the door, not the whole building.

- **Never `cd`, and always use absolute paths for your own files.** Measured: `npx tsx scratch/x.ts`
  from the workspace root resolves the path twice and fails with
  `Cannot find module '/home/user/ws/scratch/scratch/x.ts'`, and `out/x.png` fails the same way. Use
  `npx tsx /home/user/ws/scratch/x.ts` and write to `/home/user/ws/out/x.png`. That form worked first
  time, every time. Chasing the relative form cost 5 steps across two runs.
- **`scratch/` is cleared at the start of each turn** and `scratch/package.json` (which makes it an ES
  module) is preserved. Files you did not create this turn are not yours — ignore them.

---

## 1. Make an image, poster or greeting

**FIRST, AND USUALLY ONLY THIS: ask the image model.**

The app generates pictures with real image models (KIE — `google/nano-banana-2` and friends) through
`/api/agent/image`. You do not hold that key, which is why you could not call it before and why the last
poster was drawn by hand — every diya, every flame, every sparkle, as vector shapes. The owner's verdict on
that poster was: *"it needs to use the image model, not the HTML one."* He was right: one generation call
does what a hand-drawn sweep of shapes only approximates, and it is what he is paying credits for.

```
POST $NOBOGENT_APP_URL/api/agent/image
Authorization: Bearer $SUPABASE_USER_JWT
{ "brief": "...", "aspectRatio": "4:5", "propertyId": "<catalogue row id>",
  "referenceUrls": ["https://…their logo.jpg"],
  "facts": { "price": "₹1.2 Cr", "configuration": "3 BHK", "location": "Zirakpur" } }
-> { "imageUrl": "https://…png", "model": "…", "credits": 10,
     "factsUsed": ["project", "price"], "referenceCount": 3, "promptUsed": "…" }
```

- **`brief` is the prompt.** Say what it is for, who it is for, and what must appear.
- **`propertyId` is how the picture becomes theirs.** Give the catalogue row id and the call pulls that
  project's own photographs *and* its verified facts — project name, price, location. This is the
  difference between a creative for a business and a stock picture with a logo stuck on it. Find the id
  with `findCatalogueMatches` in `repo/lib/catalog/find-product.ts` (it tolerates a misspelled project
  name) or straight from `properties`.
- **`facts` is what you are allowed to print.** The pipeline refuses to invent a price, a phone number or
  a project name — whatever you do not pass is simply absent. Measured 1 Dec: the first generated card
  came back carrying "NO FACTS WERE SUPPLIED", which is honest and useless. Pass the numbers, or accept a
  card with none. `factsUsed` in the reply tells you what actually reached the model.
- **`referenceUrls` for anything of theirs**: their logo, their building, the property photo. A non-empty
  list routes to the edit model, which is how the picture carries their actual logo instead of a
  description of one.
- Then `see` the returned URL before delivering, and **hand the owner that `imageUrl`** — a path inside
  your workspace does not outlive the sandbox.

**Use the HTML/SVG route below ONLY when** the ask is pure typography (an offer card that is all words),
the model output was wrong in a way composing can fix, or the brief is too specific for a generated image.
Say which you chose and why.

**Measured: 23 steps → the current shape.** The searching is gone. What still costs steps, and the
answers, are below — read them before you start rather than discovering them.

**The brand kit** returns exactly three things (`brandKitFor(supabase, userId)` in
`repo/lib/agent/media/brand-kit.ts`): `logoUrl`, `brandColor`, and `rules` (sentences to append to a
generation prompt, via `withBrandRules`). **There are no fonts in the kit** — do not go looking for them.

**The business's products live in the `properties` table** — `title`, `price`, `description`, `images`,
`brochure_url`. There is no `catalog` or `products` table; searching for one costs four steps and finds
nothing. Read `properties` for the real offer name and price.

**Hindi/Devanagari fonts are already installed.** Use `font-family: 'Noto Sans Devanagari', 'Tiro
Devanagari Hindi', sans-serif` in the SVG and they will render. Do not run `fc-list`, do not
`apt-get install`, do not download a `.ttf` — measured, that hunt cost ten steps on one poster.

**A. One command — use this unless the ask is unusual.** A poster is a mechanical job, so it is a script,
not something to compose by hand:

```
npx tsx /home/user/repo/scripts/make-poster.ts \
  --out /home/user/ws/out/diwali.png \
  --headline "Diwali Dhamaka" \
  --subheadline "Limited plots, limited time" \
  --eyebrow "Festive offer" \
  --price "Starting Rs 45 L" \
  --footer "GNR Homes" \
  --size 1080x1350 \
  --use-brand --use-offer
```

- `--use-brand` fills the logo and brand colour from the account's own brand kit.
- `--use-offer` fills the headline and price from their newest `properties` row.
- It prints JSON saying **what it inferred**. Read that: it tells you whether the brand kit and the
  catalogue were actually found. A poster built on defaults when the kit exists is a miss.
- Then `see` the PNG. That check is still yours — the script cannot tell whether the poster is *good*.

Any flag you pass beats what it infers, so you can correct the headline or price by hand.

**B. Compose it yourself** — only when the ask does not fit that shape (a collage, a reference to copy,
an unusual layout):

1. Read the brand kit (`logoUrl`, `brandColor`, `rules`) and `properties` for the offer.
2. Fetch the logo into `scratch/`, write an SVG at the exact size, rasterise with `sharp`.
3. `see` the result.

**Do not use playwright or chromium for a static graphic.** It looks easier for HTML and then costs five
steps fighting headless fonts and paths. `sharp` renders an SVG in one call.

**C. What it costs.** About 10 credits per image, charged by the route itself — and no approval, because
this spends the tenant's own render credits, not money on their ad account and not a message to a
customer. The balance is checked before the vendor call, so a short balance answers **402 with nothing
generated** and a refusal costs nothing. Do not hunt for `KIE_API_KEY`: the sandbox holds no vendor keys
by design, and going round the app would hand the owner an image they were never billed for.

Then `see` the URL you got back. Do not describe the image from the brief — the brief is what you asked
for, not what was made.

## 2. Diagnose why something stopped sending or spending

**Measured: 31 steps.** The answer is almost never "the API is down" — it is a row.

1. Search `map/lib.md` for the job's slice/worker module (broadcast, campaign, calling) and read it —
   the stop condition is in the code, not in the data.
2. Read the state: the job row, then its **recipient rows grouped by status**
   (`select=status` with `Prefer: count=exact`, one call per status that matters).
3. Report counts with the evidence: "1,336 recipients — 749 sent, 587 failed, of which 589 are
   `failed` on the last attempt."

**Don't:** page through thousands of rows to count them. A `HEAD` count with `Prefer: count=exact` is
one call.

---

## 3. Launch an ad campaign

**Measured: 19–30 steps.** It used to read three tables to discover the account had no ad account.

**ONE QUERY FIRST, AND IT DECIDES THE WHOLE TASK.** `profiles` holds `ad_account_id`, `selected_page_id` and
`facebook_token`. If any of them is missing, the account has no Meta connection at all: say that in one
sentence, name what to connect, and stop. Measured 1 Dec on an account with no Meta: the turn spent
**284 seconds and 25 tool calls** reading the map, the schema, the launch service and the launch route before
concluding there was no ad account. To a person waiting, that is four minutes of nothing followed by "I can't".
An unconnected account is a one-line answer, not an investigation.

1. Read readiness first: `resolveLaunchContext(db, userId)` in `repo/lib/ads/launch-service.ts`. If it
   reports missing ad account / no page / no payment, **stop and say which one** — that is the answer.
2. Read `repo/app/api/meta-ads/launch-campaign/route.ts` for the exact body it expects.
3. `ask` approval: kind "approval", action `ad_spend`, with a summary naming the daily budget, the
   duration and the total. Nothing is spent by asking.
4. Only once the owner approves: `POST $NOBOGENT_APP_URL/api/meta-ads/launch-campaign` with
   `Authorization: Bearer $SUPABASE_USER_JWT`.
5. Prove it: read `agent_ad_campaigns` for the new row and quote its `status` and `fb_campaign_id`.

**Don't:** call `launchCampaignAsAgent()` directly. It bypasses the approval gate that the route
enforces.

---

## 4. Send a WhatsApp broadcast

**Measured: 19–27 steps → one command to prepare.** Preparing is arithmetic and pre-flight checks; the
decision to send is a human's.

**A. Prepare it — always start here.**

```
npx tsx /home/user/repo/scripts/prepare-broadcast.ts \
  --audience '{"stages":["New"],"tags":["diwali"]}' \
  --title "Diwali offer" --template "<template name>" \
  --out /home/user/ws/out/broadcast-plan.json
```

It prints and writes a plan with **the recipient count from the same resolver the launch uses** (so the
number is the number of people who would actually be messaged, not an estimate), what is being skipped
and why (duplicates, no phone, opted out, WhatsApp off), a sample of who is in it, the approved templates,
and any **blockers** — WhatsApp disconnected, template not approved, audience reaches nobody. It counts
through the app's own preview endpoint; do not re-derive the audience with your own filter, because a
second copy of those rules is a bug this codebase already paid for.

**B. Then report, and wait.** Put the count and the template in front of the owner and `ask` for approval
(action `whatsapp_broadcast`, naming the recipient count). Nothing has been sent at this point and
`"sent": false` in the plan says so.

**C. Only after approval:** `POST $NOBOGENT_APP_URL/api/whatsapp/broadcasts` with the Bearer token to
create it, then `POST /api/whatsapp/broadcasts/actions` with `{ broadcastId, action }` to drive it. Read
the route for the exact action names.

**D. Prove it:** read the broadcast row's `status` and its recipient counts. "Launched" without a
recipient count read back is not proof.

**When a campaign finished with a big red failure count, answer it in ONE step.** Do not ask the
owner to check Meta, and do not page through recipients — PostgREST cannot group, so the reasons look
scattered until you read them together:

```
GET $NOBOGENT_APP_URL/api/agent/broadcasts            (Bearer token; ?id=<uuid> for one campaign)
-> { "broadcasts": [ { "delivered": 443, "failed": 1004,
                       "why": "443 of 1,448 delivered; 1,004 were refused by Meta — 523 × marketing
                               frequency cap, 155 × unreachable, 8 × held in a Meta experiment …",
                       "failures": [ { "code": "131049", "count": 523 } ] } ] }
```

Give the owner `why` in their language, and act on the code that dominates:

- **131049 — marketing frequency cap.** Meta declines marketing templates to somebody who has had a lot
  of them recently. It is per-recipient, nothing is wrong with the campaign, and **nobody needs
  contacting**; the same audience can be tried again in a few days, or sent something they reply to.
  Measured 28–30 Nov: this was 523 of 1,004 "failures" on one campaign, and 562 of 587 on another.
- **131026 — unreachable number.** That lead is most likely not on WhatsApp at all.
- **130472 — held in a Meta experiment.** Nothing on this side can change it.
- **131042 — the WhatsApp account** (payment or eligibility). Every further send is refused too; that is
  the one case where the owner has to fix something at Meta, and you say so plainly.

**One call answers the codes — do not write five scripts to re-derive them.** The route has already
counted every code exactly. The ONE extra query worth making is the overlap: how many of this audience also
received a marketing template from you in the last few days. Measured 1 Dec, that query produced the
sentence that actually mattered — *1,319 of the last campaign's 1,419 people had been sent marketing three
times in four days, which is exactly what trips Meta's cap*. Reporting the codes without it leaves the
owner thinking the product is broken when the cadence is what needs changing.

Never report a failure total without its causes: "1,004 failed" is the sentence that produced the same
support question three days running.

**Don't:** send per-recipient with a loop. The broadcast worker exists and is idempotent; a hand-rolled
loop double-sends on retry.

---

## 5. Change one part of a live page

**Measured: 23–25 steps.** The old failure was regenerating the whole page to change a phone number.

1. Find the page (slug/status) and read its **sections**, not its HTML.
2. Change only the section named. Use `repo/app/api/landing-page/edit/route.ts`, which is built for
   section-level edits.
3. Prove it: fetch the live URL and show the changed line **and** confirm the hero/other sections are
   byte-identical to before.

**Don't:** regenerate the page. That re-picks the hero image and changes things nobody asked about.

---

## 6. Set up, or change, a recurring job

**"Make me a creative every morning at 9", "send me a report every Monday".** The app has a scheduler and a
cron already — `business_routines` plus `app/api/cron/routine-runner`, which fires every ten minutes and
produces the work with a deterministic pipeline (no model in the loop, so it costs credits but almost no
tokens). Your job is to write the row correctly, not to run the work.

1. Read what exists first: `GET $NOBOGENT_APP_URL/api/agent/routines` with the Bearer token. One routine
   per account — if there is one, saying "change it to 8" means updating it, not adding a second.
2. `ask` approval: kind `approval`, action **`create_routine`**, and in the summary name the hour, the
   cadence and the daily credit ceiling. A schedule spends every time it fires with nobody watching, which
   is why it needs its own approval — and it is one-shot, so a second change needs a second approval.
3. Create it:

```
curl -sS -X POST "$NOBOGENT_APP_URL/api/agent/routines" \
  -H "Authorization: Bearer $SUPABASE_USER_JWT" -H "Content-Type: application/json" \
  -d '{"name":"Daily creative","cadence":"daily","run_at_hour":9,
       "intent":"Make one strong creative each morning for the current offer.","dailyCreditCap":200}'
```

   `cadence` is `daily` / `weekly` / `monthly`; `run_at_hour` is 0–23 in the account's **own** timezone;
   a non-integer or out-of-range hour is a 400 rather than a quiet default, because a job at the wrong hour
   is invisible for a week. The route returns `nextRunAt` — that is the wall-clock slot, not "in 24 hours".
4. Prove it: read the row back and quote `run_at_hour`, `cadence`, `enabled` and `next_run_at` to the owner.
   **Do not** say the creative will arrive until the schedule exists; the first creative appears when the
   cron fires, and the run lands in `routine_runs` with its status.

**Don't** try to hold a schedule inside a conversation, a cron entry of your own, or a sandbox process. The
sandbox is destroyed between turns, and a `sleep` loop is not a scheduler — this table is.

---

## 7. Change a routine's schedule

Same endpoint as above: read it, `ask` for `create_routine`, POST the new hour or cadence. If there is no
routine, that is the finding — do not create one to satisfy "change".

**Don't:** update the row directly with a PATCH to `business_routines`. That skips the approval and the
`next_run_at` recalculation, so the change silently does not take effect until tomorrow.

---

## 8. Turn a spreadsheet into leads or an audience

**Measured: 16 steps.**

1. Find the file: an `assets` row, or a file already in `scratch/`. If there is no file, **stop** — say
   exactly where you looked.
2. Parse it in the sandbox (`python3 -c` with openpyxl, or unpivot a CSV) and **report the column
   mapping you inferred** before writing anything.
3. Insert through the app's lead-import path so dedupe and tagging apply — read
   `repo/lib/agent/tools/leads-import.ts` for the function.
4. Prove it: count the rows you created and confirm no duplicate phones were created.

**Don't:** write rows straight into `leads` with your own SQL insert; that skips phone normalisation
and creates the duplicates the account then has to clean up.

---

## 9. Build or publish a landing page

**Measured: 23 steps → one command for the page, your judgement for the words.** A page is a hero, some
bullets, a call to action and a phone number; the templating is not the work, the copy is.

**A. Build it — this is the default, not a suggestion.**

```
npx tsx /home/user/repo/scripts/make-landing-page.ts \
  --out /home/user/ws/out/diwali-page.html \
  --business "GNR Homes" --headline "Diwali Offer" \
  --subheadline "Plots at Sector 82" \
  --bullet "Ready to move" --bullet "RERA approved" --bullet "Flexible payment plan" \
  --cta "Book a site visit" --phone "+919999999999" \
  --color "<brand kit brandColor>" --logo "<brand kit logoUrl>"
```

**Do not hand-write the HTML.** Measured twice: an agent that composed the page itself from scratch spent
23 steps and produced something the script would have produced in one — the templating is not the work.
Write by hand only when the ask is genuinely not a hero-plus-bullets-plus-CTA page.

Self-contained HTML with inline CSS and no external requests except the logo, so it cannot 404 on a
missing stylesheet. Take `--headline`, prices and the business name from `properties` and the brand kit
(see recipe 1); a page with invented prices is worse than no page. **An empty brand kit and a missing
offer are normal** — no logo, no colour and no price on file means you pass a neutral colour, skip
`--logo`, and say so in your reply. That is a fact about the account, not a reason not to build.

**B. Review the wording.** That is the only part the script cannot judge. If a reference URL was given,
fetch it for its tokens and voice — do not design from the URL's title.

**C. Publish the page you built** — `mode: "html"` stores it **verbatim**, charges **no credit** and
rewrites **nothing**:

```
node -e "const fs=require('fs');process.stdout.write(JSON.stringify({mode:'html',title:'Diwali offer',html:fs.readFileSync('/home/user/ws/out/diwali-page.html','utf8')}))" > /home/user/ws/out/publish.json
curl -sS -X POST "$NOBOGENT_APP_URL/api/landing-page/generate" \
  -H "Authorization: Bearer $SUPABASE_USER_JWT" -H "Content-Type: application/json" \
  --data @/home/user/ws/out/publish.json
```

It returns `{ success, publicUrl, slug, creditsCharged: 0 }`. Reusing the same `slug` updates that page
instead of making a new one.

**Do not use `mode: "generate"` for a page you already built.** It hands the copy to a model, which
invents testimonial names, statistics and FAQs, and it costs a credit — measured, an agent correctly
refused to do this and the job stalled instead of shipping. Use it only when the owner wants the model to
write the page from scratch.

**D. Prove it:** `curl` the `publicUrl` and confirm it returns 200 with the headline text actually present
in the response.

---

## 10. Read an attached file — a chat export, a spreadsheet, a PDF

**The file is already on disk.** Anything the owner attached arrives in `scratch/attachments/`, downloaded
before your first step, and the prompt names it. Do not fetch the URL in the message and do not ask them to
paste the contents — the file is the bigger truth, and the inline preview in the message is capped.

**A handful of messages? Just read it.** Measured on exactly that: eleven chat messages, read them and
answer — 2 steps, one `read`. Do not run a script to save yourself a read you were going to do anyway.

**A real export? Use the script.** A month in a broker group is hundreds of messages, and that is where
eyeballing fails:

```
npx tsx /home/user/repo/scripts/categorise-property-chat.ts \
  --file /home/user/ws/scratch/attachments/property-group.txt \
  --out /home/user/ws/out/properties.json \
  --csv /home/user/ws/out/properties.csv
```

That one is for **WhatsApp group exports** — "categorise the properties in my broker groups". It splits the
messages, pulls out locality, type, size, price and rent, normalises `45 lakh` / `4.5L` / `45,00,000` to the
same number, groups by locality + type + price band, and **flags the same property posted by several
brokers** — which is the answer to the question people actually ask. Rentals are kept out of the sale
bands. It also returns every message it could not classify, with the reason, so nothing disappears silently.

For anything else: `read` it if it is text, and `run` a parser if it is not (a `.xlsx` is a zip — use
`python3 -c` with openpyxl; a PDF needs a text extraction step). Then report **what is actually in the file
before you act on it**, especially if it does not contain what the person assumed.

**Don't** answer from the first screenful of a long file. A month of chat messages truncated to two thousand
characters looks like a complete answer and is a wrong one.

**If there is no file** — no `scratch/attachments/` and no file path in the message — say exactly where you
looked and ask for the export. Do not invent the contents of a file you were told about but never received.

---

## 11. Send one WhatsApp template, with an image, to one number

**"Send this picture with the <name> template to my number for testing."** Two calls, both with the Bearer
token. There is no template table in the database: templates live in Meta and are listed by the app.

**A. Find the template.** Do not guess a name, and do not infer one from an old broadcast row (a broadcast's
`template_name` records a past send; it is not proof the template is still approved):

```
curl -sS "$NOBOGENT_APP_URL/api/whatsapp/templates?limit=100" \
  -H "Authorization: Bearer $SUPABASE_USER_JWT"
```

Pick the one whose name and status match what was asked ("latest approved 1st dec webinar" -> a name
containing `1st_dec` or `webinar`, with `status: APPROVED`). If several match, say which you chose and why.
If none match, that is the answer: do not send a near-miss template to a real phone.

**B. Ask, then send.** One template to one number is still a message to a real phone, so it needs approval
(kind `approval`, action `whatsapp_broadcast`, summary naming the template AND the number):

```
curl -sS -X POST "$NOBOGENT_APP_URL/api/whatsapp/test-send" \
  -H "Authorization: Bearer $SUPABASE_USER_JWT" -H "Content-Type: application/json" \
  -d '{"recipient":"8288835235","templateName":"<exact name>","language":"en","headerMediaUrl":"<image url>"}'
```

- `headerMediaUrl` is required when the template's header is IMAGE, VIDEO or DOCUMENT. The route reads the
  template definition from Meta and refuses without it. Pass the attachment's URL unchanged.
- `recipient` may be 10 digits (it gets the `91` country code) or full international.
- It returns `{ success, messageId, debug }`. Meta's own errors come back as `{ error, details }` - quote the
  message instead of paraphrasing it.

**C. Prove it.** `messageId` means Meta accepted the message, and the send is recorded in
`whatsapp_messages` for that chat. Quote the id. "Sent" without a `messageId` is not proof.

**Don't** try to reach Meta directly: the sandbox holds no WhatsApp token, by design. If a WhatsApp route
answers 401, that action's door has not been opened - say which route and stop, rather than spending your
budget looking for another way in. That is exactly what happened on a live request before this recipe
existed: templates and test-send were cookie-only, the agent correctly refused to guess, and burned its
budget probing for a door.

## 12. Analyse how the ad campaigns are performing, and what to change

**No Meta connection means no campaign data — say it in one line and stop.** If `profiles.ad_account_id` or
`facebook_token` is empty, there is nothing to analyse: do not read the performance loader, the recipes or the
schema looking for another door. One sentence naming what to connect is the honest answer, and it is the one
the owner can act on.

**"How are my Meta campaigns doing? Which are working, which are wasting money, what would you change?"**
This is a promoted button on the welcome screen, so it is asked constantly. It has ONE right door.

**Do not start with the Meta API.** The app already reads the whole account's paid performance in two
Meta calls: `loadAccountPerformance(supabase, userId, { datePreset: 'last_30d' })` from
`repo/lib/ads/account-performance.ts`. It returns spend, results, cost per result, the previous window
for comparison, and per-argument verdicts. It never throws — if Meta is down it says so, and you report
that rather than a made-up number.

```
import { createClient } from '@supabase/supabase-js'
import { loadAccountPerformance } from '@/lib/ads/account-performance'

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_USER_JWT}` } },
  auth: { persistSession: false },
})
const perf = await loadAccountPerformance(db, process.env.NOBOGENT_USER_ID!, { datePreset: 'last_30d' })
console.log(JSON.stringify(perf, null, 2))
```

Then, for ONE campaign that needs a closer look, `createMetaGraphTools` from
`repo/lib/agent/mcp/meta-graph.ts` gives you `meta_graph_insights` (spend/results by day or by age) and
`meta_graph_list` (campaigns, adsets, ads). Use it for the second question, never for the first.

**The answer must contain, per campaign:** spend, results, cost per result, and a verdict — keep, cut, or
fix. Then at most six numbered changes, each naming the campaign and the number that justifies it. Say
what you did NOT change and why it needs approval. Money changes are an approval; the rest you may do.

**Budget yourself: this is a report, not a research project.** Read `map/lib.md` once, run ONE script,
then answer. Measured: on 1 Dec this question took **101 tool calls and 917 seconds** and found the right
function at call 50, because the agent hand-rolled Meta queries first and then wrote twelve more scripts
refining them. The owner was staring at a spinner the whole time. If you are past ~20 calls on this,
you are doing it wrong — stop and answer with what you have, saying what you could not see.

**Never invent a campaign name, a spend figure or a lead count.** Every number in this answer is read
from Meta or from the CRM, and a number you cannot point at a row for is worse than no answer.

## 13. The whole business, in one picture

**"Give me the full picture — leads, calls, campaigns, ad spend, anything stuck. What needs my attention first?"**
Another promoted button. The app computes this every morning for the daily brief, so all of it already
exists — do not rebuild it from raw tables.

```
import { createClient } from '@supabase/supabase-js'
import { gatherDayMetrics } from '@/lib/agent/ceo-metrics'
import { analyseDay, renderReport } from '@/lib/agent/ceo-findings'

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_USER_JWT}` } },
  auth: { persistSession: false },
})
const metrics = await gatherDayMetrics(db, process.env.NOBOGENT_USER_ID!, {})
const findings = analyseDay(metrics)
console.log(renderReport(metrics, findings, { limit: 12 }))
```

`gatherDayMetrics` already covers leads in, contacted, calls placed and connected, campaigns and spend,
credit runway and what is stuck. `analyseDay` turns that into ranked findings, and `renderReport` writes
them in plain English. **One script, three calls, and the answer is already in the owner's words.**

Then answer: the three numbers that changed most, the one thing that needs them today, and what you would
do about it. Do not paste the report — summarise it and offer the detail.

## 14. How each person on the team is performing

**"For each team member: leads assigned, actually contacted, moved forward, closed — and who is sitting on
leads?"** The roster and the definition of "contacted" both already exist; use them rather than inventing
your own bar, or two reports will disagree.

**COUNT. DO NOT FETCH ROWS.** This is the whole recipe. Measured on 1 Dec: this account has **5 people
and 1,679 leads**. Four counts per person is **20 numbers**, and a count is a `HEAD` with
`Prefer: count=exact` — no rows travel, and it takes milliseconds:

```
import { createClient } from '@supabase/supabase-js'
import { loadTeam } from '@/lib/agent/ceo-fix'

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_USER_JWT}` } },
  auth: { persistSession: false },
})
const uid = process.env.NOBOGENT_USER_ID!

/** A COUNT: returns a number, fetches no rows. */
async function count(extra: string): Promise<number> {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/leads?select=id&user_id=eq.${uid}${extra}`, {
    method: 'HEAD',
    headers: {
      apikey: process.env.SUPABASE_ANON_KEY!,
      Authorization: `Bearer ${process.env.SUPABASE_USER_JWT}`,
      Prefer: 'count=exact',
    },
  })
  return Number((r.headers.get('content-range') || '0-0/0').split('/')[1] || 0)
}

for (const person of await loadTeam(db, uid)) {
  const assigned = await count(`&assigned_to=eq.${person.id}`)
  const dialled = await count(`&assigned_to=eq.${person.id}&voice_call_status=not.is.null`)
  const fresh = await count(`&assigned_to=eq.${person.id}&pipeline_stage=in.("New Lead","New")`)
  const moved = await count(`&assigned_to=eq.${person.id}&pipeline_stage=in.("Visit Done","Revisit Done","Meeting Done","Negotiation","Deal/Token","Appointment Booked")`)
  console.log(`${person.name}\t${assigned}\t${dialled}\t${fresh}\t${moved}`)
}
```

Five people, twenty counts, one script. If you find yourself writing a `select()` that returns rows, or
paging, or touching `lead_history`, stop — you have taken the road that produced **no answer at all** on a
live run.

**When you answer:** one line per person, worst first, and name the person who needs attention with the
number that justifies it. "Rohit has 41 leads and has contacted 3" is the sentence. Two people only? Say
so in two lines, not a table.

**THREE THINGS THAT HAVE ALREADY KILLED THIS REPORT — do not repeat them**

*The account is bigger than your CRM.* Measured 1 Dec: a super-admin login sees **34,716 lead rows and
~118,000 history rows** across every client on the platform, while that login's own book is **1,679**.
Filter by `user_id` before counting anything, and when a total looks implausibly large, say which scope
you are quoting instead of reporting the platform's number as the owner's business.

*A row-by-row scan cannot finish.* The measured failure: the agent said "34.7k leads and 118k history
rows — I'll page through both", and **ran out of time with no answer at all** — the single failure an
owner notices most. It was paging the PLATFORM table for a question about five people.

*One mass send makes everybody look busy.* A broadcast to the whole book ("1st_dec_webinar", 30 Nov)
writes a touch against every lead it reached, so "recently contacted" means "was on a list", not "a
person spoke to them". Exclude the bulk send by template name or timestamp before judging who is sitting
on leads, and say that you excluded it.

## 15. The leads most likely to close

**"Go through the CRM and tell me who to contact first, and why, with evidence."**
The qualification answers and the score are already on the lead, in `custom_fields` — which is TEXT
holding JSON, never an object. Read it with the app's own reader.

```
import { createClient } from '@supabase/supabase-js'
import { readJsonObject } from '@/lib/flows/json-column'

const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_ANON_KEY!, {
  global: { headers: { Authorization: `Bearer ${process.env.SUPABASE_USER_JWT}` } },
  auth: { persistSession: false },
})
const { data } = await db
  .from('leads')
  .select('id, name, phone, pipeline_stage, status, next_followup, created_at, custom_fields')
  .eq('user_id', process.env.NOBOGENT_USER_ID!)
  .not('pipeline_stage', 'in', '("Lost/NI","Already Purchased","Dealer","Different Requirement")')
  .order('created_at', { ascending: false })
  .limit(400)

for (const row of data ?? []) {
  const cf = readJsonObject(row.custom_fields)
  const score = Number(cf.lead_score ?? 0)
  const tier = String(cf.lead_tier ?? '')
  const qualified = cf.qualification_completed === true || cf.is_qualified === true
  if (score || tier || qualified) console.log(JSON.stringify({ name: row.name, stage: row.pipeline_stage, score, tier, qualified, next: row.next_followup }))
}
```

Rank by the score the app already assigned, then by how recently they engaged, then by whether a next
action is already overdue. **Every "why" you give must be a fact from that row** — a budget band, a
configuration, a booked visit, a call that connected for 134 seconds. "Engaged recently" is not evidence.

Give the top five, one line each: name, stage, the evidence, and the action. Then offer to reassign or
schedule the follow-ups in the same breath — that is the part that converts.

## 16. Make a video

**The Creation tab's pipeline is already open to you, but the RENDER needs an approval first.** It is the
same pipeline the owner uses in the Creation tab, which means the same models: **Grok Imagine 1.5 for the
clips, Gemini TTS Flash for the voiceover, Suno for the music bed**. They run on our keys, on the server —
which is why you cannot call the models yourself and do not need to.

Both endpoints accept your account token directly — no cookie, no session:

```
POST $NOBOGENT_APP_URL/api/video/script          (OPEN - no approval)
  Authorization: Bearer $SUPABASE_USER_JWT
  { "concept": "<the brief in the owner's words>", "userInstructions": "<same>",
    "duration": 30, "language": "hinglish" }
-> { "script": { "dialogue": "...", "scenes": [ ... ], "visuals": ... } }
```

**Then ask before you render — `ask` with kind "approval" and action `create_asset`.** A video costs real
money per second of Grok clip plus the voiceover, so `/api/video/generate` refuses with
`approvalRequired: true` until the owner says yes. That refusal is not an error to work around: report the
cost and stop. On the next turn the grant appears under "APPROVED" and you may render.

```
POST $NOBOGENT_APP_URL/api/video/generate        (GATED - needs the approval above)
  Authorization: Bearer $SUPABASE_USER_JWT
  { "presenterType": "none", "script": <the script object from step 1>,
    "duration": 30, "language": "hinglish" }
-> { "success": true, "assetId": "...", "taskIds": ["..."],
     "message": "1-clip Grok Imagine 1.5 Voiceover video generation started." }
```

- `presenterType`: `"none"` for narration over b-roll (default), `"avatar"` only if the owner asked for
  their own avatar to speak.
- `language` is what the voice SPEAKS: `hinglish` (default), `english_in`, `hindi`.
- It returns **task ids, not a file** — the render is queued, lands in Assets when it finishes, and the
  owner is notified. Say it is rendering, give the task count, and **do not re-render the same brief while
  it is billing**. Tell them where it will appear rather than pretending you have an mp4.
- **The render spends the approval.** One "yes" buys one render: the moment it starts, the grant is marked
  used and a second POST is refused. Check the script's dialogue and scenes BEFORE you spend it, because a
  re-render needs a fresh approval — and if a render fails at the vendor, say what failed instead of
  quietly re-posting the same thing.
- `propertyId` picks a catalogue item to feature. **Always pass it when the video is about one of
  their projects** — it is what makes the footage their building instead of a generic dusk shot.
- `images` (up to 4, public https) OVERRIDES the rest, in this precedence: `images` in your request →
  `script.refImages` → `property.images` because of `propertyId`. **Put the logo URL first**, then the
  property photos. Measured 1 Dec: a render with neither `propertyId` nor `images` produced a pleasant but
  anonymous Diwali reel with no building and no brand mark, which is not a creative for a real-estate
  client — and there was no error to tell you, because nothing was wrong, you had simply passed nothing.

**The logo is NOT composited by this pipeline, and you have to work around it.** The route injects the
brand's own rules into every prompt, and those rules say *"leave clean, uncluttered space where the brand
logo belongs; never invent or redraw the logo"* — so the render deliberately reserves a space for a mark
and then nothing fills it. The only way to get the logo on screen today is to hand it in as a reference
image (`images[0]`). Do that, then `see` a frame and check the mark actually landed; if the model mangled
it, say so plainly and offer the still-image route (`/api/agent/image`), which carries the real logo
properly.

**Then verify what you can verify:** read `video_tasks` over PostgREST and report the real status. A
"rendering" task you never checked again is how someone waits all evening.

**MEASURED, 1 Dec — what the path costs when done right:** `/api/video/script` returned a real Hinglish
script in **23 seconds**; the render POST returned `Grok Imagine 1.5 voiceover started` with a task id in
**14 seconds**. Both on a bearer token with no cookie. By contrast the first attempt at this job burned
**113 tool calls and 620 seconds and produced nothing at all** — it never found these endpoints and was
still grepping the map for the word "video" when the clock ran out. **Do not go looking for a video tool;
there is no tool. There are these two URLs.** Past ~8 calls with no POST to `/api/video/script`, you are
doing it wrong.

**IF THE ASK IS NOT AN AD.** Motion graphics with no spoken script — a festival bumper, kinetic type, a
chart — is the one case where you build it yourself: HTML, the `hyperframes` CLI or ffmpeg in your
sandbox, verified with `ffprobe` plus a `see` of a pulled frame. A black 0-byte mp4 renders without
error and uploads fine, so a video you have not looked at is a video you do not know exists.

**Deliver the truth, not a promise.** Say the pipeline route, the duration, the spoken language, how many
clip tasks were queued, and where it will appear. If a step failed, lead with that and the status code.

---

## 17. Build an automation that runs by itself

**What an owner means by "automation":** when X happens, do this now, do that ten minutes later, then do
something else in three days — without anybody remembering. Measured 1 Dec, this is what it takes.

**A. Pick a trigger that actually fires.** These are real events, wired to the engine:

| Trigger | Fires when |
|---|---|
| `trigger_whatsapp_inbound` | a customer messages the WhatsApp number |
| `trigger_whatsapp_ctwa` | somebody arrives from a click-to-WhatsApp ad |
| `trigger_whatsapp_template_button` | they tap a button on a template |
| `trigger_booking_created` | an appointment is booked |
| `trigger_crm_lead` | **a new lead arrives** — landing-page form, portal/partner webhook, or Meta lead ads |

Anything else in the builder is a node the engine does not run; the flow will look healthy and do nothing.
Bulk CSV imports deliberately do **not** fire `trigger_crm_lead`: a 16,000-row import that did would start
sixteen thousand sequences at once.

**Scope it to one campaign when the owner says "from my Diwali campaign".** Put the campaign in the trigger:

```json
"trigger": { "type": "trigger_crm_lead", "campaignId": "<ad campaign id, or the lead source label>" }
```

The match is exact against the lead's `campaign_id` **or** its `source` label ("Housing.com",
"Landing Page - diwali-webinar", "Facebook Ads"). Leave `campaignId` out and it fires for every new lead —
say that out loud rather than letting them assume otherwise.

**B. Write the steps as nodes, with waits in minutes.** The scheduler honours minutes and days; the old
inline runner capped a delay at ten seconds, so "call them in 2 hours" was impossible there and is normal
here.

```json
{ "nodes": [
  { "type": "whatsappTemplateNode", "data": { "templateName": "diwali_offer" } },
  { "type": "delayNode",            "data": { "minutes": 10 } },
  { "type": "aiCallNode",           "data": { "script": "Ask whether they have visited the project..." } },
  { "type": "delayNode",            "data": { "minutes": 4320 } },
  { "type": "whatsappTemplateNode", "data": { "templateName": "site_visit" } }
] }
```

Steps the engine really executes: `whatsappTemplateNode`, `whatsappMessageNode`, `action_whatsapp_interactive`,
`action_whatsapp_questions`, `aiAgentNode`, `aiCallNode`, `delayNode`, `action_condition`, `action_split_traffic`,
`tagNode`, `crmStageNode`, `action_update_field`, `action_assign_agent`, `emailNode`, `notifyNode`,
`customApiNode`, `custom_webhook`, `action_add_note`. A delay lands the following step at 2am if you let it;
quiet hours push it to a legal hour, which is why a "3 days later" step can arrive at 4,330 minutes instead
of 4,320.

**C. Ask for ONE approval, naming the automation.** This is the step that decides whether it runs or waits:

```
ask -> kind "approval", actionType "create_routine",
       actionId "flow:<automation id>",
       summary naming what will be sent, to whom, and how many steps
```

Without that row, every step lands in the approval queue with the reason attached — *"this automation has not
been approved by the owner yet, so each step waits for a person"*. With it, the steps run themselves, subject
to three brakes that are not negotiable:

- **a template step must name a template Meta has APPROVED** — an unapproved name is refused at send time, in
  front of a customer, so the step holds instead;
- **quiet hours** apply to every timed step;
- **the account kill switch** (`flow_settings.auto_send = false`) stops them all, even approved ones.

**D. A missing template is a step, not a full stop — you can submit one yourself.**

Search the account's templates first. If the one they want does not exist, **do not stop and do not invent a
name**: write the copy, submit it, and carry on building the rest of the job.

```
POST $NOBOGENT_APP_URL/api/whatsapp/templates          (your token works here)
Authorization: Bearer $SUPABASE_USER_JWT
{ "name": "daily_report_skyline", "category": "UTILITY",
  "bodyText": "Daily report: {{1}} leads today, {{2}} spent, {{3}} per lead.",
  "headerType": "NONE" }
```

- **Category matters.** A report to the *owner* is `UTILITY`; calling it `MARKETING` gets it rate-limited and
  charged as promotion. Anything with numbers that change daily MUST use `{{1}}`-style variables — a template
  body with yesterday's numbers baked in is wrong by tomorrow.
- **Meta reviews it, not us.** Say plainly: submitted, usually minutes to a few hours, and the automation's
  first steps will hold at the template until it is approved.
- **Then keep going.** Save the automation, schedule what can be scheduled, and put the *one* approval in front
  of the owner covering the whole thing. Stopping at "I cannot find the template" when a submission door exists
  is the failure this paragraph exists to prevent.

**E. Prove it, do not assume it.** Read back what was saved: the trigger, the node types, the wait lengths.
Then say which steps will run themselves and which are waiting on a template, a quiet hour, or the owner.

---

## 18. Send the owner a daily report, on a schedule, to their own WhatsApp

**The ask, in the words it actually arrives in:** *"schedule a per-day report on my registered WhatsApp number
with leads per employee, Meta ad fund deducted, remaining fund, total leads that day, and the per-lead cost —
and count only Facebook Ads, WhatsApp ads, Magicbricks, manual or fresh leads."*

It is four parts: **the numbers, the filter, the schedule, the delivery.** Do all four in one turn.

**A. The numbers — one query each, never a capped page.**

- Per-employee counts: `leads` with `assigned_to`, grouped by person. PostgREST cannot GROUP BY, so count per
  person with `Prefer: count=exact` head-counts — one request per person, and `assigned_to IS NULL` counted
  separately as "unowned".
- The day's total: head-count of `leads` where `created_at` is inside the day. **Count by when the lead
  ARRIVED, not `last_activity_at`** — counting by last touch makes a quiet team look busy.
- Money: the account's own performance loader (`loadAccountPerformance` in
  `repo/lib/ads/account-performance.ts`) gives spend for the period in two Meta calls. Remaining fund comes from
  the ad account's own state (spend cap, amount owed); if there is no cap, **say "no cap set"** rather than
  inventing a balance.
- Per-lead cost: **spend ÷ leads for the same window, same filter.** Two different windows is the classic way to
  produce a number nobody can trust.

**B. The source filter, exactly as asked.**

`Facebook Ads`, `WhatsApp Ad`/`whatsapp_whatsapp_ad`, `Magicbricks`, `Manual`, and fresh leads (no source yet,
or created inside the window). `source` holds these strings but not uniformly, so read the distinct values once
and match case-insensitively. Exclude `CSV Import` **only if the owner said so** — say which you excluded and why,
because a report that silently drops 774 imported leads is worse than no report.

**C. The schedule — one approval, then it runs itself.**

```
POST $NOBOGENT_APP_URL/api/agent/routines         (your token)
{ "title": "Daily report to the owner", "cadence": "daily", "atLocal": "20:30",
  "timezone": "Asia/Kolkata", "prompt": "<the exact report prompt you just ran>" }
```

Then `ask` for approval with actionType `create_routine` and actionId `flow:<routine id>` — a standing
schedule is a standing spend, so it needs one "yes", and after that its steps run themselves (approved
templates only, quiet hours respected, account kill switch respected).

**D. The delivery — this is where most attempts die, so handle it instead of reporting it.**

A scheduled message to the owner's own number is **outside the 24-hour window**, so free text is refused. It
needs a template, which means:

1. **Search first** — an account often already has a utility template that will do.
2. **If none fits, write one and submit it** with `POST /api/whatsapp/templates` (see recipe 17, step D). A
   report is `UTILITY`, and its numbers are `{{1}}`, `{{2}}`, `{{3}}` variables — never baked in.
3. **Tell the owner the truth about timing**: submitted, pending Meta's review, and the first few days may fall
   back to email or a chat message until it clears.
4. Meanwhile deliver the same report by the route that works today — email through the app's own sender — so
   nobody waits on Meta to be told how their day went.

**E. What makes this succeed or fail.** The numbers are arithmetic; the failure mode is the *last mile*. A report
that says "I could not do this because there is no approved template" when a submission door exists is the exact
behaviour this recipe replaces.

**Don't:** count by last touch; mix windows in the per-lead cost; invent a remaining fund; bake daily numbers into
a template body; or stop because a template needs submitting.
