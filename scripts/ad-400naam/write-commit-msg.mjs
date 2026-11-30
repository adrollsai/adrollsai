import fs from 'node:fs';

const msg = `Video and images ask before they spend, and 4:5 is a real ratio now

Two films were built in this repo and both were rejected, having spent 1,784 vendor credits.
None of the failures were model quality. Every one was a decision made too late or never asked.

Images: 4:5 replaces 3:4 in the creation tab and everywhere else, because 4:5 is what the feed
actually fills. The image model carries no 4:5 enum, so EVERY ratio now goes to the provider as
"auto" with the ratio stated in words inside the prompt. The old workaround asked for 3:4 and
expected a later crop; nothing ever cropped, so every 4:5 creative shipped narrower than the
placement it was bought for. lib/agent/media-ratios.ts owns that rule now, so the five call sites
that used to implement it separately cannot drift.

Video: lib/agent/video-plan.ts holds the decisions that cost money - resolution (480p default,
priced from the registry), the lane (a reference must be measured, not described), the conflicts
between a reference and a brief, what a plan will cost including the footage nobody sees, the
line check, and the batch circuit breaker. It reaches the agent as the nobogent-video-gates house
skill, rendered from the same constants.

The dialogue check is the change that would have caught the worst failure: DIALOGUE_MIN_COVERAGE
is 0.4 against an unordered word set, so "The AI that runs your entire real estate business"
passed at 0.82 with "Meet Nobo" missing. verifySpokenLine requires the first and last word and
names the fix.

Attachments are inventoried and cheap: lib/agent/attachment-probe.ts probes in the sandbox, and a
file that cannot be read becomes a row with a REASON rather than a silent skip. The storyboard is
the gate that was missing - a free artefact at the real timings that the owner approves before a
credit is spent, with a fingerprint so an approval cannot authorise a different film.

Gates: verify:video-plan (58) and verify:attachments-storyboard (124), both new. verify:image-skill
re-pinned to the 4:5 contract (115). verify:video-skill, verify:credits, verify:creative-specs,
verify:onboarding and verify:scenarios unchanged and green. tsc exit 0.
`;

fs.writeFileSync(
  'C:/Users/Adrolls/Desktop/nobogent-app/nobogent/.commit-msg-v2.txt',
  msg,
  'utf8',
);
console.log('written, bytes:', Buffer.byteLength(msg));
