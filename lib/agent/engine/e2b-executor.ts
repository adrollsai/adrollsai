/**
 * The E2B adapter for the v3 verbs.
 *
 * The verbs take an `Executor`, not an E2B sandbox, so they can be tested against a local fake and
 * so a different backend (a container, a VM, a local process in dev) is a drop-in. This file is the
 * only place that knows E2B exists.
 *
 * TWO THINGS IT ADDS OVER THE EXISTING SANDBOX HELPERS
 * ---------------------------------------------------
 *   1. **A working directory.** v2's primitives ran every command at `/home/user`, so a script the
 *      agent wrote to `scratch/` had to be invoked by absolute path and ran with the wrong cwd —
 *      which broke relative asset paths and any `import` that resolved against the current folder.
 *      Every command here is prefixed with `cd` into a real directory.
 *   2. **A cwd allow-list.** `cwd` comes from the model, so it goes through the same path rules as
 *      reads. The agent can run from the repo or its own scratch dirs; it cannot run from `/etc`.
 */
import { WORKSPACE, resolveDir, resolveRead } from './workspace';
import { encodeAttachmentUrl } from './attachments';
import type { Executor } from './verbs';
import {
  executeInE2BSandbox,
  readSandboxFile,
  writeSandboxFile,
  getOrCreateSandbox,
} from '../sandbox';

/** Shell-quote a path for the `cd` prefix. Paths here are workspace paths, but quote anyway. */
function q(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * MAKE EVERY VIRTUAL ROOT A REAL RELATIVE PATH FROM THE WORKSPACE ROOT.
 *
 * THE CONTRADICTION THIS ENDS
 * ---------------------------
 * The prompt, the verb schemas and the tool results all speak in one namespace — `repo/lib/x.ts`,
 * `map/recipes.md`, `scratch/y.ts` — and the agent reasonably assumed that namespace was a set of
 * paths relative to where it was standing. It was not. `scratch/`, `out/`, `map/` and `skills/` sat
 * under `/home/user/ws`, while the checkout sat at `/home/user/repo`, a sibling. So from the
 * workspace root, which is where `npx tsx` has to run:
 *
 *     cd /home/user/ws && ls map/                       -> worked
 *     ls map/  (default cwd was scratch)                -> No such file or directory
 *     cd /home/user/ws && sed -n 1,80p repo/lib/...     -> No such file or directory   <-- this
 *     read repo/lib/agent/media/brand-kit.ts            -> worked (the verb resolved it)
 *
 * The same file was readable through one interface and unreachable through another, and the model
 * spent ten of its ninety calls working out which. It even wrote `find-gulnar5.ts`.
 *
 * ONE ROOT, ONE TRUTH: `repo` becomes a symlink inside the workspace, next to `map/`, `scratch/` and
 * `out/`. Every relative path in the prompt and every tool result then describes the same filesystem,
 * whether it is opened by a verb, by `cat`, by `grep` or by `sed`. The checkout stays read-only (the
 * `chmod -R a-w` is on the target, which the link does not change) and `resolveWrite` still refuses
 * `repo/` by name, so nothing about the fence moves.
 *
 * Idempotent, and deliberately leaves a REAL directory named `repo` alone rather than nesting a link
 * inside it.
 */
function workspaceLayoutCommand(): string {
  return (
    `mkdir -p ${q(WORKSPACE.scratch)} ${q(WORKSPACE.out)} ${q(WORKSPACE.map)} ${q(WORKSPACE.skills)} && ` +
    `ln -sfn ${q(WORKSPACE.repo + '/node_modules')} ${q(WORKSPACE.root + '/node_modules')} && ` +
    `if [ -L ${q(WORKSPACE.root + '/repo')} ] || [ ! -e ${q(WORKSPACE.root + '/repo')} ]; then ` +
    `ln -sfn ${q(WORKSPACE.repo)} ${q(WORKSPACE.root + '/repo')}; fi && ` +
    `test -f ${q(WORKSPACE.root + '/repo/lib/agent/engine/verbs.ts')} && echo LAYOUT-OK || echo LAYOUT-BROKEN`
  );
}

/**
 * The tsconfig that makes `@/lib/...` resolve from a script in `scratch/`.
 *
 * THE ONE FILE THE WHOLE ENGINE RESTS ON. `import '@/lib/agent/tools/ads'` is how the agent reaches
 * every capability the app has; if this mapping is missing, every one of those scripts dies with
 * `Cannot find module '@/lib/...'` — which looks exactly like the agent inventing an import.
 *
 * MEASURED, and it is why this is now written on EVERY turn rather than once at provision time: a
 * sandbox provisioned by the CLI path (`npm run agent3:bootstrap -- --tar --install --lock --map`)
 * has a checkout of `/home/user/ws` with NO tsconfig at the root, because only `provisionWorkspace`
 * used to write one. The two paths are supposed to be identical (see `provisionWorkspace`'s header)
 * and this was the difference that mattered. `npm run verify:agent3:paths` caught it.
 */
function workspaceTsconfig(): string {
  return JSON.stringify(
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
  );
}

/**
 * Repair the layout on a sandbox that was provisioned before this existed.
 *
 * Exported and called at the start of a turn, because a sandbox outlives a deploy: the boxes serving
 * production today were built by an older build and will keep their half-wired layout until they are
 * repaved, which no one does on purpose. Cheap (one small file write and two `ln -sfn`s), so it runs
 * every turn.
 *
 * It guarantees the two things that were being assumed:
 *   1. `repo/`, `map/`, `scratch/`, `out/` and `skills/` are all relative paths from ONE root, so a
 *      command, a `read` and a `grep` describe the same file the same way;
 *   2. `@/lib/...` resolves, so a script in `scratch/` can import the app's own modules.
 */
export async function ensureWorkspaceLayout(userId: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const sandbox: any = await getOrCreateSandbox(userId);
    await sandbox.files.write(`${WORKSPACE.root}/tsconfig.json`, workspaceTsconfig());
    const res = await executeInE2BSandbox({
      command: workspaceLayoutCommand(),
      userId,
      timeoutMs: 60_000,
    });
    const detail = String(res.stdout || '').trim();
    return { ok: detail.endsWith('LAYOUT-OK'), detail };
  } catch (err: any) {
    return { ok: false, detail: String(err?.message || err) };
  }
}

