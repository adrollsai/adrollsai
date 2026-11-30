/**
 * Proves the dependency install can no longer take a turn down with it.
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * The failure was reported from production and could not be reproduced anywhere else: one account's
 * sandbox ran Node 22.14, `npm ci` rejected a package needing >=22.19, and provisioning treated that as
 * fatal — so the owner's question about their Meta campaigns was answered with a wall of npm warnings.
 * My own sandbox runs 22.23.5, so `npm ci` succeeds there and the bug is invisible.
 *
 * "The code now tolerates it" is reasoning, not evidence. So this script breaks the install on purpose
 * (`faultInjectDeps`) and checks the three things that must be true afterwards:
 *
 *   1. provisioning still reports success — the workspace is not hostage to a dependency;
 *   2. the sentinel records `deps=failed`, so the state is visible rather than silent;
 *   3. the workspace is genuinely USABLE: the repo is readable, the shell runs, and `scratch/` accepts a
 *      write. A "ready" workspace that cannot do those is the same lie in a nicer font.
 *
 * It then reprovisions cleanly and asserts `deps=full`, so a broken sandbox cannot pass by staying broken.
 *
 *     npm run verify:agent3:deps -- --user=<profile uuid>
 */
import { config } from 'dotenv';
config({ path: '.env.local' });

const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  const {
    provisionWorkspace,
    ensureWorkspace,
    readSentinelForVerification,
  } = await import('../lib/agent/engine/e2b-executor');
  const { executeInE2BSandbox } = await import('../lib/agent/sandbox');

  // ── phase 1: an install that CANNOT succeed ──
  console.log('\n── phase 1: dependency install fails on purpose ──');
  const broken = await provisionWorkspace(userId, {
    faultInjectDeps: true,
    onStage: (stage) => console.log(`  · ${stage}`),
  });
  check('provisioning still reports success', broken.ok, broken.detail.slice(0, 160));
  check('the detail says the dependencies are degraded', /dependencies (partial|failed)/.test(broken.detail), broken.detail.slice(0, 160));

  const sentinel = await readSentinelForVerification(userId);
  check('the sentinel records the real dependency state', /deps=(partial|failed)/.test(sentinel), sentinel.replace(/\n/g, ' '));

  const ready = await ensureWorkspace(userId);
  check('the workspace reports itself ready', ready.ready, ready.detail);
  check('and carries the degraded state forward', ready.deps === 'partial' || ready.deps === 'failed', String(ready.deps));

  // A ready workspace that cannot be used would be the same lie in a nicer font.
  const usable = await executeInE2BSandbox({
    command:
      'ls /home/user/repo/package.json >/dev/null && echo repo-ok; ' +
      'node -e "console.log(1+1)" >/dev/null && echo node-ok; ' +
      'echo probe > /home/user/ws/scratch/deps-probe.txt && cat /home/user/ws/scratch/deps-probe.txt',
    userId,
    timeoutMs: 60_000,
  });
  const out = String(usable.stdout || '');
  check('the checkout is still readable', out.includes('repo-ok'));
  check('node still runs', out.includes('node-ok'));
  check('scratch/ still accepts writes', out.includes('probe'));

  // ── phase 2: the same sandbox, a healthy install ──
  console.log('\n── phase 2: reprovision cleanly ──');
  const clean = await provisionWorkspace(userId, { onStage: () => undefined });
  check('clean provisioning succeeds', clean.ok, clean.detail.slice(0, 160));
  check('dependencies are back to full', /deps=full|\bdeps full\b/.test(`${clean.detail}`) || !/dependencies (partial|failed)/.test(clean.detail), clean.detail.slice(0, 160));

  const healed = await ensureWorkspace(userId);
  check('the workspace is ready and undegraded', healed.ready && healed.deps === 'full', JSON.stringify(healed));

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('dependency-resilience verification failed:', e?.message || e);
  process.exit(1);
});

/** Marks this file as a MODULE so its top-level names do not join the global scope. */
export {};
