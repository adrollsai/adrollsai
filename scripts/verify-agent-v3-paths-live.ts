/**
 * Proves ONE TRUTH ABOUT WHERE FILES ARE — in a real sandbox, through the real verbs.
 *
 * THE FAILURE THIS PINS DOWN
 * --------------------------
 * A live owner session ("make a creative like this", 30 Nov) produced this, verbatim:
 *
 *     run with cwd: /home/user/ws
 *       -> Denied: /home/user/ws — outside the workspace
 *     cd /home/user/ws && grep ... map/recipes.md
 *       -> worked
 *     grep ... map/recipes.md          (no cd, no cwd)
 *       -> No such file or directory
 *     read repo/lib/agent/media/brand-kit.ts
 *       -> worked
 *     cd /home/user/ws && sed -n 1,80p repo/lib/agent/media/brand-kit.ts
 *       -> No such file or directory
 *
 * Three different answers for one filesystem. The model's own notes from that run say "cwd is
 * scratch by default", and it lost nine of ninety calls working the difference out. It also wrote
 * five successive `find-gulnarN.ts` scripts, which is what an agent does when it cannot trust a path.
 *
 * WHAT IS ASSERTED HERE, AND WHY IT IS A LIVE TEST
 * ------------------------------------------------
 * A pure test can only prove what `resolveDir` returns. The contradiction lived in the gap between
 * the path policy and the actual sandbox layout — `map/` under `/home/user/ws`, the checkout at
 * `/home/user/repo` and NOT under the workspace — so only a real box can show the gap is closed.
 * Every assertion below is the failing command from that session, exactly as the model wrote it,
 * dispatched through `createVerbs` + `createE2BExecutor` (the same objects the loop hands the model).
 *
 *     npm run verify:agent3:paths -- --user=<profile uuid>
 */
import { config } from 'dotenv';
config({ path: '.env.local' });

const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/** The AI SDK's `tool()` wrapper wants execution options we do not exercise here. */
const EXEC_OPTS = { toolCallId: 'verify-paths', messages: [] } as any;

