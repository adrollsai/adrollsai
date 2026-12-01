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

Have these open in tabs, already loaded:

1. The chat, signed in, empty session.
2. The poster the agent made (`/image/a-festive-diwali-greeting-card-for-this/4x5-2e3d11a5.png` on the R2
   host) — your proof if a live creative step stalls.
3. The reel (`generated/<user>/stitched_1796112393704.mp4`) — 26 s, 720×1280, the real logo on it.
4. The WhatsApp campaigns screen, so "why did 1,004 fail" has somewhere to point.

---

## 1. The run of show

### Segment A — "it reads my actual business" (20–40 s)

Type:

> What business am I looking at, and how many leads do I have?

**Expected:** 10–25 tool calls, 30–90 s. It opens the account, names the business in their own words rather
than guessing the vertical, and gives a real count.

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

### Segment C — "how are the campaigns doing" (2–4 min)

Type:

> How are the ad campaigns performing, and what would you change?

**Expected:** 26 tool calls, ~200 s (measured). It uses the app's own performance loader rather than paging
raw rows, and ends with a change it would make, not a data dump.

**If you are short on time:** skip it. Never start this segment with two minutes left.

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
