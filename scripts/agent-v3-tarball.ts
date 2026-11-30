/**
 * Builds the ONE tarball the sandbox provisioning downloads in production.
 *
 * WHY A SEPARATE ARTEFACT
 * -----------------------
 * `git archive HEAD` gives the committed source, but not the generated wiring map — it is built, not
 * committed. On a developer machine that does not matter, because provisioning uploads `docs/agent-v3`
 * separately from disk. In production it matters a great deal: a Vercel function bundle contains
 * neither the source tree nor `docs/`, so `provisionWorkspace` would have nothing to upload and the
 * first turn on a fresh sandbox would fail for a reason that looks like the agent's fault.
 *
 * So the deploy publishes one file: the committed tree WITH the map inside it, at a URL that
 * `AGENT3_REPO_TARBALL_URL` points at. Provisioning then works from a single fetch.
 *
 * The tar is built without `git archive`'s gzip so the map can be appended with `tar -r` afterwards —
 * a gzip stream cannot be appended to, which is the whole trick.
 *
 *     npm run agent3:tarball            # writes .agent3/app-tarball.tar.gz
 *     npm run agent3:tarball -- --check # verify an existing one has what provisioning needs
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';

const OUT_DIR = '.agent3';
const BASE_TAR = `${OUT_DIR}/app.tar`;
const FINAL = `${OUT_DIR}/app-tarball.tar.gz`;
const MAP_DIR = 'docs/agent-v3';

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: 'utf8' });
}

if (process.argv.includes('--check')) {
  try {
    const list = sh('tar', ['tzf', FINAL]);
    const lines = list.split('\n');
    const hasEngine = lines.some((l) => l.includes('lib/agent/engine/workspace.ts'));
    const hasMap = lines.some((l) => l.includes('docs/agent-v3/MAP.md'));
    const hasPkg = lines.some((l) => l.trim() === 'package.json' || l.includes('./package.json'));
    console.log(`  engine sources : ${hasEngine ? 'ok' : 'MISSING'}`);
    console.log(`  wiring map     : ${hasMap ? 'ok' : 'MISSING — the agent will orient by exploration'}`);
    console.log(`  package.json   : ${hasPkg ? 'ok' : 'MISSING — npm ci cannot run'}`);
    console.log(`  entries        : ${lines.filter(Boolean).length}`);
    if (!hasEngine || !hasPkg) process.exit(1);
  } catch (err: any) {
    console.error(`cannot read ${FINAL}: ${err?.message || err}`);
    process.exit(1);
  }
} else {
  console.log('── building the provisioning tarball ──');
  mkdirSync(OUT_DIR, { recursive: true });

  const commit = sh('git', ['rev-parse', '--short', 'HEAD']).trim();
  /**
   * BUILT FROM THE WORKING TREE, NOT FROM HEAD.
   *
   * `git archive HEAD` looked like the honest choice — the tarball is a deploy artefact, so it should
   * be the commit. It is wrong in both directions while work is in progress:
   *
   *   - it OMITS untracked files, so `lib/agent/engine/*` and `app/api/agent/v3` were missing and the
   *     `--check` below caught it: a sandbox provisioned from that tarball would have had no engine;
   *   - it INCLUDES deleted files, so the v2 chat route and `tools/delegation.ts` — removed this
   *     round — would have come back to life inside every sandbox.
   *
   * `git ls-files -co --exclude-standard` is exactly the working tree: tracked files plus untracked
   * ones that are not ignored, and nothing that has been deleted. That is what the sandbox should
   * receive, and it is what every test this round actually ran against.
   */
  const fileList = sh('git', ['ls-files', '-co', '--exclude-standard'])
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    /**
     * Never include this script's own outputs.
     *
     * `.agent3/` is untracked and not ignored, so the working-tree listing picked up the tarball that
     * was being written — and tar refused with a circular-file error while it was still half built.
     * The esbuild bundles (`.tmp-*`) are build noise for the same list.
     */
    .filter((l) => !l.startsWith('.agent3/') && !l.startsWith('.tmp-'))
    /**
     * AND ONLY WHAT IS ACTUALLY ON DISK.
     *
     * `git ls-files -c` lists the INDEX, so a tracked-but-deleted file still appears — in this repo
     * `scripts/check_campaign_details.js` was exactly that. Handing that name to tar aborts the whole
     * archive with "Couldn't visit directory", naming an empty path, which reads like a tar bug rather
     * than a missing file. The tarball should contain what is on disk, which is also what every test
     * against the sandbox actually ran.
     */
    .filter((l) => existsSync(l));
  const gone = sh('git', ['ls-files', '-co', '--exclude-standard'])
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith('.agent3/') && !l.startsWith('.tmp-') && !existsSync(l));
  if (gone.length) console.log(`  skipped ${gone.length} tracked-but-deleted: ${gone.slice(0, 3).join(', ')}`);
  const listPath = `${OUT_DIR}/files.txt`;
  const { writeFileSync: writeList } = await import('node:fs');
  writeList(listPath, fileList.join('\n'), 'utf8');

  sh('tar', ['-cf', BASE_TAR, '-T', listPath]);
  console.log(`  working tree (${fileList.length} files, HEAD ${commit}) → ${BASE_TAR}`);

  /**
   * The map is appended, not committed, because it is generated from the same commit — committing it
   * would mean two artefacts that can disagree, and the agent trusts the map to describe the code it
   * is standing on.
   */
  let mapFiles: string[] = [];
  try {
    mapFiles = readdirSync(MAP_DIR).filter((f) => f.endsWith('.md') || f.endsWith('.json'));
  } catch {
    console.error(`  no ${MAP_DIR}/ — run \`npm run agent3:map\` first`);
    process.exit(1);
  }
  if (mapFiles.length) {
    sh('tar', ['-rf', BASE_TAR, MAP_DIR]);
    console.log(`  appended ${mapFiles.length} map files from ${MAP_DIR}`);
  }

  /**
   * THE IMAGE'S OWN IDENTITY, INSIDE THE IMAGE.
   *
   * Without this the sandbox has no way to know which build it is running, so a workspace provisioned
   * before a deploy keeps serving that code forever — the agent reads yesterday's source and behaves
   * like yesterday's agent, with no symptom except "the fix didn't work".
   *
   * The version lives in the archive rather than in an environment variable because the archive IS the
   * thing being identified: whatever is installed can be read back and compared, and the two can never
   * disagree. A timestamp is included so two builds of the same commit still differ.
   */
  const version = `${commit}-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}`;
  const versionFile = `${OUT_DIR}/image-version.txt`;
  {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(
      versionFile,
      `${version}\nbuilt=${new Date().toISOString()}\ncommit=${commit}\nfiles=${fileList.length}\n`,
      'utf8'
    );
  }
  // `-C` puts it at the archive ROOT, so provisioning can read one predictable path.
  sh('tar', ['-rf', BASE_TAR, '-C', OUT_DIR, 'image-version.txt']);
  console.log(`  stamped ${version} into the image`);

  /**
   * Compress with Node's zlib, not the `gzip` binary.
   *
   * Windows has no `gzip` on PATH — it has `tar.exe`, which is why the append above worked and this
   * step did not. Reaching for a shell tool that only exists on one platform is how a build step
   * works on the machine it was written on and nowhere else.
   */
  const { gzipSync } = await import('node:zlib');
  const { readFileSync, writeFileSync } = await import('node:fs');
  const raw = readFileSync(BASE_TAR);
  writeFileSync(FINAL, gzipSync(raw, { level: 9 }));
  console.log(`  compressed ${(raw.length / 1024 / 1024).toFixed(1)} MB → ${(statSync(FINAL).size / 1024 / 1024).toFixed(1)} MB`);
  const size = statSync(FINAL).size;
  console.log(`  ${FINAL} — ${(size / 1024 / 1024).toFixed(1)} MB`);
  console.log(`\nPublish it and point AGENT3_REPO_TARBALL_URL at the URL; provisioning then needs`);
  console.log(`nothing else on the machine it runs on.`);
}
