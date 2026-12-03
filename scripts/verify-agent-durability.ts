/**
 * verify:agent-durability — the work must survive a recycled sandbox, and "give it now" must be obeyed.
 *
 * Both halves are regressions from a real run (3 Dec, session dc80e6ef): a 28-minute brochure job
 * whose sandbox expired before slice 5, and an owner who said twice "give me the pdf now, no need
 * to review" and never received a file.
 *
 * Run: npm run verify:agent-durability
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildSystemPrompt, wantsImmediateDelivery } from '../lib/agent/engine/prompt';

let failed = 0;
let checked = 0;

function check(label: string, actual: unknown, expected: unknown) {
  checked += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failed += 1;
    console.error(`  FAIL  ${label}\n        expected ${e}\n        actual   ${a}`);
  }
}

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

// ─── 1. "Give it now" is recognised, and only when it is meant ─────────────
console.log('\ndelivery-now detection');
const positives = [
  'please give the pdf now, no need to review',
  'please give me the final pdf, however it is',
  'just give it to me',
  'send it now',
  'no need to check, share what you have',
  'deliver it now',
  "don't wait, send the file",
  'abhi de do',
];
for (const p of positives) check(`recognises: ${p.slice(0, 40)}`, wantsImmediateDelivery(p), true);

const negatives = [
  'create a brochure for my nobogent product in pdf',
  'review the landing page and tell me what to fix',
  'give me three options for the headline',
  'make it better',
  '',
];
for (const n of negatives) check(`ignores: ${(n || '(empty)').slice(0, 40)}`, wantsImmediateDelivery(n), false);

// ─── 2. The prompt carries the rule, and the block only when asked ─────────
console.log('\nprompt');
const plain = buildSystemPrompt({ businessName: 'Test' });
const urgent = buildSystemPrompt({ businessName: 'Test', deliveryNow: true });

check('the standing rule is always present',
  plain.includes('"Give it to me now" IS the instruction'), true);
check('the hard block is absent on a normal turn',
  plain.includes('## DELIVER NOW'), false);
check('the hard block is present when asked',
  urgent.includes('## DELIVER NOW'), true);
check('the block names the forbidden behaviour',
  urgent.includes('No fresh render to fix a margin'), true);
check('the block still asks for one honest caveat',
  urgent.includes('what you would improve next time'), true);

// ─── 3. The snapshot module keeps work and drops the re-provisioned bulk ───
console.log('\nwork snapshot');
const snap = read('lib/agent/engine/work-snapshot.ts');

check('archives the agent home', snap.includes("const HOME = '/home/user'"), true);
check('excludes the app checkout', snap.includes("--exclude='./repo'"), true);
check('excludes the repo symlink', snap.includes("--exclude='./ws/repo'"), true);
check('excludes node_modules', snap.includes("--exclude='*/node_modules'"), true);
check('excludes caches', snap.includes("--exclude='./.cache'") && snap.includes("--exclude='./.npm'"), true);
check('uploads with a presigned PUT from inside the box',
  snap.includes('PutObjectCommand') && snap.includes('getSignedUrl') && snap.includes('curl -sS -X PUT'), true);
check('restores with a presigned GET', snap.includes('GetObjectCommand'), true);
check('a restore only happens once per box', snap.includes('.work-restored'), true);
check('the snapshot is per account', snap.includes('agent3/work/${userId}/latest.tar.gz'), true);
check('a failure cannot break a turn', snap.includes('best-effort') || snap.includes('Best-effort') || snap.includes('best-effort by design'), true);

// ─── 4. The engine actually calls both ────────────────────────────────────
console.log('\nengine wiring');
const session = read('lib/agent/engine/session.ts');

check('the engine imports both halves',
  session.includes("import { restoreAgentWork, snapshotAgentWork } from './work-snapshot'"), true);
check('a snapshot runs at every turn boundary',
  session.includes('await snapshotAgentWork(userId)'), true);
check('the snapshot sits next to the conversation checkpoint',
  session.indexOf('await saveCheckpoint') < session.indexOf('await snapshotAgentWork(userId)'), true);
check('a fresh box restores before the turn runs',
  session.includes('await restoreAgentWork(userId)'), true);
check('the restore is inside the provisioning branch',
  session.indexOf('provisionWorkspace') < session.indexOf('await restoreAgentWork(userId)'), true);
check('the restore happens before the turn starts',
  session.indexOf('await restoreAgentWork(userId)') < session.indexOf('const result = await runEngineTurn'), true);
check('the owner is told when work was restored', session.includes('I restored the work you already had'), true);
check('delivery-now reaches the prompt', session.includes('deliveryNow: wantsImmediateDelivery(prompt)'), true);

// ─── 5. A path is not a delivery, and a replaced box heals itself ─────────
console.log('\ndelivery and recovery');
check('the prompt forbids handing over a workspace path',
  plain.includes('A file in your workspace is not a delivery'), true);
check('the prompt names the publish tool',
  plain.includes('sandbox_publish_artifact'), true);
check('the publish rule survives the deliveryNow block',
  urgent.includes('A file in your workspace is not a delivery'), true);

const sandboxLib = read('lib/agent/sandbox.ts');
check('any box that lacks the work restores it before the command runs',
  sandboxLib.includes('workRestoreChecked') && sandboxLib.includes('restoreIntoBox'), true);
check('the recovery cannot break the command it protects',
  sandboxLib.includes('work restore skipped'), true);

console.log('\nsecond demo voice');
const demoCall = read('app/api/demo/trigger-call/route.ts');
const demoPage = read('app/demo/page.tsx');
check('the demo route accepts an engine', demoCall.includes("engine = 'gemini'"), true);
check('the demo route has the regional closer path',
  demoCall.includes("=== 'sarvam'") && demoCall.includes('triggerSarvamOutboundCall'), true);
check('the demo page sends the chosen voice',
  demoPage.includes("callVoice === 'regional' ? 'sarvam' : 'gemini'"), true);
check('the demo page offers two closers',
  demoPage.includes("title: 'Kabir'") && demoPage.includes("title: 'Kabir · Regional'"), true);
check('neither vendor is named in rendered text',
  />\s*(Sarvam|Gemini)\s*</i.test(demoPage), false);

console.log(`\n${checked - failed}/${checked} checks passed`);
if (failed > 0) {
  console.error(`\n${failed} FAILED — a recycled sandbox or an ignored instruction still loses the job.\n`);
  process.exit(1);
}
console.log('agent durability OK\n');
