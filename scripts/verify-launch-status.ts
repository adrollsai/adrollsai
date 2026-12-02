/**
 * verify:launch-status — a funnel that says "paused" must actually be created paused.
 *
 * Two kinds of check:
 *   1. the resolver, on every shape a caller may send it;
 *   2. the WIRING, read out of the source files — because the bug was never in the
 *      resolver, it was in a route that dropped the value and a route that hardcoded
 *      ACTIVE. A unit test that only tested the resolver would have passed while the
 *      funnel still launched live.
 *
 * Run: npm run verify:launch-status
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  resolveLaunchStatus,
  resolveLaunchStatusFromBody,
  type LaunchStatus,
} from '../lib/ads/launch-status';

let failed = 0;
let checked = 0;

function check(label: string, actual: unknown, expected: unknown) {
  checked += 1;
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    failed += 1;
    console.error(`  FAIL  ${label}\n        expected ${e}\n        actual   ${a}`);
  }
}

const ROOT = process.cwd();
const readRaw = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/**
 * Source with comments removed.
 *
 * The wiring checks look for a hardcoded value; a file that DOCUMENTS the old bug in a
 * comment must not read as still having it. Comments are not code, so they are stripped
 * before the assertions run.
 */
function read(rel: string): string {
  return readRaw(rel)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// ─── 1. The resolver ───────────────────────────────────────────────────────
console.log('\nresolver');
const cases: Array<[string, unknown, string]> = [
  ['true means paused', true, 'PAUSED'],
  ['false means active', false, 'ACTIVE'],
  ['"PAUSED"', 'PAUSED', 'PAUSED'],
  ['"paused"', 'paused', 'PAUSED'],
  ['"ACTIVE"', 'ACTIVE', 'ACTIVE'],
  ['"live"', 'live', 'ACTIVE'],
  ['"true"', 'true', 'PAUSED'],
  ['"1"', '1', 'PAUSED'],
  ['"0"', '0', 'ACTIVE'],
  ['{startPaused:true}', { startPaused: true }, 'PAUSED'],
  ['{paused:false}', { paused: false }, 'ACTIVE'],
  ['{status:"PAUSED"}', { status: 'PAUSED' }, 'PAUSED'],
  ['{start_status:"paused"}', { start_status: 'paused' }, 'PAUSED'],
];
for (const [label, input, expected] of cases) {
  check(label, resolveLaunchStatus(input, 'ACTIVE').status, expected as LaunchStatus);
}

check('absent means the fallback (active)',
  resolveLaunchStatus(undefined, 'ACTIVE'), { status: 'ACTIVE', stated: false });
check('absent on a paused fallback',
  resolveLaunchStatus(null, 'PAUSED').status, 'PAUSED');

// A typo must NOT quietly become a live campaign.
const typo = resolveLaunchStatus('pause', 'ACTIVE');
check('"pause" is refused, not defaulted', Boolean(typo.rejection), true);
check('the refusal says what to send',
  /PAUSED|ACTIVE/.test(typo.rejection || ''), true);

// ─── 2. Nested body shapes ─────────────────────────────────────────────────
console.log('\nrequest bodies');
check('top level startPaused',
  resolveLaunchStatusFromBody({ startPaused: true }).status, 'PAUSED');
check('nested launch object',
  resolveLaunchStatusFromBody({ launch: { startPaused: true } }).status, 'PAUSED');
check('nested wins over absent top level',
  resolveLaunchStatusFromBody({ campaign_name: 'x', launch: { status: 'PAUSED' } }).status, 'PAUSED');
check('top-level status honoured',
  resolveLaunchStatusFromBody({ status: 'PAUSED' }).status, 'PAUSED');
check('nothing said means active',
  resolveLaunchStatusFromBody({ campaign_name: 'x' }).status, 'ACTIVE');
check('a bad nested value is refused',
  Boolean(resolveLaunchStatusFromBody({ launch: { startPaused: 'maybe' } }).rejection), true);

// ─── 3. The wiring, read from source ───────────────────────────────────────
console.log('\nwiring');
const launchRoute = read('app/api/meta-ads/launch-campaign/route.ts');
const remarketingRoute = read('app/api/meta-ads/launch-remarketing/route.ts');
const processor = read('utils/campaign-processor.ts');
const statusLib = read('lib/ads/launch-status.ts');

check('launch route resolves the status from the body',
  launchRoute.includes('resolveLaunchStatusFromBody(data'), true);
check('launch route puts the status in the job payload',
  /status:\s*launch\.status/.test(launchRoute), true);
check('launch route refuses an unrecognised status',
  launchRoute.includes('launch.rejection'), true);
check('launch route echoes the status back',
  launchRoute.includes('startStatus: launch.status'), true);

check('remarketing route no longer hardcodes ACTIVE',
  remarketingRoute.includes("status: 'ACTIVE'"), false);
check('remarketing route uses the resolved status at every level',
  (remarketingRoute.match(/status:\s*launchStatus/g) || []).length, 3);
check('remarketing route resolves from the body',
  remarketingRoute.includes('resolveLaunchStatusFromBody(data'), true);

check('the processor still reads payload.status',
  processor.includes('(payload as any).status'), true);
check('the processor applies it to campaign, ad set and ad',
  (processor.match(/status:\s*launchStatus/g) || []).length, 3);

check('the resolver refuses unknown values',
  statusLib.includes('rejection'), true);

// ─── 4. The processor's two-level status contract ──────────────────────────
console.log('\nprocessor contract');
check('PAUSED is honoured only when asked for',
  processor.includes("=== 'PAUSED' ? 'PAUSED' : 'ACTIVE'"), true);
// The real spend-safety invariant: no creation site may pin a status of its own, or a
// "paused" launch comes out half-armed.
check('the processor hardcodes no ACTIVE at any creation site',
  /status:\s*'ACTIVE'/.test(processor), false);

// ─── 5. Can the callers that need these doors actually open them? ──────────
//
// Both spend routes must be reachable by a Bearer caller AND gated by an approval, and the
// campaign read must be reachable at all — otherwise the funnel can be created but not read
// back, or read back but not created.
console.log('\ncaller reachability');
const campaignsRoute = read('app/api/meta-ads/campaigns/route.ts');
const jobStatusRoute = read('app/api/meta-ads/campaign-job-status/route.ts');

check('campaign read accepts a Bearer caller',
  campaignsRoute.includes('requireUser(request)'), true);
check('campaign read no longer authenticates from a cookie it may never receive',
  campaignsRoute.includes('supabase.auth.getUser()'), false);
check('campaign read scopes itself with the service client after authorising',
  campaignsRoute.includes('serviceAdmin()'), true);

check('job status accepts a Bearer caller',
  jobStatusRoute.includes('requireUser(request)'), true);

check('launch-campaign gates spend on an approval',
  launchRoute.includes("requireApprovalFor(supabaseAdmin, actionAuth, 'ad_spend')"), true);
check('launch-remarketing gates spend on an approval',
  remarketingRoute.includes("requireApprovalFor(supabaseAdmin, actionAuth, 'ad_spend')"), true);
check('launch-remarketing no longer authenticates from a cookie alone',
  remarketingRoute.includes('clientSupabase.auth.getUser()'), false);
check('launch-remarketing resolves cookie or Bearer',
  remarketingRoute.includes('resolveActionCaller(request, supabaseAdmin)'), true);
check('both spend routes refuse an unapproved reach with 403',
  [launchRoute, remarketingRoute].every((src) => src.includes('approvalRequired: true')), true);

// ─── 6. The gate must not be defeated by which client answers ──────────────
//
// `utils/supabase/server.ts` now answers `auth.getUser()` from a Bearer token, so a token
// caller used to be classified as a cookie session — and a cookie session needs no approval.
// The credential has to decide, not the client.
console.log('\napproval gate');
const guard = readRaw('lib/agent/engine/approval-guard.ts');

check('the guard reads the Authorization header before touching the cookie client',
  guard.indexOf("request.headers.get('authorization')") >= 0 &&
    guard.indexOf("request.headers.get('authorization')") <
      guard.indexOf("await import('@/utils/supabase/server')"),
  true);
check('a cookie session is still consent',
  guard.includes("if (caller.via === 'cookie') return { ok: true }"), true);
check('a token caller is reported as bearer, never as cookie',
  guard.includes("via: 'bearer'"), true);

console.log(`\n${checked - failed}/${checked} checks passed`);
if (failed > 0) {
  console.error(`\n${failed} FAILED — a launch that says "paused" may still go live.\n`);
  process.exit(1);
}
console.log('launch status OK\n');
