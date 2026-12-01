# The live demo — what to say, what to click, and what to do when it breaks

Everything here was measured on production, not estimated. Where a number is missing it is because it has
not been run end to end yet, and that is written down instead of guessed.

---

## 0. Fifteen minutes before the call

```
npm run demo:preflight -- --warm
```

That checks the deployment is READY and is the commit you think it is, that every agent route answers, that
the sandbox tarball is reachable, that the account has credits, that WhatsApp is healthy, that the approval
queue is not holding something old, and that a real turn answers end to end. `--warm` spends one cheap turn
and provisions the sandbox, which removes the 60–90 second cold start from your first live question.

Read the WARN lines rather than the verdict. Two of them matter on a call:

- **"the approval queue has old items"** — a bare "Approve" on a stale creative now *asks* instead of
  publishing, but avoid the moment entirely.
- **"no turns in the last 24h"** — the first turn will be the cold one. Warm it.

Every segment below has been rehearsed on production with these exact words. To re-measure one on demo day:

```
npm run proof:poster                       # the poster, end to end (4–6 min, ~8 credits)
node .tmp-ask.mjs --ask="<the segment's words>" --max-calls=40
```

(`.tmp-ask.mjs` is built by `npx esbuild scripts/probe-ask.ts --bundle --platform=node --format=esm
--packages=external --outfile=.tmp-ask.mjs`, and takes `--expect=` to check the answer says the right thing.)

Have these open in tabs, already loaded:

1. The chat, signed in, empty session.
2. The poster the agent made (`/image/a-festive-diwali-greeting-card-for-this/4x5-2e3d11a5.png` on the R2
   host) — your proof if a live creative step stalls.
3. The reel (`generated/<user>/stitched_1796112393704.mp4`) — 26 s, 720×1280, the real logo on it.
4. The WhatsApp campaigns screen, so "why did 1,004 fail" has somewhere to point.

---

## 1. The run of show

### Segment A — "it reads my actual business" (60–100 s)

Type:

> What business am I looking at, and how many leads do I have?

**Expected:** 12 tool calls, 92 s (measured). It opens the account, names the business in their own words
rather than guessing the vertical, and gives a real count.

**Point at:** that it did not ask permission, did not explain what it *could* do, and did not guess the
industry. This is the difference between a chatbot and an operator.

**If it is slow:** keep talking about what it is doing — "it is reading the account, not a prompt". Do not
type a second message; a second turn queues behind the first.

---

### Segment B — "why did a thousand messages fail?" (1–2 min, the best live moment)

Type:

> Why did my last broadcast fail for a thousand people? Was it something we did?

**Expected:** 11–12 tool calls, 75–135 s (rehearsed twice), and an answer like *"1,419 people, 734 arrived,
685 refused — 441 marketing frequency cap, 230 unreachable, 14 held in a Meta experiment … the same core
audience got three marketing templates in four days, and 1,319 of the last send's 1,419 were in both earlier
ones. That is exactly the sequence that trips Meta's cap."*

**Why this segment:** it is true, it is specific, and it is the question that used to become a support
ticket. Measured on this account: 20 campaigns carried failure counts, every one had `error_code` NULL, and
the reasons were sitting in the rows the whole time. The agent now answers in one step — and the overlap
number is the part a human analyst would take an afternoon to find.

**Point at:** it distinguishes "your account is blocked, fix it at Meta" from "Meta throttled marketing
cadence, and here is the cadence that caused it". A product that cannot tell those apart makes the owner
panic for nothing.

**Do not interrupt it while it computes the overlap** — that second query is where the good sentence comes
from.

---

### Segment C — "how are the campaigns doing" (3–4 min)

Type:

> How are the ad campaigns performing, and what would you change?

**Expected:** 33 tool calls, 224 s (measured). Rehearsed answer, in short: the ₹500/day lead-form campaign is
the cheapest leads they have had at ₹28 each, the paused campaign is actually the best one (₹12,295 for 154
leads and the only one booking appointments), the hiring campaign is ₹556 of spend for ₹0 of pipeline — and
then the thing the numbers hide: 119 of the 132 cheap leads have never been contacted, 61 calls rang out,
and 49 of the last ten days' leads are repeat numbers being paid for twice.

**Point at:** it ends with a decision and a clear "cut this / fix this", and it reads the CRM's call outcomes
rather than only Meta's spend. That is the difference between a dashboard and an operator.

**If you are short on time:** skip it. Never start this segment with three minutes left.

---

### Segment B2 — optional, if the room wants more proof (4–5 min)

> How is each person on my team performing this month?

**Expected:** 33 tool calls, 267 s (measured). It separates human work from machine noise — automatic lead
transfers, Meta-sync reopens and the broadcast to 734 numbers are explicitly excluded — then names who is
actually not calling: one person with 484 leads and 9 touches in November, another whose last touch was
14 November, and zero deals in a won stage anywhere on the book.

**Point at:** "I left out the machine noise so nobody looks busy by accident." That sentence is the product.

---

### Segment D — the creative, already made (30 s of talking, no waiting)

Do **not** render live on the call. Show what it produced earlier and say so plainly:

> "This was made 40 minutes ago by the same agent, from our catalogue — not a template. ₹1.25 Cr and
> Zirakpur are on it because they came out of the catalogue row, not out of my prompt."

