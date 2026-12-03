/**
 * THE AGENT'S WORK HAS TO OUTLIVE ITS SANDBOX.
 *
 * THE MEASURED FAILURE
 * --------------------
 * 3 Dec, session dc80e6ef ("create a brochure for my nobogent product in pdf"). The run went
 * 28 minutes across six slices. Somewhere before slice 5 the sandbox expired, and the agent's
 * own reasoning says what happened next:
 *
 *     "Now rebuild the HTML. I need to reconstruct brochure.html from scratch — the sandbox
 *      was recycled. I have the full content spec in the brief."
 *
 * It then reinstalled the PDF toolchain, re-fetched the fonts, re-made the logo and rewrote the
 * four pages. Bash calls per slice: 13, 19, 17, 21, 38 — the last slice is double because it was
 * rebuilding what the box had thrown away. The conversation resumed correctly the whole time
 * (the harness checkpoint works); only the WORK was lost, and the work is the point.
 *
 * WHY THE EARLIER FIX DID NOT COVER THIS
 * `3a74318f` fixed a different cause — every deploy repaving every live sandbox. That fix
 * deliberately serves a box "until the box expires", which encodes exactly the case that bit
 * here: expiry is still total loss.
 *
 * WHAT THIS DOES
 *   snapshot: tar the parts of /home/user the agent actually authored, and PUT it to R2.
 *   restore:  on a FRESH box, GET that tarball and unpack it before anything else runs.
 *
 * What is excluded, and why: `repo/` is the app checkout, `node_modules`, caches and the source
 * tarball are all re-provisioned by `provisionWorkspace`, so shipping them would make every
 * snapshot tens of megabytes for no benefit. What is kept is the agent's own output — `ws/`,
 * and any stray directory it made at /home/user (the brochure run used `/home/user/brochure`,
 * which is precisely the kind of work a fixed directory list would have missed).
 *
 * Everything here is best-effort. A snapshot that fails must never fail a turn that did the
 * work; the worst acceptable outcome is the old behaviour.
 */

import { HeadObjectCommand, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getR2Client, R2_BUCKET } from '@/utils/r2';

/**
 * Run one shell command in the account's sandbox.
 *
 * `createE2BExecutor` is imported LAZILY on purpose. The sandbox layer itself calls into this
 * module (so a fresh box can heal itself), and a static import would close a module cycle:
 * sandbox.ts -> work-snapshot.ts -> e2b-executor.ts -> sandbox.ts.
 *
 * Every command below opens with an explicit `cd /home/user`, because the executor prefixes its
 * own `cd <workspace root>` and the agent's work lives one level above that root.
 */
export type SandboxRunner = (command: string, timeoutMs: number) => Promise<string>;

async function defaultRunner(userId: string): Promise<SandboxRunner> {
  const { createE2BExecutor } = await import('./e2b-executor');
  return async (command, timeoutMs) => {
    const res = await createE2BExecutor(userId).run(command, { timeoutMs });
    return String(res.stdout ?? '');
  };
}

/** Everything under here is the agent's own scratch space. */
const HOME = '/home/user';
const TARBALL = '/tmp/agent-work.tar.gz';
/** Written inside the box once this box has had the snapshot unpacked into it. */
const RESTORED_MARKER = '/home/user/.work-restored';

/** Above this, do not bother: it is a sign the archive caught something it should not have. */
const MAX_SNAPSHOT_BYTES = 200 * 1024 * 1024;

export function workSnapshotKey(userId: string): string {
  return `agent3/work/${userId}/latest.tar.gz`;
}

/**
 * Tar what the agent authored.
 *
 * `--exclude` paths are relative to the `cd`, so they are anchored with `./`; a bare `repo`
 * would also match `ws/repo`. Symlinks are not followed (tar's default), which is what keeps
 * `ws/repo -> /home/user/repo` out of the archive.
 */
const TAR_COMMAND = [
  `cd ${HOME}`,
  `&& rm -f ${TARBALL}`,
  `&& tar czf ${TARBALL}`,
  `--exclude='./repo'`,
  `--exclude='./ws/repo'`,
  `--exclude='./ws/map'`,
  `--exclude='./ws/skills'`,
  `--exclude='*/node_modules'`,
  `--exclude='*/.git'`,
  `--exclude='./.cache'`,
  `--exclude='./.npm'`,
  `--exclude='./.local'`,
  `--exclude='./.config'`,
  `--exclude='./src.tar.gz'`,
  `--exclude='*.tar.gz'`,
  `. 2>/dev/null`,
  `; stat -c%s ${TARBALL} 2>/dev/null || echo 0`,
].join(' ');

/**
 * Save the agent's work to R2.
 *
 * Called at the end of every turn, which is the only moment the engine knows the work is in a
 * finished state — and a slice boundary is a turn boundary, so this covers exactly the point
 * where the brochure run lost its box.
 */