async function main() {
  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  const { createE2BExecutor, ensureWorkspace, ensureWorkspaceLayout } = await import(
    '../lib/agent/engine/e2b-executor'
  );
  const { createVerbs } = await import('../lib/agent/engine/verbs');

  const ready = await ensureWorkspace(userId);
  /**
   * A build-stamp mismatch is a DEPLOYMENT signal (this sandbox was provisioned by another build),
   * not a path signal, so it is reported and not failed: a workspace that is genuinely missing its
   * checkout cannot pass the assertions below, which open real files. Failing here on the stamp
   * would make this gate fail for a reason that has nothing to do with what it tests.
   */
  const versionSkew = /running build/i.test(ready.detail) && /expects/i.test(ready.detail);
  if (versionSkew) console.log(`  note  build skew (not a path failure): ${ready.detail.slice(0, 120)}`);
  check('the sandbox has a workspace with a checkout', ready.ready || versionSkew, ready.detail.slice(0, 140));

  const layout = await ensureWorkspaceLayout(userId);
  check('the single-root layout is in place', layout.ok, layout.detail.slice(0, 160));

  const executor = createE2BExecutor(userId, { env: {} });
  const verbs = createVerbs({ executor, defaultRunTimeoutMs: 120_000 }) as any;

  const run = async (command: string, cwd?: string) =>
    verbs.run.execute({ command, ...(cwd ? { cwd } : {}) }, EXEC_OPTS);
  const read = async (path: string) => verbs.read.execute({ path, limit: 5 }, EXEC_OPTS);

  // ── 1. the default cwd is the workspace root, and it says so ──
  const pwd = await run('pwd');
  check(
    'run with no cwd starts at the workspace root',
    pwd.ok && String(pwd.output).trim() === '/home/user/ws',
    String(pwd.output).trim()
  );

  // ── 2. every virtual root is a plain relative path from there ──
  const ls = await run('ls -1');
  const listing = String(ls.output || '');
  for (const dir of ['repo', 'map', 'scratch', 'out']) {
    check(`\`ls\` from the root shows ${dir}/ as an ordinary entry`, ls.ok && new RegExp(`^${dir}$`, 'm').test(listing));
  }

  // The exact command that returned "No such file or directory".
  const mapLs = await run('ls map/');
  check('`ls map/` works with no cd and no cwd', mapLs.ok, String(mapLs.output || '').trim().slice(0, 120));

  const mapGrep = await run('grep -c . map/recipes.md');
  check('`grep map/recipes.md` works with no cd and no cwd', mapGrep.ok && Number(String(mapGrep.output).trim()) > 0, String(mapGrep.output || '').trim());

  // The exact command that returned "can't read repo/lib/...".
  const sedRepo = await run('sed -n 1,5p repo/lib/agent/media/brand-kit.ts');
  check(
    '`sed repo/lib/agent/media/brand-kit.ts` works with no cd and no cwd',
    sedRepo.ok && /import type/.test(String(sedRepo.output || '')),
    String(sedRepo.output || '').trim().slice(0, 120)
  );

  // ── 3. the cwd the model was REFUSED is now accepted, and so is "." ──
  for (const cwd of ['/home/user/ws', '.', 'repo', 'scratch']) {
    const r = await run('pwd', cwd);
    check(`cwd "${cwd}" is allowed and lands where it should`, r.ok, `${String(r.output || '').trim()}${r.error ? ` (${r.error})` : ''}`);
  }
  const rootPwd = await run('pwd', '/home/user/ws');
  check(
    'cwd "/home/user/ws" resolves to the root, not a refusal',
    rootPwd.ok && String(rootPwd.output).trim() === '/home/user/ws'
  );

  // ── 4. a path a verb can read is a path the shell can read — the same file, both ways ──
  const viaVerb = await read('repo/lib/agent/media/brand-kit.ts');
  const viaShell = await run('head -3 repo/lib/agent/media/brand-kit.ts');
  check('the read verb reads the file', viaVerb.ok && /brand-kit|import/i.test(String(viaVerb.content || viaVerb.error || '')), String(viaVerb.error || 'ok').slice(0, 100));
  check('the shell reaches the SAME file by the SAME path', viaShell.ok && /import/.test(String(viaShell.output || '')), String(viaShell.output || '').trim().slice(0, 100));

  // ── 5. the documented workflow, end to end, from the root ──
  const written = await verbs.write.execute(
    {
      path: 'scratch/paths-probe.ts',
      content:
        "import { WORKSPACE } from '@/lib/agent/engine/workspace';\n" +
        "console.log('root=' + WORKSPACE.root + ' repo=' + WORKSPACE.repo);\n",
    },
    EXEC_OPTS
  );
  check('writing a script into scratch/ succeeds', written.ok, written.error || written.path);
  const ranProbe = await run('npx tsx scratch/paths-probe.ts');
  check(
    "`npx tsx scratch/x.ts` from the root imports the app's own module with the @/ alias",
    ranProbe.ok && /root=\/home\/user\/ws/.test(String(ranProbe.output || '')),
    String(ranProbe.output || '').trim().slice(0, 160)
  );

  // ── 6. ...and the fence did not move ──
  const deniedCwd = await run('pwd', '/etc');
  check('a cwd outside the workspace is still refused', deniedCwd.ok === false, String(deniedCwd.error || '').slice(0, 100));
  const writeRepo = await verbs.write.execute({ path: 'repo/lib/agent/engine/verbs.ts', content: 'x' }, EXEC_OPTS);
  check('writing the checkout through the verb is still refused', writeRepo.ok === false, String(writeRepo.error || '').slice(0, 100));
  const shellWriteRepo = await run('echo x > repo/lib/agent/engine/verbs.ts');
  check(
    'the checkout is still read-only to the shell',
    shellWriteRepo.ok === false,
    String(shellWriteRepo.output || shellWriteRepo.error || '').trim().slice(0, 120)
  );
  const traversal = await run('cat ../../etc/passwd');
  check('traversal out of the workspace still finds nothing', !/root:/.test(String(traversal.output || '')), String(traversal.output || '').trim().slice(0, 80));

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
  if (failures.length) {
    console.log('\nwhat failed:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  console.log('');
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('path-model verification failed:', e?.message || e);
  process.exit(1);
});

/** Marks this file as a MODULE so its top-level names do not join the global scope. */
export {};
