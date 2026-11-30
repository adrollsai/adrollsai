/**
 * Replaces the fail-open cron secret check with the fail-closed guard.
 *
 * THE BUG
 * -------
 * Fifteen cron routes guarded themselves with:
 *
 *     if (process.env.CRON_SECRET && cronSecret && cronSecret !== process.env.CRON_SECRET) return 401
 *
 * Every `&&` makes another way through:
 *
 *   - `CRON_SECRET` unset            → the whole check is skipped
 *   - no Authorization / ?cronSecret → `cronSecret` is null, so the check is skipped
 *
 * The second one is the killer: it means `curl https://app/api/cron/whatsapp-broadcasts` with NO
 * credentials passes **even when the secret is configured**. And the routes on that list are not
 * cosmetic — `recurring-debit` charges cards, `voice-caller/worker` phones real people,
 * `whatsapp-broadcasts` and `whatsapp-followup` message real customers, `auto-generate-video` spends
 * credits.
 *
 * This matters more for v3 than it did for v2: the agent has a shell. One `curl` from the sandbox was
 * enough to spend money or message every one of an owner's customers with no approval and no secret.
 *
 * THE FIX
 * -------
 * `lib/agent/harness/cron-auth.ts` already had the correct implementation — it returns 503 when
 * nothing is configured, 401 when the presented secret is wrong or missing, and it supports rotating
 * between two secrets without a 401 window. Fifteen routes simply never used it.
 *
 * The transform REPLACES the old conditional rather than adding a second check in front of it: two
 * checks that disagree is how the next person concludes the guard is optional.
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOT = process.cwd();
const CRON_DIR = join(ROOT, 'app', 'api', 'cron');

/**
 * The canonical fail-open shape, tolerant of indentation, quotes and semicolons.
 *
 * The body is `return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })` — which contains a
 * `}` of its own, so a `[^}]*` character class stops one brace too early and matches nothing. The first
 * version of this script therefore "fixed" zero routes while reporting confidently. Matching to the
 * closing brace on its own line is the shape these blocks actually have.
 */
const FAIL_OPEN =
  /[ \t]*if \(\s*process\.env\.CRON_SECRET\s*&&\s*(?:cronSecret\s*&&\s*)?cronSecret\s*!==\s*process\.env\.CRON_SECRET\s*\)\s*\{[\s\S]{0,600}?\n[ \t]*\}/g;

/**
 * The other two shapes in this repo, covered by one deliberately broad pattern:
 *
 *     if (process.env.CRON_SECRET && authHeader !== `Bearer ${process.env.CRON_SECRET}`)   // ×5
 *     if (process.env.CRON_SECRET && secret !== process.env.CRON_SECRET)                    // ceo-digest
 *
 * These fail open only when the environment variable is UNSET — narrower than the first shape, but
 * "unset in production" is precisely the misconfiguration nobody notices, and on
 * `voice-caller/worker` the consequence is ringing real customers. Broad on purpose, and applied only
 * inside `app/api/cron/`, where every handler takes a Request and a fail-closed check is always right.
 */
const FAIL_OPEN_ANY =
  /[ \t]*if \(\s*process\.env\.CRON_SECRET\s*&&[^)]*\)\s*\{[\s\S]{0,600}?\n[ \t]*\}/g;

const REPLACEMENT = `// FAIL-CLOSED CRON AUTH.
        //
        // This used to be \`if (process.env.CRON_SECRET && cronSecret && cronSecret !== process.env.CRON_SECRET)\`,
        // which skipped the check entirely when the secret was unset AND when the request simply carried
        // no Authorization header — so an unauthenticated GET passed even with the secret configured. On a
        // route that debits a card or messages every customer, "skipped" is the whole vulnerability.
        //
        // \`cronAuthGuard\` answers 503 when nothing is configured, 401 when the secret is missing or wrong,
        // and accepts both CRON_SECRET and CRON_SECRET_NEXT so a rotation does not 401 every cron job.
        {
            const denied = cronAuthGuard(request);
            if (denied) return denied as unknown as Response;
        }`;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) walk(full, out);
    else if (name === 'route.ts') out.push(full);
  }
  return out;
}

const changed: string[] = [];
const skipped: string[] = [];

for (const file of walk(CRON_DIR)) {
  const src = readFileSync(file, 'utf8');
  if (!/process\.env\.CRON_SECRET\s*&&/.test(src)) continue;

  const rel = relative(ROOT, file).split(sep).join('/');

  // The route must be able to name the request. Every one of these handlers takes `request` or `req`;
  // if it does not, this transform must not guess.
  const usesRequest = /\b(request|req)\b\s*:?\s*(Next)?Request/.test(src) || /await\s+req\.json|req\.url|request\.url/.test(src);
  const param = /request\s*:\s*(Next)?Request/.test(src) ? 'request' : /req\s*:\s*(Next)?Request/.test(src) ? 'req' : null;
  if (!param || !usesRequest) {
    skipped.push(`${rel} (cannot identify the Request parameter)`);
    continue;
  }

  let next = src;
  // Canonical shape first, then the broader pattern for the `authHeader !== Bearer ...` variants.
  let before = (next.match(FAIL_OPEN) ?? []).length;
  if (before) {
    next = next.replace(FAIL_OPEN, REPLACEMENT.replace(/\brequest\b/g, param));
  } else {
    before = (next.match(FAIL_OPEN_ANY) ?? []).length;
    if (before) next = next.replace(FAIL_OPEN_ANY, REPLACEMENT.replace(/\brequest\b/g, param));
  }
  if (!before) {
    skipped.push(`${rel} (no fail-open check matched)`);
    continue;
  }

  // Import the guard if it is not already there.
  if (!/cron-auth'/.test(next)) {
    const firstImportEnd = next.indexOf('\n', next.lastIndexOf("from '", next.indexOf('import')));
    const anchor = next.match(/^import[^\n]*\n/);
    if (!anchor) {
      skipped.push(`${rel} (no import block to extend)`);
      continue;
    }
    next = next.replace(anchor[0], `${anchor[0]}import { cronAuthGuard } from '@/lib/agent/harness/cron-auth';\n`);
  }

  if (next !== src) {
    writeFileSync(file, next, 'utf8');
    changed.push(`${rel} (${before} check${before === 1 ? '' : 's'})`);
  }
}

console.log(`\n── fail-open cron checks replaced ──`);
for (const c of changed) console.log(`  fixed   ${c}`);
if (skipped.length) {
  console.log(`\n── needs a human ──`);
  for (const s of skipped) console.log(`  skipped ${s}`);
}
console.log(`\n${changed.length} route(s) now fail closed.\n`);
