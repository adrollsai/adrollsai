/**
 * A call that happened must appear in the call history — recording or no recording.
 *
 * THE REPORT BEHIND THIS
 * ----------------------
 * "Nothing has dialled for 34 days." The newest `call_logs` row for the account was 27 October, so the
 * agent's own honest conclusion was that the dialer was dead, and the handoff was written on that
 * basis. It was wrong, and the wrongness is worth recording because it is the exact shape of a
 * reporting bug being mistaken for a product bug:
 *
 *   production runtime log, 30 Nov 13:22-13:31, for the SAME account
 *     [VOBIZ HELPER] Initiating outbound call to +918427101137 from +917965480799 (User: 2f62a259-...)
 *     [VOBIZ HELPER] Outbound call created successfully! UUID: 05312cef-...
 *     [VOBIZ STATUS] Received status for lead cb6ad888-...: status=completed, duration=8s
 *     [CREDITS HELPER] Deducted ... from user 2f62a259-... for calling
 *
 *   ...and in the database, that same day: 178 call_logs rows across ten tenants, **0** for that one.
 *
 * The cause was one level of nesting in `app/api/voice/vobiz/status-callback/route.ts`: the call_logs
 * write lived inside `if (recordingUrl)`. No recording, no row. Since a busy line, a no-answer and a
 * short call never produce audio, the call history could only ever list the calls that got through —
 * and for an account whose recording fetch fails, not even those.
 *
 * WHAT IS ASSERTED
 * ----------------
 * 1. The carrier-status mapping, because `call_logs.status` holds exactly three values and a fourth
 *    one would render as "connected" in the CRM.
 * 2. That the write is no longer nested inside the recording branch. This is the whole fix: a gate on
 *    the mapping alone would pass while the call site stayed inside the `if`.
 *
 *   npm run verify:call-history
 */
import fs from 'node:fs';
import { outcomeFromCarrierStatus } from '../lib/automation/call-log-sync';

let passed = 0;
let failed = 0;
const failures: string[] = [];
function check(name: string, ok: boolean | string, detail = ''): void {
  if (ok === true) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    failures.push(`${name}${ok === false ? '' : `: ${ok}`}`);
    console.log(`  FAIL  ${name}${ok === false ? '' : ` — ${ok}`}${detail ? ` ${detail}` : ''}`);
  }
}

console.log('\n── the carrier status maps onto a value the CRM understands ──');
const cases: Array<[string, string]> = [
  ['completed', 'CONNECTED'],
  ['in-progress', 'CONNECTED'],
  ['answered', 'CONNECTED'],
  ['hangup', 'CONNECTED'],
  ['busy', 'NOT_CONNECTED'],
  ['no-answer', 'NOT_CONNECTED'],
  ['timeout', 'NOT_CONNECTED'],
  ['rejected', 'NOT_CONNECTED'],
  ['failed', 'NOT_CONNECTED'],
  ['cancelled', 'NOT_CONNECTED'],
  ['', 'NOT_CONNECTED'],
];
for (const [input, want] of cases) {
  check(`"${input || '(empty)'}" → ${want}`, outcomeFromCarrierStatus(input) === want, outcomeFromCarrierStatus(input));
}
check('only the three values the table already holds are ever produced', (() => {
  const allowed = new Set(['CONNECTED', 'NOT_CONNECTED', 'MISSED']);
  const inputs = ['completed', 'busy', 'failed', 'weird-new-status', '', 'REJECTED'];
  const bad = inputs.map(outcomeFromCarrierStatus).filter((v) => !allowed.has(v));
  return bad.length ? `produced ${[...new Set(bad)].join(', ')}` : true;
})());

console.log('\n── the write is not nested inside the recording branch ──');
const ROUTE = 'app/api/voice/vobiz/status-callback/route.ts';
const source = fs.readFileSync(ROUTE, 'utf8');
const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const logCallSite = code.indexOf('logCallOutcome(supabaseAdmin');
const recordingBranch = code.indexOf('if (recordingUrl) {');
const attachSite = code.indexOf('attachRecordingToCallLog(');

check('the callback writes a call log at all', logCallSite > 0, logCallSite > 0 ? '' : `logCallOutcome not found in ${ROUTE}`);
check(
  'it writes BEFORE the recording branch, so the branch cannot gate it',
  logCallSite > 0 && recordingBranch > 0 && logCallSite < recordingBranch,
  `logCallOutcome@${logCallSite} vs if(recordingUrl)@${recordingBranch}`
);
check(
  'the recording attach is still the optional one, inside that branch',
  attachSite > recordingBranch && recordingBranch > 0,
  `attachRecordingToCallLog@${attachSite}`
);
check(
  'every terminal carrier status is covered, not just "completed"',
  /isTerminalStatus/.test(code) && /'no-answer'/.test(code) && /'busy'/.test(code) && /'rejected'/.test(code)
);
check(
  'a bookkeeping failure cannot break the carrier callback',
  /call log write failed/.test(code)
);

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nwhat failed:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('');
if (failed) process.exit(1);
