/**
 * No path may be a more expensive agent than another, and no query may read across tenants.
 *
 * TWO MEASURED FAULTS THIS PINS
 *
 * 1. THE FALLBACK ROUTE WAS THE ONLY PLACE THAT PAID FOR EVERY SCHEMA.
 *    `/api/agent/v2/runs/stream` has always sent a hot subset plus `find_tools`/`call_tool`, because
 *    discovery was applied in the runner and nowhere else. `/api/agent/v2/chat` — the path a turn
 *    falls back to — sent ALL 36–114 tools with their full JSON schemas (~8–40k tokens) on EVERY
 *    step. So the same product behaved like two different agents depending on which path a turn
 *    took, and one of them was an order of magnitude more expensive per step.
 *
 * 2. TWO TENANTS WERE JOINED BY A PHONE NUMBER.
 *    The WhatsApp inbound handler's phone fallback carried no `user_id` filter, so a message arriving
 *    on one business's number could adopt a lead belonging to ANOTHER business and then apply
 *    assignment, source, campaign_id and meta_ad_origin updates to it. Separately, the campaign-leads
 *    panel filtered on `campaign_id` alone: one Meta campaign held 10 leads under Nobogent and 5 under
 *    a different business, and the panel showed all 15 — which the owner saw as duplicate leads.
 *
 *   npm run verify:surface-parity
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const chat = fs.readFileSync('app/api/agent/v2/chat/route.ts', 'utf8');
const runner = fs.readFileSync('lib/agent/harness/runner.ts', 'utf8');
const webhook = fs.readFileSync('app/api/webhooks/facebook/route.ts', 'utf8');
const panel = fs.readFileSync('components/CampaignLeadsModal.tsx', 'utf8');
const limits = fs.readFileSync('lib/agent/turn-limits.ts', 'utf8');

head('1. Both agent paths present the same lean tool surface');

check(
  'the fallback route uses discovery',
  /buildDiscoverableTools\(/.test(chat),
  'it used to send every schema on every step',
);
check(
  'and the discovery preamble with it',
  /discoveryPromptSection\(\)/.test(chat),
  'a lean surface without the find_tools/call_tool instructions is a broken surface',
);
check(
  'the live runner uses the same discovery',
  /buildDiscoverableTools\(/.test(runner),
);
check(
  'neither path streams the raw catalogue',
  !/tools,\s*\n\s*onStepFinish/.test(chat),
  'the old call passed `tools` straight through',
);
check(
  'the fallback route is bounded by the same turn guard',
  /createTurnGuard\(\)/.test(chat) && /turnGuard\.before\(/.test(chat) && /turnGuard\.after\(/.test(chat),
  'one agent, one set of rules',
);
check(
  'and both report what they actually sent',
  /tool surface: \$\{discovery\.exposed\.length\}/.test(chat) && /TOOL SURFACE/.test(runner),
);

head('2. Both paths stop at the same step ceiling');

check(
  'the legacy turn cap is the shared one (30)',
  /\|\|\s*30\s*\)/.test(limits) && !/\|\|\s*150\s*\)/.test(limits),
);
check(
  'the live route declares its own slice cap and it is not larger',
  (() => {
    const m = fs.readFileSync('app/api/agent/v2/runs/stream/route.ts', 'utf8').match(/TURN_MAX_STEPS\s*=\s*(\d+)/);
    return !!m && Number(m[1]) <= 30;
  })(),
);

head('3. Leads are never matched across tenants');

check(
  'the WhatsApp phone fallback is scoped to the account',
  (() => {
    const marker = webhook.indexOf('FALLBACK WITHIN THE ACCOUNT');
    if (marker < 0) return false;
    const scoped = webhook.indexOf(".eq('user_id', ownerUserId)", marker);
    const lookup = webhook.indexOf(".ilike('phone'", marker);
    return scoped > marker && lookup > scoped;
  })(),
  'it was labelled "across all leads" and did exactly that',
);
check(
  'the prefill-phone lookup is scoped too',
  (() => {
    const i = webhook.indexOf("if (!latestLead && prefillData.extractedPhone)");
    if (i < 0) return false;
    const block = webhook.slice(i, i + 900);
    return /\.eq\('user_id', ownerUserId\)/.test(block);
  })(),
);
check(
  'no phone lookup in the inbound handler is left unscoped',
  (() => {
    const phoneLookups = [...webhook.matchAll(/\.ilike\('phone', `%\$\{[^}]+\}`\)/g)];
    return phoneLookups.every((m) => {
      const window = webhook.slice(Math.max(0, (m.index ?? 0) - 700), m.index ?? 0);
      return /ownerUserId|effectiveTargetUserId|user_id/.test(window);
    });
  })(),
  'every phone match carries a tenant filter',
);

head('4. The campaign leads panel counts one account, not the platform');

check(
  'the panel scopes its main query by tenant',
  /const scopeUserId = targetUserId/.test(panel) && /query\.eq\('user_id', scopeUserId\)/.test(panel),
  'it filtered on campaign_id alone and showed 15 where the account had 10',
);
check(
  'the fallback query is scoped by the same tenant',
  /fallbackQuery\.eq\('user_id', scopeUserId\)/.test(panel),
  'a fallback that searches every account reintroduces the leak',
);
check(
  'the duplicate this produced is described where it happened',
  /the same person appeared TWICE/.test(panel),
);

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
