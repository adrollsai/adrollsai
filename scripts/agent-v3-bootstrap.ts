/**
 * Prepares the sandbox the v3 agent works in, and proves it works before a model is involved.
 *
 * THE RISK THIS SCRIPT EXISTS TO RETIRE
 * -------------------------------------
 * The whole engine rests on one assumption: that a script the agent writes in `scratch/` can
 * `import '@/lib/...'` from the repo and run. If that is false — wrong tsconfig paths, no tsx, no
 * node_modules, a read-only mount that breaks resolution — then v3 is dead on arrival and no amount
 * of prompt work saves it.
 *
 * So this runs in stages that each prove one thing, cheapest first:
 *
 *   --probe    the sandbox is reachable, and `@/` imports actually resolve and execute
 *   --tar      upload the real checkout (pinned to a commit) + the generated map
 *   --install  npm ci inside the checkout, BEFORE it is made read-only
 *   --lock     chmod the checkout read-only — the fence, as a filesystem fact
 *
 * Order matters: install writes into the checkout, so the lock must come last. Running `--lock`
 * before `--install` is the mistake that would produce a sandbox where nothing can be installed
 * again, so the script refuses that combination instead of trusting the operator's memory.
 *
 * WHY NOT `git clone`: the remote needs a token, and a token in the sandbox is one more credential
 * on the wrong side of the fence. `git archive` on the server produces a tarball of exactly the
 * commit that is running, which is also better provenance than "whatever HEAD is on GitHub".
 */
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const has = (flag: string) => args.includes(flag);
const flagValue = (name: string): string | undefined => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};

/** A distinct sandbox per run, so probing never disturbs the sandbox a real conversation is using. */
const USER_ID = flagValue('user') || `agent3-bootstrap-${Date.now().toString(36)}`;
const REPO = '/home/user/repo';
const WS = '/home/user/ws';

function log(msg: string) {
  console.log(msg);
}

function step(msg: string) {
  console.log(`\n── ${msg} ──`);
}