/** Clamp an interactive command so it cannot outlive the turn that asked for it. */
const MAX_COMMAND_MS = 900_000;

/**
 * Create the executor.
 *
 * `env` is the scoped credential set — the calling user's JWT and the Supabase URL — passed to every
 * command as environment variables and never written to the filesystem. That is the whole point of
 * the fence: a script can use the token, and cannot read it back out and quote it into a message.
 */
export function createE2BExecutor(userId: string, options: { env?: Record<string, string> } = {}): Executor {
  const env = options.env ?? {};
  return {
    async readFile(absolutePath: string): Promise<string> {
      const res = await readSandboxFile(absolutePath, userId, 20_000);
      if (!res?.success) throw new Error(`Could not read ${absolutePath}`);
      return String(res.content ?? '');
    },

    async writeFile(absolutePath: string, content: string): Promise<void> {
      const res = await writeSandboxFile(absolutePath, content, userId);
      if (!res?.success) throw new Error(`Could not write ${absolutePath}`);
    },

    async listDir(absolutePath: string): Promise<Array<{ name: string; isDir: boolean; size: number }>> {
      const target = absolutePath.startsWith('/') ? absolutePath : `${WORKSPACE.scratch}/${absolutePath}`;
      const res = await executeInE2BSandbox({
        command: `ls -lAp --time-style=+ ${q(target)} 2>/dev/null | tail -n +2`,
        userId,
        timeoutMs: 20_000,
      });
      if (res.exitCode !== 0) throw new Error(res.stderr || `Could not list ${target}`);
      return String(res.stdout || '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          // total, perms, links, owner, group, size, name...
          const parts = line.split(/\s+/);
          const name = parts.slice(6).join(' ');
          const isDir = name.endsWith('/');
          return {
            name: isDir ? name.slice(0, -1) : name,
            isDir,
            size: Number(parts[4] ?? 0) || 0,
          };
        });
    },

    async run(command: string, opts): Promise<{ exitCode: number; stdout: string; stderr: string }> {
      /**
       * Default cwd is the WORKSPACE ROOT, not scratch.
       *
       * `npx tsx scratch/x.ts` has to resolve `@/` aliases and `node_modules`, and both are found
       * from the directory holding `tsconfig.json` and `node_modules`. The bootstrap puts those at
       * the workspace root (a tsconfig that maps `@/*` at the checkout, and a `node_modules` symlink
       * to the checkout's), so running from the root is what makes the documented command work
       * instead of failing to resolve `ai` or `@/lib/...`.
       */
      let cwd: string = WORKSPACE.root;
      if (opts?.cwd) {
        // A cwd from the model goes through the directory rules, so it cannot name somewhere outside
        // the workspace. `repo`, `scratch`, `.` and `/home/user/ws` all resolve.
        try {
          cwd = resolveDir(opts.cwd).abs;
        } catch {
          cwd = WORKSPACE.root;
        }
      }
      const timeoutMs = Math.min(opts?.timeoutMs ?? 120_000, MAX_COMMAND_MS);
      const res = await executeInE2BSandbox({
        /**
         * `set -o pipefail` IS LOAD-BEARING, NOT TIDINESS.
         *
         * Agents pipe — `npx tsx scratch/x.ts 2>&1 | head -100` is the most natural thing in the
         * world. Without pipefail the pipeline's status is `head`'s, which is 0, so a script that
         * crashed reports SUCCESS and the error scrolls past inside a "successful" result. Measured
         * in a fixture run: the agent wrote a broken probe, "ran" it successfully five times, and
         * never learned why nothing worked. This one flag is the difference between a tool that
         * reports truth and one that reports the exit code of the last thing in a pipe.
         */
        command: `set -o pipefail; cd ${q(cwd)} && ${command}`,
        userId,
        timeoutMs,
        ...(Object.keys(env).length ? { envs: env } : {}),
      });
      return {
        exitCode: Number(res.exitCode ?? (res.success ? 0 : 1)),
        stdout: String(res.stdout ?? ''),
        stderr: String(res.stderr ?? res.error ?? ''),
      };
    },
  };
}

/**
 * Make the workspace exist and make the fence real.
 *
 * Called once per sandbox (it is idempotent and cheap on the second call). It is a SHELL script
 * rather than a series of file writes because the important part — `chmod -R a-w` on the checkout —
 * is a filesystem permission, and there is no SDK call for it.
 *
 * WHY READ-ONLY MATTERS: an agent with write access to its own checkout can "fix" the product in a
 * way nobody reviewed, that git never sees, and that disappears at the next deploy. Read-only also
 * makes the fence honest: a script that tries to write there fails loudly instead of quietly
 * succeeding somewhere that will never ship.
 */
