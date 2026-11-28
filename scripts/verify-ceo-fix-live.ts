/**
 * LIVE, READ-ONLY proof of the CEO find → fix loop against production data.
 *
 * It reads every business that has a daily job, builds the day's findings exactly as the report does,
 * and executes the fix list in REHEARSAL mode (dryRun) so the same guards that run in production run
 * here and nothing is written. What it proves that a fixture cannot:
 *
 *   - the new source reads (dead adverts, switched-off jobs, waiting enquiries, stopped campaigns,
 *     team load, pages) work against the real columns, and a broken column shows up as a silence
 *     rather than a crash or a fake zero;
 *   - the ids in every fix are real ids from that account;
 *   - the executors' ownership checks hold on real rows;
 *   - nothing is written: the rehearsal says so per action.
 *
 *   npm run verify:ceo-fix-live
 */
import fs from 'node:fs';
import path from 'node:path';

function readEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const file of ['.env.local', '.env.production.local']) {
    const full = path.resolve(file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
      if (/^\s*#/.test(line) || !line.includes('=')) continue;
      const at = line.indexOf('=');
      const key = line.slice(0, at).trim();
      if (!key || env[key]) continue;
      env[key] = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

const env = readEnv();
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;

if (!url || !serviceKey) {
  console.error('needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local');
  process.exit(1);
}

const { createClient } = await import('@supabase/supabase-js');
const { analyseDay, describeFixAction } = await import('../lib/agent/ceo-findings');
const { gatherDayMetrics, supabaseMetricsReader, windowFor } = await import('../lib/agent/ceo-metrics');
const { planFixActions, runFixActions } = await import('../lib/agent/ceo-fix');

const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

const { data: routines, error } = await admin
  .from('business_routines')
  .select('user_id, timezone, enabled')
  .limit(500);
if (error) {
  console.error('routines could not be read:', error.message);
  process.exit(1);
}

// One row per business, so a business with three jobs is reported once.
const businesses = Array.from(new Map((routines ?? []).map((row: any) => [row.user_id, row])).values());
console.log(`${businesses.length} business(es) with a daily job\n`);

let fixable = 0;
let rehearsed = 0;
let failed = 0;

for (const business of businesses as any[]) {
  const userId = String(business.user_id);
  const window = windowFor(new Date(), business.timezone || 'Asia/Kolkata');
  let line = `${userId.slice(0, 8)}  `;
  try {
    const { metrics, missing } = await gatherDayMetrics(supabaseMetricsReader(admin, userId), window);
    const findings = analyseDay(metrics);
    const withActions = findings.filter((finding) => (finding.actions?.length ?? 0) > 0);
    fixable += withActions.length;

    const sources = metrics.sources ?? {};
    line +=
      `${findings.length} finding(s), ${withActions.length} fixable` +
      ` | dead adverts ${sources.deadCampaigns?.length ?? 0}` +
      `, jobs off ${(sources.dailyJobs ?? []).filter((job) => !job.enabled).length}` +
      `, waiting ${sources.waitingEnquiries?.length ?? 0}` +
      `, stopped campaigns ${sources.stoppedBroadcasts?.length ?? 0}` +
      `, team ${sources.teamLoad?.length ?? 0}` +
      `, pages ${sources.socials?.connected ?? 0}` +
      `, connection ${sources.connection?.verdict ?? 'ok'}` +
      (missing.length ? ` | not measured: ${missing.join(', ')}` : '');
    console.log(line);

    for (const finding of findings) {
      console.log(`    • [${finding.severity}] ${finding.id}: ${finding.title}`);
      if ((finding.actions?.length ?? 0) === 0) continue;
      const actions = planFixActions(finding);
      for (const action of actions) console.log(`        → ${describeFixAction(action)}`);

      // The rehearsal: same code path, same guards, no writes.
      const rehearsal = await runFixActions(admin, userId, actions, { dryRun: true });
      for (const result of rehearsal.results) {
        rehearsed++;
        if (!result.ok) {
          failed++;
          console.log(`        ✗ ${result.kind}: ${result.detail}`);
        } else {
          console.log(`        ✓ ${result.kind}: ${result.detail}`);
        }
      }
    }
  } catch (error: any) {
    console.log(`${line}ERROR ${String(error?.message ?? error)}`);
    failed++;
  }
}

console.log(`\n${fixable} fixable finding(s); ${rehearsed} action(s) rehearsed, ${failed} could not be applied as planned.`);
if (failed > 0) {
  console.log('\nA planned action that cannot be applied is a bug in the plan, not in the account.');
  process.exitCode = 1;
} else {
  console.log('Every planned fix passed its own checks against real rows. Nothing was written.');
}