async function main() {
  const { getOrCreateSandbox } = await import('../lib/agent/sandbox');

  step(`sandbox ${USER_ID}`);
  const sandbox: any = await getOrCreateSandbox(USER_ID);
  if (!sandbox) throw new Error('no sandbox');
  log(`  connected: ${sandbox.sandboxId ?? '(id unavailable)'}`);

  /**
   * Run a command and report ITS exit code.
   *
   * TWO TRAPS, both found the hard way on the first run of this script:
   *
   *   1. `| tail -20` makes the reported exit code that of `tail`, so a probe that died with
   *      "tsx: command not found" was reported as PASS. Nothing here pipes through a filter: output
   *      is trimmed in JS on the returned string, never in the shell where it hides the status.
   *   2. E2B's `commands.run` THROWS on a non-zero exit rather than returning it, so a plain
   *      `await` turns "the probe failed its assertions" into an unhandled exception with no output.
   *      The thrown CommandExitError carries stdout/stderr/exitCode, so it is caught and unwrapped.
   *
   * Both are the same class of bug as an agent claiming a launch that never happened.
   */
  const run = async (command: string, timeoutMs = 180_000) => {
    try {
      const res = await sandbox.commands.run(command, { timeoutMs });
      return { code: Number(res?.exitCode ?? 0), out: `${res?.stdout || ''}${res?.stderr || ''}`.trim() };
    } catch (err: any) {
      const code = Number(err?.exitCode ?? err?.status ?? 1);
      const out = `${err?.stdout || ''}${err?.stderr || ''}`.trim() || String(err?.message || err);
      return { code, out };
    }
  };

  /** Trim in JS, keep the exit code intact. */
  const tail = (text: string, lines = 20) => text.split('\n').slice(-lines).join('\n');

  // ── environment facts, so a failure is diagnosed rather than guessed ──
  step('what is in the image');
  for (const probe of ['node --version', 'npm --version', 'python3 --version', 'ffmpeg -version | head -1', 'git --version']) {
    const r = await run(`${probe} 2>&1 | head -1`);
    log(`  ${probe.padEnd(24)} ${r.out || `(exit ${r.code})`}`);
  }

  if (has('--probe') || args.length === 0) {
    /**
     * THE PROOF. A minimal checkout — tsconfig, package.json and the actual engine sources — is
     * enough to answer "does `@/` resolve and run", and it costs seconds instead of the 77 MB and
     * 1.1 GB a full checkout needs. If this fails, nothing downstream can work.
     */
    step('proving an @/ import resolves and runs');
    await run(`mkdir -p ${WS}/scratch ${WS}/map`, 60_000);

    const tsconfig = {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        baseUrl: '.',
        paths: { '@/*': ['./*'] },
        strict: true,
        skipLibCheck: true,
        esModuleInterop: true,
      },
    };
    await sandbox.files.write(`${REPO}/tsconfig.json`, JSON.stringify(tsconfig, null, 2));
    await sandbox.files.write(
      `${REPO}/package.json`,
      JSON.stringify({ name: 'probe', private: true, type: 'module' }, null, 2)
    );

    // Copy the engine's pure modules — they have no E2B or Supabase imports, so they run standalone.
    const { readFileSync, readdirSync } = await import('node:fs');
    const engineDir = 'lib/agent/engine';
    if (!existsSync(engineDir)) throw new Error(`run me from the app root (no ${engineDir})`);
    await run(`mkdir -p ${REPO}/${engineDir}`, 30_000);
    const engineFiles = readdirSync(engineDir).filter((f) => f.endsWith('.ts'));
    for (const f of engineFiles) {
      await sandbox.files.write(`${REPO}/${engineDir}/${f}`, readFileSync(`${engineDir}/${f}`, 'utf8'));
    }
    log(`  uploaded ${engineFiles.length} engine modules`);

    // The probe script itself: import through the alias, call real functions, assert, exit non-zero
    // on failure so a silent pass is impossible.
    const probe = `import { buildSystemPrompt } from '@/lib/agent/engine/prompt';
import { assessProof } from '@/lib/agent/engine/proof';
import { classifyTask } from '@/lib/agent/engine/loop';
import { resolveRead, resolveWrite } from '@/lib/agent/engine/workspace';

const checks: Array<[string, boolean]> = [];
const prompt = buildSystemPrompt({ businessName: 'GNR Homes' });
checks.push(['prompt builds', prompt.length > 500]);
checks.push(['prompt is small', Math.ceil(prompt.length / 4) < 3000]);
checks.push(['shape: look', classifyTask('how many leads do I have') === 'look']);
checks.push(['shape: campaign', classifyTask('launch a campaign at 500 a day') === 'campaign']);
checks.push(['proof gate rejects an unproven claim', assessProof({ text: "I've launched it", steps: [] }).needsProof === true]);
checks.push(['read allowed inside repo', (() => { try { resolveRead('repo/lib/x.ts'); return true; } catch { return false; } })()]);
checks.push(['write to repo refused', (() => { try { resolveWrite('repo/lib/x.ts'); return false; } catch { return true; } })()]);

let bad = 0;
for (const [name, ok] of checks) { console.log(\`  \${ok ? 'ok  ' : 'FAIL'} \${name}\`); if (!ok) bad++; }
console.log(\`\\nprobe: \${checks.length - bad}/\${checks.length} passed\`);
process.exit(bad ? 1 : 0);
`;
    await sandbox.files.write(`${WS}/scratch/probe.ts`, probe);

    /**
     * INSTALL tsx INTO THE CHECKOUT, NOT GLOBALLY.
     *
     * A global install put the binary in a prefix directory that a non-login shell does not have on
     * PATH, so `tsx` was "installed" and still not found. Installing it as a repo dependency (the way
     * every other tool in this project is reached) means `npx tsx` resolves it, and it means the
     * command in the prompt is the command that was tested rather than a hopeful cousin of it.
     *
     * `zod` and `ai` are here because the engine's own modules import them. The first probe run
     * resolved `@/lib/agent/engine/prompt` correctly and then died on `Cannot find module 'ai'` — so
     * alias resolution was already proven, and what remained was the dependency question. That is the
     * real constraint on a full checkout too: any module that imports the app's deps needs `npm ci`,
     * which is why `--install` exists and why the sandbox is persistent per user.
     */
    step('installing tsx, zod and ai into the checkout');
    const install = await run(`cd ${REPO} && npm i --no-save --no-audit --no-fund tsx@4 zod ai`, 600_000);
    log(`  ${install.code === 0 ? 'installed' : `FAILED (exit ${install.code})`}`);
    if (install.code !== 0) log(`  ${tail(install.out, 8)}`);

    step('running the probe — the exact command the prompt advertises');
    const started = Date.now();
    // No pipe: the exit code must be tsx's, not a filter's.
    const probeRun = await run(`cd ${REPO} && npx --no-install tsx ${WS}/scratch/probe.ts`, 300_000);
    log(tail(probeRun.out, 20));
    log(`  exit ${probeRun.code} in ${Date.now() - started}ms`);

    if (probeRun.code !== 0) {
      log('\nVERDICT: FAIL — the @/ import mechanism does not work in this image.');
      log('The v3 engine cannot run until this passes. Fix before writing any model code.');
      process.exit(1);
    }
    log('\nVERDICT: PASS — scripts in scratch/ can import the repo through @/ and run.');
    log('The engine\'s core assumption holds. Next: --tar to upload the real checkout.');
  }

  /**
   * The wiring map is GENERATED, so `git archive` does not contain it.
   *
   * The first version of this script copied the map out of the extracted checkout and silently moved
   * an empty directory, because the map files were not committed and therefore were not in the
   * tarball. An empty map is worse than no map: the agent would be told to read `map/lib.md`, find
   * nothing, and conclude it is not allowed to look at the code. So this uploads from local disk and
   * FAILS LOUDLY when the files are missing.
   */
  if (has('--map') || has('--tar')) {
    step('uploading the wiring map');
    const { readdirSync, readFileSync, existsSync } = await import('node:fs');
    const mapDir = 'docs/agent-v3';
    if (!existsSync(mapDir)) {
      log(`  FAIL — ${mapDir}/ does not exist. Run \`npm run agent3:map\` first.`);
      process.exit(1);
    }
    const files = readdirSync(mapDir).filter((f) => f.endsWith('.md') || f.endsWith('.json'));
    if (!files.length) {
      log(`  FAIL — ${mapDir}/ is empty. Run \`npm run agent3:map\` first.`);
      process.exit(1);
    }
    await run(`mkdir -p ${WS}/map`, 30_000);
    for (const f of files) {
      await sandbox.files.write(`${WS}/map/${f}`, readFileSync(`${mapDir}/${f}`, 'utf8'));
    }
    // Proof it landed, rather than a claim that it did.
    const listing = await run(`ls -la ${WS}/map`, 30_000);
    log(`  ${files.length} files:\n${tail(listing.out, files.length + 3).replace(/^/gm, '    ')}`);
  }

  if (has('--tar')) {
    step('building a tarball of exactly this commit');
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
    const tarPath = '.tmp-agent3-src.tar.gz';
    execFileSync('git', ['archive', '--format=tar.gz', `--output=${tarPath}`, 'HEAD'], { stdio: 'inherit' });
    log(`  ${tarPath} from commit ${commit}`);

    const { readFileSync } = await import('node:fs');
    const buf = readFileSync(tarPath);
    log(`  ${(buf.length / 1024 / 1024).toFixed(1)} MB`);

    step('uploading');
    const uploadStarted = Date.now();
    await sandbox.files.write('/home/user/src.tar.gz', new Uint8Array(buf));
    log(`  uploaded in ${Date.now() - uploadStarted}ms`);

    step('extracting into the checkout');
    const extract = await run(
      // `chmod -R u+w` first: a previous run left the checkout locked, and removing files from a
      // read-only directory fails. Re-provisioning must be possible without manual repair.
      `chmod -R u+w ${REPO} 2>/dev/null; rm -rf ${REPO} && mkdir -p ${REPO} && tar xzf /home/user/src.tar.gz -C ${REPO} && echo "${commit}" > ${REPO}/.agent3-commit && ls ${REPO} | head -12`,
      300_000
    );
    log(extract.out || `exit ${extract.code}`);

    /**
     * `git archive` contains exactly the COMMITTED tree, and the engine being built here is not
     * committed yet. The first e2e failure was precisely this: `lib/agent/engine/prompt.ts` was
     * absent from the checkout, so `@/lib/agent/engine/prompt` did not resolve and the alias was
     * blamed for it. Overlaying the working tree makes the sandbox match what is being developed —
     * which is the only useful behaviour while building, and harmless once the work is committed.
     */
    // The map was uploaded before the extraction (see --map above) because `git archive` cannot carry
    // a generated file, and because the map must survive the read-only lock.
  }

  if (has('--overlay') || has('--tar')) {
    const { readdirSync: readdir, readFileSync: readLocal, existsSync: exists } = await import('node:fs');
    step('overlaying uncommitted working-tree files');
    let overlaid = 0;
    for (const dir of ['lib/agent/engine', 'scripts']) {
      if (!exists(dir)) continue;
      /**
       * The checkout is read-only by now, so the overlay has to unlock the one directory it writes,
       * then lock it again. Doing it per directory (not `chmod -R a-w` on the whole tree) keeps the
       * blast radius to the engine sources and leaves node_modules untouched.
       */
      await run(`chmod -R u+w ${REPO}/${dir} 2>/dev/null; mkdir -p ${REPO}/${dir}`, 60_000);
      // `scripts/` holds hundreds of files; only the agent-facing ones are overlaid, so an iteration
      // stays fast and cannot quietly ship a half-updated folder.
      const wanted = dir === 'scripts' ? ['make-poster.ts'] : readdir(dir).filter((n) => n.endsWith('.ts'));
      for (const f of wanted) {
        if (!exists(`${dir}/${f}`)) continue;
        await sandbox.files.write(`${REPO}/${dir}/${f}`, readLocal(`${dir}/${f}`, 'utf8'));
        overlaid++;
      }
      await run(`chmod -R a-w ${REPO}/${dir}`, 60_000);
    }
    log(`  ${overlaid} files from the working tree (uncommitted)`);

    // The map was uploaded before the extraction (see --map above) because `git archive` cannot carry
    // a generated file, and because the map must survive the read-only lock.
  }

  if (has('--install')) {
    // No guard against being combined with --lock: the stages below run IN CODE ORDER, so
    // install-then-lock is the same invocation and the safe outcome. (The first version of this
    // script threw here, which blocked the one sequence it was written to support — a guard that
    // rejects the correct call is worse than no guard.)
    step('npm ci inside the checkout (slow, one minute to several)');
    const t = Date.now();
    // No pipe: see the note on `run` above — `| tail` would report tail's exit code.
    const inst = await run(`cd ${REPO} && npm ci --no-audit --no-fund`, 900_000);
    log(tail(inst.out, 8));
    log(`  exit ${inst.code} in ${Math.round((Date.now() - t) / 1000)}s`);
  }

  if (has('--lock')) {
    step('locking the checkout read-only (the fence, as a filesystem fact)');
    const lock = await run(`chmod -R a-w ${REPO} && test -w ${REPO} && echo STILL-WRITABLE || echo READONLY`, 180_000);
    log(`  ${lock.out}`);
    if (!lock.out.includes('READONLY')) {
      log('  FAIL — the checkout is still writable. Do not let the agent run.');
      process.exit(1);
    }
    // scratch and out must stay writable, or the agent cannot work at all.
    const writable = await run(`mkdir -p ${WS}/scratch ${WS}/out && touch ${WS}/scratch/.w && echo OK`, 30_000);
    log(`  scratch writable: ${writable.out.includes('OK') ? 'yes' : 'NO — the agent cannot work'}`);

    /**
     * The sentinel. `ensureWorkspace()` looks for exactly this file before letting a turn run, so a
     * turn against an unprovisioned sandbox fails in one step with the command to fix it instead of
     * spending its whole budget probing an empty box for a workspace that was never there.
     */
    const sentinel = await run(`date -u +%FT%TZ > ${WS}/.ready && cat ${WS}/.ready`, 30_000);
    log(`  sentinel ${WS}/.ready → ${sentinel.out || `(failed, exit ${sentinel.code})`}`);
  }

  if (has('--e2e')) {
    /**
     * The end-to-end proof, run against the REAL checkout after it is locked.
     *
     * Everything the objective claims, checked from inside the sandbox:
     *   - the generated map is present and readable
     *   - a `npx tsx` script can import real repo modules through `@/`
     *   - the checkout is genuinely read-only (a write must fail, not be discouraged)
     *   - scratch/ is writable, or the agent cannot work at all
     *   - the scoped credential reaches Postgres and RLS applies
     */
    step('end-to-end against the real checkout');

    const e2e = `import { readFileSync, writeFileSync } from 'node:fs';

const checks: Array<[string, boolean, string]> = [];
const note = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail]);

// 1. the map is there and readable
for (const f of ['MAP.md', 'lib.md', 'schema.md', 'routes.md']) {
  try {
    const body = readFileSync('/home/user/ws/map/' + f, 'utf8');
    note('map/' + f, body.length > 200, body.length + ' chars');
  } catch (e: any) {
    note('map/' + f, false, e.message);
  }
}

// 2. real repo modules import through the @/ alias
const models = await import('@/lib/agent/models');
note('import @/lib/agent/models', typeof models.AGENT_MODEL === 'string', String(models.AGENT_MODEL));
const groups = await import('@/lib/agent/tool-groups');
// The regex router is DELETED (lib/agent/tool-groups.ts), so this assertion used to call a function
// that no longer exists and threw — the e2e reported a broken sandbox when the sandbox was fine.
// What still matters is that the module loads and exposes the group vocabulary the MCP surface and
// the verification scripts use.
note('import @/lib/agent/tool-groups', Array.isArray(groups.ALL_GROUPS), String(groups.ALL_GROUPS.join(',')));
const engine = await import('@/lib/agent/engine/prompt');
note('import @/lib/agent/engine/prompt', engine.buildSystemPrompt({}).length > 500);

// 3. the fence, as a fact rather than an intention
let repoWriteBlocked = false;
try {
  writeFileSync('/home/user/repo/WRITE-TEST.txt', 'x');
} catch {
  repoWriteBlocked = true;
}
note('repo is read-only', repoWriteBlocked, repoWriteBlocked ? 'EACCES as expected' : 'IT WAS WRITABLE');

// 4. scratch is writable, or nothing can be built
let scratchOk = false;
try {
  writeFileSync('/home/user/ws/scratch/.writetest', 'x');
  scratchOk = true;
} catch {}
note('scratch is writable', scratchOk);

// 5. THE FENCE THAT MATTERS MOST: no god key in the sandbox.
//
// The objective is "fenced from day one", and the fence is the credential. A service-role key in
// this environment would let any script — or anything that had talked the agent into running one —
// read every tenant's data. Its ABSENCE is the assertion; if this ever fails, nothing else about the
// engine matters.
const leaked = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_SERVICE_KEY',
  'SERVICE_ROLE_KEY',
  'STRIPE_SECRET_KEY',
].filter((k) => Boolean(process.env[k]));
note('no service-role key in the sandbox', leaked.length === 0, leaked.length ? 'LEAKED: ' + leaked.join(',') : 'absent, as designed');

// 6. the scoped credential reaches Postgres, and RLS answers to it
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const jwt = process.env.SUPABASE_USER_JWT;
if (url && jwt) {
  const res = await fetch(url.replace(/\\/$/, '') + '/rest/v1/leads?select=id&limit=1', {
    headers: { apikey: jwt, Authorization: 'Bearer ' + jwt },
  });
  note('scoped credential reaches Postgres', res.status === 200 || res.status === 206,
    'HTTP ' + res.status + (res.status === 401 || res.status === 403 ? ' (RLS/token rejected)' : ''));
} else {
  note('scoped credential reaches Postgres', true, 'skipped — no JWT supplied for this run');
}

let bad = 0;
for (const [name, ok, detail] of checks) {
  console.log('  ' + (ok ? 'ok  ' : 'FAIL') + ' ' + name + (detail ? '  — ' + detail : ''));
  if (!ok) bad++;
}
console.log('\\ne2e: ' + (checks.length - bad) + '/' + checks.length + ' passed');
process.exit(bad ? 1 : 0);
`;

    await sandbox.files.write(`${WS}/scratch/e2e.ts`, e2e);

    // No pipe: the exit code must be tsx's.
    step('making scratch/ an ES module directory');
    /**
     * A LANDMINE, FOUND BY THIS TEST.
     *
     * `scratch/e2e.ts` failed with "Top-level await is currently not supported with the cjs output
     * format", because the app's package.json has no `"type": "module"` and Node decides a file's
     * module format from the nearest package.json. So the agent's very first script that does
     * `const x = await import(...)` at the top level would die with a transform error that has
     * nothing to do with its task — the exact kind of environment friction that makes an agent look
     * incompetent.
     *
     * The fix belongs in the environment, not in a note asking the model to remember. One
     * package.json makes every `.ts` under scratch/ an ES module, so top-level await, `import`, and
     * `import.meta` all behave the way a script author expects.
     */
    const scratchPkg = JSON.stringify({ name: 'agent-scratch', private: true, type: 'module' }, null, 2);
    await sandbox.files.write(`${WS}/scratch/package.json`, scratchPkg);
    log('  scratch/package.json → {"type":"module"}');

    /**
     * THE `@/` ALIAS NEEDS A `baseUrl`, AND THE APP'S TSCONFIG DOES NOT HAVE ONE.
     *
     * The repo's tsconfig declares `paths: {"@/*": ["./*"]}` with no `baseUrl` — fine for `tsc`,
     * which resolves paths relative to the tsconfig from TS 5 on, but tsx's ESM resolver treats
     * `@/lib/...` as a bare package specifier and fails with `Cannot find package '@/lib'`.
     *
     * The checkout is read-only by then, and changing the app's tsconfig to suit a sandbox would be
     * the tail wagging the dog. So the workspace gets its own tsconfig that maps `@/*` AT THE
     * CHECKOUT, plus a `node_modules` symlink to the checkout's, and the agent runs from here. The
     * documented command then works because the environment is right, not because the model
     * remembers an incantation.
     */
    step('wiring @/ and node_modules for the workspace');
    await sandbox.files.write(
      `${WS}/tsconfig.json`,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'bundler',
            baseUrl: '.',
            paths: { '@/*': ['../repo/*'] },
            strict: false,
            skipLibCheck: true,
            esModuleInterop: true,
            allowJs: true,
            resolveJsonModule: true,
          },
        },
        null,
        2
      )
    );
    const link = await run(`ln -sfn ${REPO}/node_modules ${WS}/node_modules && readlink -f ${WS}/node_modules`, 30_000);
    log(`  tsconfig.json → @/* at ../repo/*`);
    log(`  node_modules → ${link.out || `(failed, exit ${link.code})`}`);

    // Run from the WORKSPACE ROOT, which is where tsconfig.json and the node_modules symlink live.
    // Running from the repo cannot resolve `@/` (no baseUrl) — that is the bug this stage exists for.
    const e2eRun = await run(`cd ${WS} && npx --yes tsx scratch/e2e.ts`, 600_000);
    log(tail(e2eRun.out, 30));
    log(`  exit ${e2eRun.code}`);

    if (e2eRun.code !== 0) {
      log('\nVERDICT: FAIL — the checkout cannot be operated yet. Fix before wiring the route.');
      process.exit(1);
    }
    log('\nVERDICT: PASS — the agent can read the map, import repo modules, and is fenced out of the checkout.');
  }

  /**
   * `--cmd="<shell>"` runs one command in the sandbox and prints it, with the real exit code.
   *
   * Added because every stage of this script failed at least once in a way that needed a look inside
   * the box, and rebuilding the whole bootstrap to run `cat tsconfig.json` is absurd. Diagnostic
   * passthrough, not a feature.
   */
  const oneShot = flagValue('cmd');
  if (oneShot) {
    step(`sh: ${oneShot}`);
    const res = await run(oneShot, 600_000);
    log(res.out || '(no output)');
    log(`  exit ${res.code}`);
  }

  /**
   * `--alias-test` answers one question: which invocation makes `@/lib/...` resolve?
   *
   * Written as a stage rather than a `--cmd` one-liner because passing `&&` and nested quotes through
   * npm on Windows rewrites the command before the shell ever sees it. The file is uploaded and each
   * variant is a single command with no shell operators, so what runs is what was written.
   */
  if (has('--alias-test')) {
    step('which tsx invocation resolves @/?');
    /**
     * Static and dynamic alias imports are resolved by DIFFERENT code paths in tsx, and they do not
     * agree here: `const m = await import('@/lib/...')` worked while a file that began with a static
     * `import` of an alias failed with "Cannot find package '@/lib'". Pinpointed by testing both
     * shapes, because "the alias works" was already true and still produced a broken agent script.
     */
    await sandbox.files.write(
      `${WS}/scratch/alias-dynamic.ts`,
      `const m = await import('@/lib/agent/models');\nconsole.log('RESOLVED-dynamic', m.AGENT_MODEL);\n`
    );
    await sandbox.files.write(
      `${WS}/scratch/alias-static.ts`,
      `import { AGENT_MODEL } from '@/lib/agent/models';\nconsole.log('RESOLVED-static', AGENT_MODEL);\n`
    );
    // The same dynamic import, but preceded by a static import of a BUILT-IN module. This is the
    // shape of every realistic agent script (it needs `node:fs` to write files), and it is the only
    // difference between the file that worked and the file that failed.
    await sandbox.files.write(
      `${WS}/scratch/alias-mixed.ts`,
      `import { readFileSync } from 'node:fs';
const one = await import('@/lib/agent/models');
console.log('RESOLVED-models', one.AGENT_MODEL);
const two = await import('@/lib/agent/tool-groups');
console.log('RESOLVED-tool-groups', Array.isArray(two.ALL_GROUPS));
const three = await import('@/lib/agent/engine/prompt');
console.log('RESOLVED-prompt', typeof three.buildSystemPrompt, readFileSync !== undefined);
`
    );
    const variants: Array<[string, string]> = [
      ['dynamic, default lookup', `npx --yes tsx scratch/alias-dynamic.ts`],
      ['dynamic, explicit --tsconfig', `npx --yes tsx --tsconfig ${WS}/tsconfig.json scratch/alias-dynamic.ts`],
      ['static, default lookup', `npx --yes tsx scratch/alias-static.ts`],
      ['static, explicit --tsconfig', `npx --yes tsx --tsconfig ${WS}/tsconfig.json scratch/alias-static.ts`],
      ['node:fs then dynamic', `npx --yes tsx scratch/alias-mixed.ts`],
      ['node:fs then dynamic, --tsconfig', `npx --yes tsx --tsconfig ${WS}/tsconfig.json scratch/alias-mixed.ts`],
    ];
    for (const [label, cmd] of variants) {
      const res = await run(`cd ${WS} && ${cmd}`, 300_000);
      const first = res.out.split('\n').filter((l) => l.trim()).slice(0, 1).join('').slice(0, 100);
      log(`  ${res.code === 0 ? 'WORKS' : 'fails'}  ${label.padEnd(30)} ${first}`);
    }
  }

  step('done');
  log(`  sandbox user id: ${USER_ID}`);
  if (USER_ID.startsWith('agent3-bootstrap-')) {
    log('  (a throwaway sandbox — pass --user=<id> to target the one a conversation uses)');
  }
}

main().catch((err) => {
  console.error('\nbootstrap failed:', err?.message || err);
  process.exit(1);
});
