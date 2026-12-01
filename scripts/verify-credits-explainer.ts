/**
 * "What do my 5,000 credits actually buy?" — the sentence the customer reads, proven against the table
 * that charges them.
 *
 * WHAT CHANGED AND WHY THIS FILE WAS REWRITTEN
 * --------------------------------------------
 * This gate used to build a v2 agent context (`createAgentContext`) and call the `nobogent_credits_explainer`
 * tool out of it. That whole harness is gone — v2 was replaced by `lib/agent/engine/` — so the gate died on
 * an import of `next/headers` before it checked anything, for as long as v2 has been gone.
 *
 * The claims worth proving did not change, and neither did the place that answers them: the plan table
 * (`lib/automation/credit-tiers.ts`) renders the pricing-card sentences, and the credits explainer the agent
 * calls (`lib/agent/mcp/nobogent_app_mcp.ts`) reads the SAME unit prices from `CREDIT_COSTS`. So this now
 * asserts the sentences and the source of the prices rather than a dead tool's return value.
 *
 * It also guards the two pricing decisions of 1 Dec: no per-message credit, and 4 credits a call minute.
 *
 *   npm run verify:credits-explainer
 */
import fs from 'node:fs';
import {
  CREDIT_TIERS,
  RECOMMENDED_TIER_ID,
  describeTier,
  tierById,
  tierCapacity,
} from '../lib/automation/credit-tiers';
import { CREDIT_COSTS } from '../utils/credits';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
  }
};

const growth = CREDIT_TIERS.find((t) => t.monthlyCredits === 5000)!;
const sentence = describeTier(growth);
const capacity = tierCapacity(growth);

console.log(`\n5,000-credit plan reads:\n  ${sentence}\n`);

check('the 5,000-credit plan exists', Boolean(growth));
check('the sentence is priced in rupees, not paise', /^₹/.test(sentence), sentence.slice(0, 20));
check('it states the credits AND what they buy', /5,000 credits/.test(sentence) && /images/.test(sentence));
check('video is quoted in minutes, not raw seconds', /min of video/.test(sentence), sentence.slice(-60));
check(
  'the numbers in the sentence are the table’s numbers, not a second copy',
  sentence.includes(String(capacity.images)) &&
    sentence.includes(String(capacity.callMinutes)) &&
    sentence.includes(String(capacity.videoSeconds / 60)),
  `${capacity.images} images / ${capacity.videoSeconds / 60} min / ${capacity.callMinutes} min`,
);
check(
  'exactly one plan is recommended, and it is the one the code names',
  CREDIT_TIERS.filter((t) => t.recommended).length === 1 && tierById(RECOMMENDED_TIER_ID)?.recommended === true,
  RECOMMENDED_TIER_ID,
);
check(
  'every plan renders a sentence with all three units',
  CREDIT_TIERS.every((t) => /images/.test(describeTier(t)) && /video/.test(describeTier(t)) && /call minutes/.test(describeTier(t))),
  `${CREDIT_TIERS.length} plans`,
);

// ── the two decisions of 1 Dec ────────────────────────────────────────────────
check(
  'a connected call minute is 4 credits',
  CREDIT_COSTS.VOICE_CALL_MINUTE === 4,
  `${CREDIT_COSTS.VOICE_CALL_MINUTE} credits/minute`,
);
check(
  'so 5,000 credits is 1,250 call minutes',
  capacity.callMinutes === 1250,
  `${capacity.callMinutes}`,
);
check(
  'and no WhatsApp message is sold at a credit price',
  !('WHATSAPP_INBOUND' in CREDIT_COSTS) && !('WHATSAPP_OUTBOUND' in CREDIT_COSTS),
  'the client pays Meta on their own bill',
);

// ── where the agent reads the prices from ─────────────────────────────────────
const mcp = fs.readFileSync('lib/agent/mcp/nobogent_app_mcp.ts', 'utf8');
check(
  'the agent’s credits explainer reads CREDIT_COSTS, so it cannot drift from the ledger',
  /callMinute: CREDIT_COSTS\.VOICE_CALL_MINUTE/.test(mcp) &&
    /image: CREDIT_COSTS\.AI_IMAGE_GENERATION/.test(mcp) &&
    /video15s: CREDIT_COSTS\.AI_VIDEO_15CHUNK|video15s: CREDIT_COSTS\.AI_VIDEO_15SEC_CHUNK/.test(mcp),
);
check(
  'it floors each figure rather than rounding a promise up',
  /Math\.floor\(balance \/ unitPrices\.image\)/.test(mcp) && /Math\.floor\(balance \/ unitPrices\.callMinute\)/.test(mcp),
);
check(
  'an unreadable balance is reported as unknown, never as zero',
  /balanceKnown/.test(mcp) && /do not assume zero/i.test(mcp),
);

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
