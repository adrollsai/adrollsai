/**
 * Live proof of the work-snapshot round trip — no LLM, no credits.
 *
 *   1. write a canary file into the agent's own workspace
 *   2. snapshot to R2
 *   3. delete the canary AND the restore marker (simulating a fresh box)
 *   4. restore from R2
 *   5. the canary must be back
 *
 * If step 5 passes, a recycled sandbox costs a restore instead of a rebuild.
 */

import { snapshotAgentWork, restoreAgentWork, hasWorkSnapshot, workSnapshotKey } from '../lib/agent/engine/work-snapshot';
import { createE2BExecutor } from '../lib/agent/engine/e2b-executor';

const USER = 'bc63c065-9bcc-4793-bedc-f0960406425b';
const CANARY = '/home/user/ws/out/durability-canary.txt';
const CONTENT = `canary-${Date.now()}`;

async function main() {
  const box = createE2BExecutor(USER);

  console.log('0. sandbox reachable?');
  const hello = await box.run('echo ok', { timeoutMs: 30_000 });
  if (!String(hello.stdout).includes('ok')) {
    console.log('   sandbox not reachable — cannot prove anything:', hello.stderr.slice(0, 200));
    process.exit(1);
  }
  console.log('   yes');

  console.log('\n1. write the canary');
  const wrote = await box.run(`mkdir -p /home/user/ws/out && printf '%s' '${CONTENT}' > ${CANARY} && cat ${CANARY}`, {
    timeoutMs: 30_000,
  });
  console.log(`   ${String(wrote.stdout).trim()}`);

  console.log('\n2. snapshot to R2');
  const snap = await snapshotAgentWork(USER);
  console.log('  ', JSON.stringify(snap));

  console.log('\n3. does the object exist?');
  console.log('   key:', workSnapshotKey(USER), '| exists:', await hasWorkSnapshot(USER));

  console.log('\n4. destroy the canary and the restore marker (a fresh box has neither)');
  const killed = await box.run(`rm -f ${CANARY} /home/user/.work-restored && ls ${CANARY} 2>&1 | head -2`, {
    timeoutMs: 30_000,
  });
  console.log(`   ${String(killed.stdout || killed.stderr).trim().split('\n')[0]}`);

  console.log('\n5. restore');
  const restored = await restoreAgentWork(USER);
  console.log('  ', JSON.stringify(restored));

  console.log('\n6. is the canary back?');
  const check = await box.run(`cat ${CANARY} 2>&1`, { timeoutMs: 30_000 });
  const got = String(check.stdout).trim();
  const ok = got === CONTENT;
  console.log(`   expected: ${CONTENT}`);
  console.log(`   actual  : ${got.slice(0, 120)}`);
  console.log(`\n${ok ? 'PASS' : 'FAIL'} — the work ${ok ? 'survived' : 'did NOT survive'} a wiped workspace`);
  process.exit(ok ? 0 : 1);
}

main().catch((e) => {
  console.error('threw:', e?.message || e);
  process.exit(1);
});