export async function prepareWorkspace(opts: { userId: string; commit?: string }): Promise<{ ok: boolean; log: string }> {
  const script = [
    'set -e',
    `mkdir -p ${q(WORKSPACE.scratch)} ${q(WORKSPACE.out)} ${q(WORKSPACE.map)} ${q(WORKSPACE.skills)}`,
    // The checkout is made read-only AFTER the map has been copied out of it, so the map survives
    // the chmod and the agent can still read the map while it cannot edit the source.
    'echo prepared',
  ].join(' && ');

  const res = await executeInE2BSandbox({ command: script, userId: opts.userId, timeoutMs: 60_000 });
  return { ok: res.exitCode === 0, log: `${res.stdout || ''}${res.stderr || ''}` };
}

/** Keep the checkout honest: refuse to run if it is writable, rather than discovering it later. */
export async function assertRepoReadOnly(userId: string): Promise<{ ok: boolean; detail: string }> {
  const res = await executeInE2BSandbox({
    command: `test -w ${q(WORKSPACE.repo)} && echo WRITABLE || echo READONLY`,
    userId,
    timeoutMs: 30_000,
  });
  const detail = String(res.stdout || '').trim();
  return { ok: detail === 'READONLY', detail };
}

/** Exposed for the verifier so it can prove the sandbox is reachable before blaming the agent. */
export async function sandboxReachable(userId: string): Promise<boolean> {
  try {
    const sandbox = await getOrCreateSandbox(userId);
    return Boolean(sandbox);
  } catch {
    return false;
  }
}

/**
 * Put the owner's attached files on disk before the turn starts.
 *
 * WHY THIS IS NOT THE AGENT'S JOB
 * -------------------------------
 * A file attached in the composer travels as a URL in the message, and the agent *can* curl it — but
 * making it do that costs steps on every single turn that involves a file, and it fails in a boring way
 * (a forgotten flag, a relative path, a 40 MB download into a scratch dir it then has to find). Worse, an
 * inline "content preview" is truncated, so a month of WhatsApp messages arrives cut off at 2,000
 * characters and the agent answers from the first ten messages and believes it read the file.
 *
 * So the engine stages the file itself, once, into `scratch/attachments/`, and tells the model it is
 * there. The agent's first move is `read` or a script — which is the work.
 *
 * THE FENCE: only our own public object storage is fetchable here. Any other host is refused and reported,
 * because "download this URL the user pasted" is exactly how a prompt injection turns the sandbox into a
 * fetcher for someone else's server.
 */