Then the poster, then the reel. Both are on screen; nothing can time out.

**Say the honest limitation out loud, it is a selling point:** the reel carries the real logo because the
agent handed the logo in as a reference image; the pipeline itself does not composite a logo, and the agent
was told to check a frame and say so if the mark came out mangled.

---

### Segment E — if there is time and the room is engaged: one live creative

Ask for the smallest creative that still lands: **a poster, not a video.**

> Make a Diwali greeting poster for <their project> — use its real photos from the catalogue, put our logo
> on it, and give me the finished image.

**Expected:** ~30 tool calls, 4–6 min, ~8 credits. That is a long silence for a live room, so either (a) say
up front "this takes about four minutes, I will show you the whole thing", or (b) skip it.

**Never run a video render live.** Measured: two turns, ~7 minutes, ~100 credits, and it lands in Assets
rather than in the chat.

---

## 2. What not to do on the call

- **Do not launch a broadcast.** It messages real customers. The prepare step is safe and impressive on its
  own: `prepare-broadcast` reports the exact recipient count, who is skipped and why, and whether anything
  blocks it — with `"sent": false` in the output.
- **Do not approve a creative** to show the flow. Approving *publishes* to Facebook, Instagram and LinkedIn.
- **Do not type a second message while a turn is running.** It queues; the room reads that as a hang.
- **Do not open the WhatsApp approvals screen** with 20 old creatives in the queue. Clear or ignore it.
- **Do not claim a video render is finished before it is.** Tasks come back as ids, not files.

---

## 3. When it breaks, in the order it actually breaks

| What you see | What it means | What to say, then do |
|---|---|---|
| Nothing streams for 90 s | Sandbox provisioning on a cold account | "It is starting the workspace it works in — a fresh one takes about a minute." Keep talking. It self-heals. |
| `HTTP 401` in the chat | Session expired | Reload, sign in. Have the login already done in a second tab. |
| "Not enough credits" (402) | Balance gone | Switch to the artifacts in tabs 2 and 3 and say the balance story honestly: it checks before it spends, and refuses without generating. |
| A turn ends with no answer | Budget exhausted on a vague ask | "It stopped rather than pretend. Ask it something narrower." Then ask something narrow. |
| A creative comes back wrong | Model output, not a bug | Say what is wrong and ask for the fix — that recovery is a *better* demo than a clean first try, because it is what a real operator does. |
| The reel is silent / has no logo | Known limitation | Say so. The route reserves logo space and does not fill it; the fix is handing the logo in, which the agent is told to do. |

---

## 4. The one-line version to open with

> "This is not a chat window with an assistant in it. It has the account's own login, it reads the real
> catalogue and the real delivery data, and it either finishes the job or tells you why it cannot. Watch it
> answer the question your support inbox has been getting all week."

---

## 6. The demo account

| | |
|---|---|
| **URL** | https://app.pipixel.io |
| **Email** | `demo@nobogent.com` |
| **Password** | `DemoNobogent#2026` |
| **Business** | Skyline Realty Demo — fictional developer, Mohali / Zirakpur / Derabassi |
| **Credits** | 50,000 AI + 5,000 calling |
| **Catalogue** | 6 projects with real facts and generated photographs (Rs 48 L – Rs 2.4 Cr) |
| **CRM** | 12 leads across stages, 2 team members, activity history, one unassigned pile |
| **WhatsApp** | shared platform number attached — nothing sends without your approval |
| **Plan** | enterprise / active until 1 Dec 2027 (activated, not a null-plan account) |
| **Meta** | deliberately NOT connected |

`npm run proof:demo-account` re-seeds it (idempotent, and it never overwrites the photographs), and
`npm run proof:quickstart` rehearses the six welcome cards against it, printing calls, seconds and the first
line of each answer.

### What each card does on THIS account, measured

| Card | Measured | On the demo account |
|---|---|---|
| Team performance | 131 s, 20 calls | Names who is sitting on leads |
| Hot leads | 190 s, 25 calls | Ranks the twelve demo leads with reasons |
| Whole business | 195 s, 22 calls | The full picture, with no ad spend to report |
| Campaign performance | ~142 s | One line: Meta is not connected, here is what to connect |
| WhatsApp broadcast | ~175 s | Prepares a real plan from the demo audience, then waits for approval |
| Meta ad campaign | ~360 s | Same as campaign performance, but slow: it reads the launch path before concluding |

**For a live call, tap Team performance, Hot leads and Whole business.** The two Meta cards are honest but
their answer is "connect your Meta account", which is not the story you are telling. The broadcast card is
safe — it prepares a plan and stops at the approval.

### Things this account is good for showing

- **A creative made from the catalogue.** Ask for a poster for "Skyline Heights, Zirakpur": the price, the
  location and the photograph come out of the catalogue row, not out of the prompt. About 8 credits, 4–6 min.
- **The fact guardrail.** Ask for a poster that states a price it was not given and it refuses to invent one,
  naming the number it could not verify. That guardrail rejected one of my own seed briefs ("three sides
  open"), which is how I know it works.
- **The approval gate.** Every WhatsApp send, ad launch and video render asks first, names the cost, and
  spends one "yes" on one action.
