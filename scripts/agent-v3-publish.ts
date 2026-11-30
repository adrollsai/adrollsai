/**
 * Publishes the sandbox image so a fresh machine can provision itself in production.
 *
 * WHY THIS IS A SCRIPT AND NOT A NOTE IN THE README
 * ------------------------------------------------
 * `provisionWorkspace` needs a tarball. On a developer machine it finds one on disk; in production a
 * Vercel function bundle contains neither the source tree nor `docs/`, so the only thing it can use is
 * a URL. Without that URL the first turn for every new or expired sandbox fails — and it fails with a
 * message that looks like the agent's fault, which is the worst kind of production failure.
 *
 * So this does the two steps nobody remembers to do by hand, together, and verifies both:
 *
 *   1. build the tarball (working tree + generated map) and upload it to R2;
 *   2. set AGENT3_REPO_TARBALL_URL on the Vercel project, then read it back to prove it landed.
 *
 *     npm run agent3:publish              # build, upload, set the env var, verify
 *     npm run agent3:publish -- --dry-run # build and print what it would do
 *
 * The env var is set for production/preview/development together: a preview deployment serving a real
 * tenant needs a workspace too, and a preview without one is a broken agent pretending to be a test.
 */
import { readFileSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const dryRun = process.argv.includes('--dry-run');

/** A stable key on purpose: the latest build is always at the same URL, so nothing needs updating. */
const KEY = 'agent3/app-tarball.tar.gz';

function sh(cmd: string, args: string[], opts: { env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync(cmd, args, { encoding: 'utf8', env: { ...process.env, ...(opts.env || {}) } });
}

async function main() {
  console.log('\n── 1. build the tarball ──');
  // Rebuilding here rather than reusing whatever is on disk: a stale artefact that omits this
  // morning's deletions is exactly how a sandbox ends up running code that no longer exists.
  sh('node', ['.tmp-agent3-tarball.mjs']);
  const size = statSync('.agent3/app-tarball.tar.gz').size;
  console.log(`  .agent3/app-tarball.tar.gz — ${(size / 1024 / 1024).toFixed(1)} MB`);

  // Fail before uploading if the artefact is missing the engine or the map — the same check a
  // provisioned sandbox would trip over later, caught here where it is cheap.
  try {
    sh('node', ['.tmp-agent3-tarball.mjs', '--check']);
  } catch (err: any) {
    console.error('  the tarball failed its own --check; refusing to publish it');
    process.exit(1);
  }

  console.log('\n── 2. upload to R2 ──');
  const { R2_BUCKET, R2_PUBLIC_URL, r2 } = await import('../utils/r2');
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const body = readFileSync('.agent3/app-tarball.tar.gz');
  const publicUrl = `${R2_PUBLIC_URL.replace(/\/$/, '')}/${KEY}`;

  if (dryRun) {
    console.log(`  [dry-run] would PUT s3://${R2_BUCKET}/${KEY} (${(body.length / 1024 / 1024).toFixed(1)} MB)`);
    console.log(`  [dry-run] would set AGENT3_REPO_TARBALL_URL=${publicUrl}`);
    return;
  }

  await r2.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: KEY,
      Body: body,
      ContentType: 'application/gzip',
      // Long-lived: this is an app image, not user content, and it is overwritten on each publish.
      CacheControl: 'public, max-age=3600',
    })
  );
  console.log(`  uploaded s3://${R2_BUCKET}/${KEY}`);
  console.log(`  public URL: ${publicUrl}`);

  // Prove it is fetchable rather than assuming. A 404 here is the difference between a working
  // provision and every new tenant hitting "no agent workspace yet".
  const head = await fetch(publicUrl, { method: 'HEAD' });
  console.log(`  reachable: HTTP ${head.status} · ${head.headers.get('content-length') || '?'} bytes`);
  if (!head.ok) {
    console.error('  the uploaded object is not publicly readable — provisioning would fail');
    process.exit(1);
  }

  console.log('\n── 3. set it on the Vercel project ──');
  const token = process.env.VERCEL_TOKEN;
  const projectId = process.env.VERCEL_PROJECT_ID;
  if (!token || !projectId) {
    console.log('  VERCEL_TOKEN / VERCEL_PROJECT_ID not set — set this manually:');
    console.log(`  AGENT3_REPO_TARBALL_URL=${publicUrl}`);
    return;
  }

  const api = 'https://api.vercel.com';
  const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  /**
   * THE BUILD STAMP GOES WITH THE URL.
   *
   * `AGENT3_REPO_TARBALL_URL` says where the image is; `AGENT3_IMAGE_VERSION` says which build it is.
   * Sandboxes compare the version they installed against this, so a deploy actually reaches users
   * whose workspace was already built — otherwise a fix ships and every existing sandbox keeps serving
   * yesterday's code with no symptom except "it's still doing the old thing".
   *
   * Read from the archive that was just built, so the two cannot disagree.
   */
  const { readFileSync: readVer } = await import('node:fs');
  const imageVersion = readVer('.agent3/image-version.txt', 'utf8').split('\n')[0].trim();
  console.log(`  image version: ${imageVersion}`);

  const ENV_KEYS = [
    { key: 'AGENT3_REPO_TARBALL_URL', value: publicUrl },
    { key: 'AGENT3_IMAGE_VERSION', value: imageVersion },
  ];

  // Vercel has no upsert: an existing key must be removed before it can be recreated, and a failed
  // creation would otherwise leave the project with NO value at all.
  const existingRes = await fetch(`${api}/v9/projects/${projectId}/env?decrypt=false`, { headers: auth });
  const existing: any = await existingRes.json().catch(() => ({}));
  for (const { key } of ENV_KEYS) {
    for (const e of (existing?.envs || []).filter((x: any) => x.key === key)) {
      const del = await fetch(`${api}/v9/projects/${projectId}/env/${e.id}`, { method: 'DELETE', headers: auth });
      console.log(`  removed existing ${key} — HTTP ${del.status}`);
    }
  }

  for (const { key, value } of ENV_KEYS) {
    const create = await fetch(`${api}/v10/projects/${projectId}/env`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ key, value, type: 'encrypted', target: ['production', 'preview', 'development'] }),
    });
    const created: any = await create.json().catch(() => ({}));
    console.log(`  ${key}: HTTP ${create.status}${created?.error ? ` — ${created.error.message}` : ''}`);
    if (!create.ok) process.exit(1);
  }

  const verifyRes = await fetch(`${api}/v9/projects/${projectId}/env?decrypt=false`, { headers: auth });
  const verify: any = await verifyRes.json().catch(() => ({}));
  for (const { key } of ENV_KEYS) {
    const now = (verify?.envs || []).find((e: any) => e.key === key);
    console.log(`  verified ${key}: ${now ? now.target?.join(',') : 'MISSING'}`);
    if (!now) process.exit(1);
  }

  console.log('\n── done ──');
  console.log('  A fresh or expired sandbox now provisions itself from this URL.');
  console.log('  Redeploy for the running functions to pick up the new variable.');
}

main().catch((err) => {
  console.error('\npublish failed:', err?.message || err);
  process.exit(1);
});