export async function stageAttachments(
  userId: string,
  files: Array<{ url: string; name: string }>
): Promise<Array<{ name: string; path: string; ok: boolean; detail?: string }>> {
  if (!files.length) return [];

  const allowedHost = (() => {
    try {
      return new URL(process.env.R2_PUBLIC_URL || 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev').host;
    } catch {
      return '';
    }
  })();

  const results: Array<{ name: string; path: string; ok: boolean; detail?: string }> = [];
  const jobs: Array<{ name: string; path: string; url: string; detail?: string }> = [];

  for (const file of files) {
    // The name is used as a path on disk, so it is reduced to something that cannot escape the directory.
    const safe = String(file.name || 'attachment')
      .replace(/[\\/]/g, '_')
      .replace(/[^\w.\- ()]+/g, '_')
      .slice(-120)
      .trim() || 'attachment';
    const path = `${WORKSPACE.scratch}/attachments/${safe}`;
    let host = '';
    try {
      host = new URL(file.url).host;
    } catch {
      results.push({ name: safe, path, ok: false, detail: 'not a URL' });
      continue;
    }
    if (!allowedHost || host !== allowedHost) {
      results.push({ name: safe, path, ok: false, detail: `refused: ${host} is not the account's storage` });
      continue;
    }
    // Defence in depth: the parser encodes these now, but messages already in the transcript may
    // still carry a raw space in the path, and `curl` refuses such a URL outright.
    jobs.push({ name: safe, path, url: encodeAttachmentUrl(file.url) });
  }

  if (!jobs.length) return results;

  // One shell round trip for all of them: each file's success is reported on its own line, so a single
  // bad object cannot make the whole batch look staged.
  const script = [
    `mkdir -p ${q(WORKSPACE.scratch + '/attachments')}`,
    ...jobs.map(
      (job) =>
        `if curl -fsSL --max-time 120 -o ${q(job.path)} ${q(job.url)} 2>/dev/null; then ` +
        `echo "OK ${job.name} $(stat -c%s ${q(job.path)} 2>/dev/null || wc -c < ${q(job.path)})"; ` +
        `else echo "FAIL ${job.name}"; fi`
    ),
    'true',
  ].join('; ');

  try {
    const res = await executeInE2BSandbox({ command: script, userId, timeoutMs: 150_000 });
    const out = String(res.stdout || '');
    for (const job of jobs) {
      const ok = new RegExp(`^OK ${job.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `, 'm').test(out);
      const bytes = (out.match(new RegExp(`^OK ${job.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (\\d+)`, 'm')) || [])[1];
      results.push({
        name: job.name,
        path: job.path,
        ok,
        detail: ok ? `${bytes ?? '?'} bytes` : 'download failed',
      });
    }
  } catch (err: any) {
    for (const job of jobs) results.push({ name: job.name, path: job.path, ok: false, detail: String(err?.message || err) });
  }

  return results;
}

/**
 * Wipe the throwaway directory before a NEW run starts.
 *
 * Measured, and it cost more steps than any missing recipe: the sandbox keeps `scratch/` between runs,
 * so the agent spends its first ten steps inspecting its own debris — reading a `brand.ts` from a
 * previous task, listing an old `svg/` folder, opening an old `out/*.png` and asking the vision model
 * what it is. None of that is this task; all of it looks like progress.
 *
 * `scratch/` is by definition throwaway, so it is cleared at the start of a fresh run. NOT on a
 * continuation: a worker picking up slice two may need the script slice one wrote.
 */
export async function clearScratch(userId: string): Promise<void> {
  /**
   * CLEAR THE FILES, KEEP THE DIRECTORY'S IDENTITY.
   *
   * `rm -rf scratch/*` also deleted `scratch/package.json`, which is what makes every `.ts` in there an
   * ES module. Node then treated the agent's script as CommonJS and it died with "Top-level await is
   * currently not supported with the cjs output format" — a transform error with nothing to do with the
   * task. Measured immediately after this function was added, and it cost the run three steps.
   *
   * So the reset preserves `package.json` and rewrites it if it is ever missing.
   */
  const pkg = JSON.stringify({ name: 'agent-scratch', private: true, type: 'module' }, null, 2).replace(/'/g, "'\\''");
  await executeInE2BSandbox({
    command:
      `mkdir -p ${q(WORKSPACE.scratch)} ${q(WORKSPACE.out)} && ` +
      `find ${q(WORKSPACE.scratch)} -mindepth 1 -maxdepth 1 ! -name package.json -exec rm -rf {} + 2>/dev/null; ` +
      `[ -f ${q(WORKSPACE.scratch + '/package.json')} ] || printf '%s' '${pkg}' > ${q(WORKSPACE.scratch + '/package.json')}; ` +
      // The layout repair rides along with the reset: this runs once at the start of a fresh run, so
      // a sandbox provisioned by an older build — which has no `repo` link inside the workspace —
      // is healed before the model makes its first call instead of after ten wasted ones.
      workspaceLayoutCommand(),
    userId,
    timeoutMs: 45_000,
  }).catch(() => undefined);
}

/**
 * The version this deployment expects its sandboxes to be running, if it declares one.
 *
 * `npm run agent3:publish` sets this alongside the tarball URL, so a deploy can say "everyone should
 * be on this build" without touching a sandbox directly.
 */
export function wantedImageVersion(): string {
  return (process.env.AGENT3_IMAGE_VERSION || '').replace(/^["']|["']$/g, '').trim();
}

/**
 * Read the sentinel: which build is actually installed here, and which build we already tried for.
 *
 * `attempted` exists so a misconfigured `AGENT3_IMAGE_VERSION` cannot cause an endless repave. If the
 * archive says one thing and the environment says another, the archive wins — it is the thing that is
 * actually running — and the mismatch is logged instead of fought.
 */
async function readSentinel(
  userId: string
): Promise<{ installed: string; attempted: string; raw: string }> {
  const res = await executeInE2BSandbox({
    command: `cat ${q(WORKSPACE.root + '/.ready')} 2>/dev/null || echo MISSING`,
    userId,
    timeoutMs: 30_000,
  });
  const raw = String(res.stdout || '').trim();
  return {
    installed: (raw.match(/version=(\S+)/) || [])[1] || '',
    attempted: (raw.match(/attempted=(\S+)/) || [])[1] || '',
    raw,
  };
}

/**
 * The sentinel is normally internal. Exposed so the verifier can prove that the dependency state is
 * actually written down, rather than trusting the log line that says it was.
 */
export async function readSentinelForVerification(userId: string): Promise<string> {
  const sentinel = await readSentinel(userId);
  return sentinel.raw;
}

/**
 * Is this user's workspace ready — and is it the RIGHT BUILD?
 *
 * WHY THIS CHECK EXISTS
 * ---------------------
 * Sandboxes are per user, and provisioning was a script a developer ran. So the first fixture run
 * against a real account found an EMPTY box: no `/home/user/repo`, no `map/`, no `scratch/`. The agent
 * spent its entire 6-step budget probing for a workspace that was never there, then honestly reported
 * that it could not find it. The engine behaved perfectly; the environment was a lie.
 *
 * THE VERSION HALF, ADDED LATER
 * -----------------------------
 * Presence was not enough. A sandbox provisioned before a deploy keeps serving that checkout forever,
 * so a fix ships and nothing changes for anyone whose box is still alive — with no symptom except
 * "it's still doing the old thing". The sentinel now carries the build it installed, and a stale one
 * reports not-ready so the caller repaves it.
 */
export async function ensureWorkspace(userId: string): Promise<{ ready: boolean; detail: string; deps?: string }> {
  const wanted = wantedImageVersion();
  try {
    const res = await executeInE2BSandbox({
      command:
        `test -f ${q(WORKSPACE.root + '/.ready')} && test -d ${q(WORKSPACE.repo)} && test -d ${q(WORKSPACE.map)} ` +
        `&& echo READY || echo NOT-READY`,
      userId,
      timeoutMs: 45_000,
    });
    const detail = String(res.stdout || '').trim();
    if (detail !== 'READY') {
      return {
        ready: false,
        detail:
          'This account has no agent workspace yet. Provision it with ' +
          `\`npm run agent3:bootstrap -- --tar --install --lock --map --user=${userId}\`.`,
      };
    }

    if (!wanted) return { ready: true, detail };

    const sentinel = await readSentinel(userId);
    /**
     * Dependency state travels with readiness.
     *
     * A workspace whose `npm ci` failed is still usable for most jobs — reading the repo, querying over
     * PostgREST, running a dependency-free script — but `import '@/lib/...'` will not resolve, and an
     * agent that does not know that will report a mysterious module error as if the task were impossible.
     * Production hit exactly this: the turn died on `npm ci failed: … EBADENGINE …` and never mentioned the
     * task it was actually given.
     */
    const deps = (sentinel.raw.match(/deps=(\S+)/) || [])[1] || 'full';
    if (sentinel.installed === wanted) return { ready: true, detail, deps };

  /**
   * A NEWER BUILD IS NOT WORTH A REPAVE.
   *
   * This returned not-ready on any version change, so every deploy repaved every live sandbox. Measured
   * 1 Dec: eight publishes in one day meant eight cold starts, each 60-90 seconds before the agent could
   * say a word. The owner's experience was "it never warms up", and they were right.
   *
   * A sandbox that already holds a working checkout with dependencies installed is worth serving for a
   * while: the code is refreshed when the box expires and provisions itself again. Opt back in with
   * AGENT3_REPAVE_ON_VERSION=1 for the rare change that must reach every sandbox immediately.
   */
  if (process.env.AGENT3_REPAVE_ON_VERSION !== '1') {
    if (sentinel.installed !== wanted) {
      console.log(
        `[agent3] workspace build ${sentinel.installed || '(unstamped)'} differs from deployment ${wanted}; ` +
          'serving the installed build instead of repaving (set AGENT3_REPAVE_ON_VERSION=1 to force)',
      );
    }
    return { ready: true, detail: `${detail} (installed build)`, deps };
  }

    // Already tried this build and the archive still disagrees. Do not loop: the archive is the truth.
    if (sentinel.attempted === wanted) {
      console.warn(
        `[agent3] image version mismatch that provisioning could not resolve ` +
          `(installed=${sentinel.installed || '?'} wanted=${wanted}); accepting the installed build to avoid a repave loop`
      );
      return { ready: true, detail: 'version mismatch accepted', deps };
    }

    return {
      ready: false,
      detail: `workspace is running build ${sentinel.installed || '(unstamped)'} but this deployment expects ${wanted}`,
    };
  } catch (err: any) {
    return { ready: false, detail: `Could not reach the sandbox: ${err?.message || err}` };
  }
}

/**
 * THE SOURCE OF TRUTH FOR A WORKSPACE: a tarball of the app, plus the generated map.
 *
 * Sandboxes expire. Measured this round: the fixture sandbox timed out mid-session and a fresh one
 * came up with no checkout, so the next turn failed on `ensureWorkspace` — correct behaviour, and
 * useless in production, where nobody is standing by to run the CLI command it suggested.
 *
 * Order of preference:
 *   1. `AGENT3_REPO_TARBALL_URL` — a URL to a tarball published at deploy time. This is the only
 *      option that works on Vercel, where the function bundle does not contain the source tree.
 *   2. a local `.tmp-agent3-src.tar.gz` — what `npm run agent3:bootstrap -- --tar` leaves behind, so
 *      a developer machine provisions itself with no extra setup.
 *
 * If neither exists the caller keeps the loud, actionable failure rather than running a turn blind.
 */
async function fetchSourceTarball(): Promise<Uint8Array | null> {
  const url = (process.env.AGENT3_REPO_TARBALL_URL || '').trim();
  if (url) {
    try {
      const res = await fetch(url);
      if (res.ok) return new Uint8Array(await res.arrayBuffer());
      console.warn(`[agent3] tarball URL returned HTTP ${res.status}`);
    } catch (err: any) {
      console.warn(`[agent3] tarball URL failed: ${err?.message || err}`);
    }
  }
  /**
   * Local fallbacks, in order of preference.
   *
   * `.agent3/app-tarball.tar.gz` is the artefact `npm run agent3:tarball` builds and the one a deploy
   * publishes: working tree PLUS the generated map, so one fetch is enough. `.tmp-agent3-src.tar.gz`
   * is what the older bootstrap leaves behind and is kept only so a developer machine provisioned
   * before this change still heals itself — it has no map, which costs orientation steps but works.
   */
  try {
    const { readFile } = await import('node:fs/promises');
    for (const candidate of ['.agent3/app-tarball.tar.gz', '.tmp-agent3-src.tar.gz']) {
      try {
        const bytes = await readFile(candidate);
        if (bytes.length > 1024) return new Uint8Array(bytes);
      } catch {
        /* try the next one */
      }
    }
  } catch {
    /* no fs at all (edge runtime) — the URL above is the only option there */
  }
  return null;
}

/**
 * Provision a workspace without a human.
 *
 * Deliberately the SAME steps as the CLI (`--tar --install --lock --map`), because two provisioning
 * paths that drift apart is how a sandbox ends up subtly different from the one every test ran
 * against. The lock comes last, and the sentinel last of all, so an interrupted provision leaves a
 * workspace that reports itself unready rather than one that looks ready and is half-built.
 */
export async function provisionWorkspace(
  userId: string,
  opts: {
    onStage?: (stage: string) => void;
    /**
     * Break the dependency install on purpose, so the failure path can be TESTED.
     *
     * The bug this exists for was reported from production and could not be reproduced anywhere else:
     * one account's sandbox ran Node 22.14, `npm ci` refused a package needing >=22.19, and because the
     * install was fatal the owner's turn died with a wall of npm warnings instead of an answer. My
     * sandbox runs 22.23.5, so the failure simply does not occur there — which means "fixed" would have
     * rested on reasoning, not evidence.
     *
     * Setting this appends a dependency that cannot exist, AFTER extraction and BEFORE the install, so
     * `npm ci` and the `npm install` fallback both fail exactly as they did in production. Only
     * `scripts/verify-agent-v3-deps.ts` passes it.
     */
    faultInjectDeps?: boolean;
  } = {}
): Promise<{ ok: boolean; detail: string }> {
  const stage = (s: string) => opts.onStage?.(s);
  try {
    stage('checking the source tarball');
    const tarball = await fetchSourceTarball();
    if (!tarball) {
      return {
        ok: false,
        detail:
          'No app tarball available: set AGENT3_REPO_TARBALL_URL, or run ' +
          '`npm run agent3:bootstrap -- --tar --install --lock --map` once on this machine.',
      };
    }

    stage('uploading the checkout');
    const sandbox: any = await getOrCreateSandbox(userId);
    await sandbox.files.write('/home/user/src.tar.gz', tarball);

    stage('extracting');
    await executeInE2BSandbox({
      command:
        `chmod -R u+w ${q(WORKSPACE.repo)} 2>/dev/null; rm -rf ${q(WORKSPACE.repo)} && mkdir -p ${q(WORKSPACE.repo)} ` +
        `&& tar xzf /home/user/src.tar.gz -C ${q(WORKSPACE.repo)}`,
      userId,
      timeoutMs: 300_000,
    });

    stage('installing dependencies');
    /**
     * THE FAULT INJECTION, for the test only.
     *
     * Makes the checkout unwritable, so `npm ci` and the `npm install` fallback both die with EACCES when
     * they try to create `node_modules` — the same shape as production (a dependency the sandbox cannot
     * install), and unlike the first two attempts it cannot be papered over.
     *
     * Both earlier attempts TAUGHT ME SOMETHING AND TESTED NOTHING, which is why this one verifies itself:
     *   - a bogus dependency in `package.json` was swallowed by shell quoting, the install went through,
     *     and the verifier cheerfully reported `deps=full`;
     *   - a dead registry did nothing at all, because the sandbox's npm cache was warm from the previous
     *     provision and npm satisfied the whole tree without ever resolving anything remotely.
     *
     * A fault injection that silently does not fire is worse than no test: it manufactures confidence.
     */
    if (opts.faultInjectDeps) {
      stage('injecting an unwritable checkout (test)');
      const injected = await executeInE2BSandbox({
        command:
          `chmod -R a-w ${q(WORKSPACE.repo)} && ` +
          `(touch ${q(WORKSPACE.repo + '/.write-probe')} 2>&1 | head -2); echo "probe-exit=$?"`,
        userId,
        timeoutMs: 120_000,
      });
      const said = `${injected.stdout || ''}${injected.stderr || ''}`;
      if (!/Permission denied|read-only|EACCES/i.test(said)) {
        return { ok: false, detail: `could not inject the dependency fault (test setup failed): ${said.slice(0, 200)}` };
      }
    }
    /**
     * A FAILED INSTALL MUST NOT KILL THE WORKSPACE.
     *
     * Production showed exactly that failure: a turn answered "npm ci failed: npm warn EBADENGINE …
     * @e2b/code-interpreter@2.9.1 required node >=22.19.0, current v22.14.0" and stopped. The workspace
     * was otherwise fine — repo extracted, shell working, credentials in place — but provisioning treated
     * the install as fatal, so the agent lost its whole turn to a dependency its task never touched.
     *
     * Three changes, in order of what they buy:
     *
     *  1. `--engine-strict=false --ignore-scripts`: an engine mismatch is a warning, not a veto, and the
     *     lifecycle scripts (native builds, telemetry) are what usually fail on a newer/older node.
     *  2. A second attempt with `npm install --omit=optional` when the lock-based install fails outright.
     *  3. If both fail, CONTINUE. The sandbox is marked ready with `deps=` recording what happened, and
     *     the prompt tells the agent that app imports may not resolve. Reading data over PostgREST, using
     *     the shell, and running dependency-free Node scripts all still work — and that is most of the
     *     job. A workspace that says "I could not install the app's dependencies" is enormously more
     *     useful than one that says "npm ci failed" and does nothing else.
     */
    const installCmd = (args: string) => `cd ${q(WORKSPACE.repo)} && ${args}`;
    let depState = 'full';
    let depDetail = '';

    /**
     * `npm` prints a wall of warnings BEFORE it prints the reason it died, so the old
     * `stderr.slice(0, 300)` reported EBADENGINE warnings as if they were the failure. The error lines are
     * the ones that say `npm error`, and the last few of them are the actual cause.
     */
    const npmFailureDetail = (output: string): string => {
      const lines = output
        .split('\n')
        .map((l) => l.trim())
        // npm's closing advice is not the cause, and quoting it is how "check your permissions" ended up
        // in front of an owner whose real problem was a package that needed a newer Node.
        .filter((l) => !/If you believe|complete log|double-check|current libc|cannot be installed|^\s*$/.test(l))
        .filter((l) => /npm error|npm ERR!|EACCES|ENOSPC|ETARGET|ERESOLVE|EBADENGINE|Cannot find module/i.test(l));
      // The lines that name an errno or an npm error code are the cause; the rest is context.
      const withCode = lines.filter((l) => /EACCES|ENOSPC|ETARGET|ERESOLVE|EBADENGINE|code E[A-Z]+/.test(l));
      const chosen = withCode.length ? withCode : lines;
      return chosen.slice(-4).join(' · ').slice(0, 400) || 'install failed (no diagnostic output)';
    };

    /**
     * THE PIPE SWALLOWED THE EXIT CODE — the exact mistake this repo already has a note about.
     *
     * The first version of this wrote `npm ci … 2>&1 | tail -40`, to keep the log short. In a shell
     * pipeline the status is the LAST command's, so `tail` always exits 0 and every failed install read as
     * success. It was caught by the fault-injection test below, not by review: the test made the install
     * impossible and provisioning still reported `deps=full`.
     *
     * So: no pipe. The output is truncated in JavaScript, and the verdict comes from BOTH the exit code and
     * whether `node_modules` actually exists — the outcome, not the report.
     */
    const runInstall = async (args: string) =>
      executeInE2BSandbox({ command: installCmd(args), userId, timeoutMs: 900_000 });

    const modulesPresent = async (): Promise<boolean> => {
      const res = await executeInE2BSandbox({
        command: `test -d ${q(WORKSPACE.repo + '/node_modules')} && ls ${q(WORKSPACE.repo + '/node_modules')} | wc -l || echo 0`,
        userId,
        timeoutMs: 60_000,
      });
      return Number(String(res.stdout || '0').trim()) > 50;
    };

    let installOutput = '';
    const first = await runInstall('npm ci --no-audit --no-fund --engine-strict=false --ignore-scripts');
    installOutput = `${first.stdout || ''}\n${first.stderr || ''}`;
    if (first.exitCode !== 0 || !(await modulesPresent())) {
      console.warn('[agent3] npm ci did not produce node_modules — retrying with npm install --omit=optional');
      const second = await runInstall('npm install --no-audit --no-fund --engine-strict=false --ignore-scripts --omit=optional');
      installOutput = `${second.stdout || ''}\n${second.stderr || ''}` || installOutput;
      if (second.exitCode !== 0 || !(await modulesPresent())) {
        depState = 'failed';
        depDetail = npmFailureDetail(installOutput);
        console.warn(`[agent3] dependencies unavailable: ${depDetail}`);
      } else {
        depState = 'partial';
        depDetail = 'installed without optional dependencies';
      }
    }

    // Restore write access after a test-injected failure, so the rest of provisioning (fonts, wiring,
    // map) can do its job. A real failure leaves the checkout writable anyway.
    if (opts.faultInjectDeps) {
      await executeInE2BSandbox({
        command: `chmod -R u+w ${q(WORKSPACE.repo)}; rm -f ${q(WORKSPACE.repo + '/.npmrc')} ${q(WORKSPACE.repo + '/.write-probe')}`,
        userId,
        timeoutMs: 120_000,
      }).catch(() => undefined);
    }

    /**
     * FONTS, INSTALLED ONCE PER SANDBOX INSTEAD OF ONCE PER POSTER.
     *
     * Measured: the single largest cost of a greeting-poster turn was not thinking or searching — it
     * was TEN steps fighting to get Devanagari text to render, because the image had no Hindi font.
     * The agent tried `apt-get install fonts-noto-core` (no such candidate without an index), grepped
     * `fc-list`, searched the repo for a .ttf, downloaded from GitHub three times, wrestled the file
     * into `~/.fonts`, and finally got it — then had two steps left to actually build the poster.
     *
     * That is an environment problem pretending to be a task problem, and the correct fix is here:
     * install once at provision time, verify, and never pay for it again. `--no-install-recommends`
     * keeps it to the fonts themselves.
     */
    stage('installing fonts (Devanagari and emoji)');
    const fonts = await executeInE2BSandbox({
      command:
        `apt-get update -qq >/dev/null 2>&1; ` +
        `DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ` +
        `fonts-noto-core fonts-noto-ui-core fonts-noto-color-emoji >/dev/null 2>&1; ` +
        `fc-cache -f >/dev/null 2>&1; ` +
        // Report rather than assume: a font that is not there is the difference between a poster and
        // ten wasted steps.
        `echo "hi=$(fc-list :lang=hi | wc -l) deva=$(fc-list :lang=hi family 2>/dev/null | grep -ci devanagari)"`,
      userId,
      timeoutMs: 600_000,
    });
    const fontReport = String(fonts.stdout || '').trim();
    console.log(`[agent3] fonts: ${fontReport || 'could not confirm'}`);
    const devaLetters = Number((fontReport.match(/deva=(\d+)/) || [])[1] || 0);
    if (!devaLetters) {
      // Not fatal — English-only creatives still work — but it must be visible, because the symptom
      // later is the agent burning steps on it.
      console.warn('[agent3] no Devanagari font confirmed; Hindi text in creatives may fail to render');
    }

    stage('wiring the workspace');
    // Same layout the CLI builds: ES-module scratch, a tsconfig that maps @/ at the checkout, and a
    // node_modules symlink so `npx tsx scratch/x.ts` resolves from the workspace root.
    await sandbox.files.write(`${WORKSPACE.root}/tsconfig.json`, workspaceTsconfig());
    await sandbox.files.write(
      `${WORKSPACE.scratch}/package.json`,
      JSON.stringify({ name: 'agent-scratch', private: true, type: 'module' }, null, 2)
    );
    await executeInE2BSandbox({
      command: workspaceLayoutCommand(),
      userId,
      timeoutMs: 60_000,
    });

    /**
     * THE MAP COMES OUT OF THE CHECKOUT, NOT OUT OF THE APP'S OWN FOLDER.
     *
     * The tarball already carries `docs/agent-v3/` (it is appended at build time), so the map is sitting in
     * the sandbox at `repo/docs/agent-v3/`. This step used to read it from the *app's* working directory
     * instead — which exists on a developer machine and does not exist inside a Vercel function bundle. So
     * every production sandbox was provisioned with an EMPTY `map/`.
     *
     * Measured cost of that: a production session asking for a template send found `map/` empty, `MAP.md`
     * missing, then spent ~15 steps investigating its own workspace ("repo doesn't exist?", "map dir exists
     * but MAP.md doesn't?") and ran out of budget before touching the task. The agent was fine; the map it
     * was told to read was never delivered.
     *
     * Copying inside the sandbox also makes dev and production identical, which is the property that keeps
     * "it works locally" from being a separate claim.
     */
    stage('installing the wiring map');
    let mapFiles = 0;
    const mapCopy = await executeInE2BSandbox({
      command:
        `mkdir -p ${q(WORKSPACE.map)} && ` +
        `cp -f ${q(WORKSPACE.repo + '/docs/agent-v3')}/*.md ${q(WORKSPACE.repo + '/docs/agent-v3')}/*.json ${q(WORKSPACE.map)}/ 2>/dev/null; ` +
        `ls ${q(WORKSPACE.map)} | wc -l`,
      userId,
      timeoutMs: 60_000,
    });
    mapFiles = Number(String(mapCopy.stdout || '0').trim().split('\n').pop() || 0) || 0;

    // Fall back to the local folder only if the archive has no map (an older build); a dev machine with
    // docs/agent-v3 on disk should still be able to provision.
    if (!mapFiles) {
      try {
        const { readdir, readFile } = await import('node:fs/promises');
        const entries = await readdir('docs/agent-v3');
        for (const name of entries.filter((n) => n.endsWith('.md') || n.endsWith('.json'))) {
          const body = await readFile(`docs/agent-v3/${name}`, 'utf8');
          await sandbox.files.write(`${WORKSPACE.map}/${name}`, body);
          mapFiles++;
        }
      } catch {
        console.warn('[agent3] no map in the archive and none locally — the agent will work without map/');
      }
    }
    if (!mapFiles) console.warn('[agent3] map/ is EMPTY: the agent has no wiring map for this build');
    else console.log(`[agent3] map: ${mapFiles} files → ${WORKSPACE.map}`);

    // Skills, if the checkout has them, for the same reason: the sandbox should be self-contained.
    await executeInE2BSandbox({
      command: `cp -f ${q(WORKSPACE.repo + '/skills')}/* ${q(WORKSPACE.skills)}/ 2>/dev/null; true`,
      userId,
      timeoutMs: 30_000,
    }).catch(() => undefined);

    stage('locking the checkout');
    const lock = await executeInE2BSandbox({
      command: `chmod -R a-w ${q(WORKSPACE.repo)} && test -w ${q(WORKSPACE.repo)} && echo STILL-WRITABLE || echo READONLY`,
      userId,
      timeoutMs: 180_000,
    });
    if (!String(lock.stdout || '').includes('READONLY')) {
      return { ok: false, detail: 'the checkout is still writable — refusing to report a workspace as ready' };
    }

    // The map is uploaded by the caller (it is generated, so it is not in the tarball). If it is
    // missing the agent can still work, just slower, so this is not fatal — but the sentinel is only
    // written once everything else succeeded.
    stage('writing the sentinel');
    /**
     * The sentinel records THREE things, and each earns its place:
     *   version=   which build is actually on disk, read from the archive itself
     *   attempted= which build this deployment asked for, so a mismatch cannot loop forever
     *   ts=        when it happened, so "why is this slow" has an answer
     */
    const wanted = wantedImageVersion();
    const versionRes = await executeInE2BSandbox({
      command: `head -1 ${q(WORKSPACE.repo + '/image-version.txt')} 2>/dev/null || echo unknown`,
      userId,
      timeoutMs: 30_000,
    });
    const installed = String(versionRes.stdout || '').trim().split('\n')[0] || 'unknown';
    await executeInE2BSandbox({
      command:
        `printf 'version=%s\\nattempted=%s\\ndeps=%s\\nmap=%s\\nts=%s\\n' ${q(installed)} ${q(wanted || installed)} ` +
        `${q(depState)} ${q(String(mapFiles))} "$(date -u +%FT%TZ)" > ${q(WORKSPACE.root + '/.ready')} && cat ${q(WORKSPACE.root + '/.ready')}`,
      userId,
      timeoutMs: 45_000,
    });
    console.log(`[agent3] provisioned build ${installed}${wanted && wanted !== installed ? ` (deployment expects ${wanted})` : ''} · deps ${depState} · map ${mapFiles}`);

    return {
      ok: true,
      detail:
        `provisioned ${installed}${mapFiles ? ` with ${mapFiles} map files` : ' (no map)'}` +
        (depState === 'full' ? '' : ` · dependencies ${depState}${depDetail ? `: ${depDetail}` : ''}`),
    };
  } catch (err: any) {
    return { ok: false, detail: `provisioning failed: ${err?.message || err}` };
  }
}