export async function snapshotAgentWork(
  userId: string,
): Promise<{ ok: boolean; bytes?: number; detail: string }> {
  try {
    const run = await defaultRunner(userId);
    const sizedOut = await run(TAR_COMMAND, 120_000);
    const bytes = Number(String(sizedOut || '').trim().split(/\s+/).pop() || 0);
    if (!Number.isFinite(bytes) || bytes <= 0) {
      return { ok: false, detail: 'nothing to archive (no writable work found in the sandbox)' };
    }
    if (bytes > MAX_SNAPSHOT_BYTES) {
      return {
        ok: false,
        detail: `work archive is ${Math.round(bytes / 1024 / 1024)}MB, too large to keep`,
      };
    }

    const client = getR2Client();
    const key = workSnapshotKey(userId);
    const url = await getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: 'application/gzip' }),
      { expiresIn: 600 },
    );

    // Upload from inside the box: the bytes never have to travel through the function.
    const putOut = await run(
      `curl -sS -X PUT -T ${TARBALL} -H 'Content-Type: application/gzip' '${url}' -o /tmp/put.out -w '%{http_code}' 2>&1 || echo CURL-FAILED`,
      180_000,
    );
    const code = String(putOut || '').trim().slice(-3);
    if (code !== '200') {
      return {
        ok: false,
        detail: `upload rejected (${code || 'no status'}): ${String(putOut).slice(0, 160)}`,
      };
    }

    console.log(`[work-snapshot] saved ${(bytes / 1024).toFixed(0)}KB of work for ${userId.slice(0, 8)}`);
    return { ok: true, bytes, detail: `saved ${Math.round(bytes / 1024)}KB` };
  } catch (err: any) {
    console.warn(`[work-snapshot] snapshot failed: ${err?.message || err}`);
    return { ok: false, detail: String(err?.message || err).slice(0, 200) };
  }
}

/** Does a snapshot exist for this account? A HEAD, so a restore costs nothing when there is none. */
export async function hasWorkSnapshot(userId: string): Promise<boolean> {
  try {
    await getR2Client().send(new HeadObjectCommand({ Bucket: R2_BUCKET, Key: workSnapshotKey(userId) }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Unpack the last snapshot into a box. Takes an explicit runner so the sandbox layer can call it
 * without recursing back through the executor it is already inside.
 *
 * Only meaningful on a NEW box: on a live one the files are already there and unpacking an old
 * archive over them would undo newer work. The caller decides that, and a marker inside the box
 * makes a second call in the same box a no-op.
 */
export async function restoreIntoBox(
  userId: string,
  run: SandboxRunner,
): Promise<{ ok: boolean; restored: boolean; detail: string }> {
  try {
    const exists = await hasWorkSnapshot(userId);
    if (!exists) return { ok: true, restored: false, detail: 'no snapshot for this account yet' };

    const url = await getSignedUrl(
      getR2Client(),
      new GetObjectCommand({ Bucket: R2_BUCKET, Key: workSnapshotKey(userId) }),
      { expiresIn: 600 },
    );

    const out = String(
      await run(
        `cd ${HOME} && ` +
          `if [ -f ${RESTORED_MARKER} ]; then echo ALREADY-RESTORED; ` +
          `else ` +
          `curl -fsSL '${url}' -o ${TARBALL} && tar xzf ${TARBALL} -C ${HOME} && touch ${RESTORED_MARKER} && echo RESTORED; ` +
          `fi 2>&1 || echo RESTORE-FAILED`,
        180_000,
      ),
    ).trim();

    if (out.includes('RESTORED') && !out.includes('ALREADY')) {
      console.log(`[work-snapshot] restored the previous work into the new sandbox for ${userId.slice(0, 8)}`);
      return { ok: true, restored: true, detail: 'unpacked the last work snapshot' };
    }
    if (out.includes('ALREADY-RESTORED')) {
      return { ok: true, restored: false, detail: 'this sandbox already carries the work' };
    }
    console.warn(`[work-snapshot] restore did not confirm: ${out.slice(0, 200)}`);
    return { ok: false, restored: false, detail: out.slice(0, 200) || 'restore did not confirm' };
  } catch (err: any) {
    console.warn(`[work-snapshot] restore failed: ${err?.message || err}`);
    return { ok: false, restored: false, detail: String(err?.message || err).slice(0, 200) };
  }
}

/** Convenience wrapper for callers that already sit outside the sandbox layer. */
export async function restoreAgentWork(
  userId: string,
): Promise<{ ok: boolean; restored: boolean; detail: string }> {
  const run = await defaultRunner(userId);
  return restoreIntoBox(userId, run);
}
