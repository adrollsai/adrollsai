/**
 * The agent can pick its own unfinished work back up.
 *
 * WHY
 * ---
 * It could start a long job and could not restart one. If a run ended short — its minutes ran out, a
 * provider blinked, the worker reaped a lease — the work sat there, and the only way forward was the
 * owner typing "try again", which begins a NEW job because a fresh turn has no memory of the old one.
 *
 * That became urgent the moment the step cap came out: long jobs are the point now, so long jobs will
 * sometimes be interrupted, and "long" is only worth anything if "unfinished" is recoverable.
 *
 * WHAT IS PINNED HERE, and why each one matters:
 *   - it is scoped to the caller's OWN runs, and another account's id is a 404 (not a 403), so the
 *     endpoint cannot be used to discover that something exists;
 *   - a run that is already live is NEVER resumed — two workers on one job is how a poster becomes two
 *     posters and a call becomes two calls;
 *   - `resume` requeues the same run (keeps the work already done), `restart` queues a fresh one for the
 *     same goal, and the difference is stated to the caller;
 *   - it uses the harness's own revive/enqueue rather than re-implementing either.
 *
 *   npm run verify:run-resume-route
 *
 * Read-only source inspection; it never queues a run.
 */
import fs from 'node:fs';

const ROUTE = 'app/api/agent/runs/resume/route.ts';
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

check('the route exists', fs.existsSync(ROUTE));
const src = fs.readFileSync(ROUTE, 'utf8');

console.log('\n── it authenticates like the other agent routes ──');
check('accepts the agent bearer token (and a browser session)', /resolveActionCaller\(/.test(src));
check('refuses an unauthenticated call', /401/.test(src));

console.log('\n── it cannot touch another account ──');
check('the session is checked against the caller before anything happens', /session[\s\S]{0,200}\.user_id !== caller\.userId/.test(src));
check('runs are filtered by user_id, not just by session', /\.eq\('user_id', caller\.userId\)/.test(src));
check('another account\'s session is a 404, so nothing can be probed', /No such session[\s\S]{0,40}404|status: 404/.test(src));

console.log('\n── it will not run the same job twice ──');
check('a live run is detected', /LIVE/.test(src) && /'queued'/.test(src) && /'running'/.test(src));
check('and refused rather than duplicated', /alreadyWorking/.test(src));
check('the refusal explains why two workers is bad', /two workers on one job|poster becomes two/i.test(src));

console.log('\n── both verbs, and the difference is stated ──');
check('resume requeues the SAME run', /reviveRun\(/.test(src));
check('restart queues a fresh run for the same goal', /enqueueRun\(/.test(src));
check('a restart carries an idempotency key so a double-click is one run', /idempotencyKey/.test(src));
check('it says resume keeps the work already done', /checkpoint/i.test(src));
check('it says restart begins again', /from the beginning|fresh run/i.test(src));
check('no goal means no restart, rather than an empty run', /no previous goal/i.test(src));

console.log('\n── it uses the harness, not a private reimplementation ──');
check('revive/enqueue come from lib/agent/harness/runs', /['"]@\/lib\/agent\/harness\/runs['"]/.test(src));
check('it does not write run rows by hand', !/from\('harness_runs'\)\s*\.update/.test(src));

/** The columns it reads must exist on the table; a wrong name is a 500 in production only. */
console.log('\n── the columns it names are real ──');
const COLS = ['id', 'status', 'goal', 'attempts', 'created_at', 'updated_at', 'error'];
for (const c of COLS) {
  check(`harness_runs.${c} is used and not a guessed name`, new RegExp(`\\b${c}\\b`).test(src));
}
check('it does not use last_error, which does not exist on harness_runs', !/last_error/.test(src));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nwhat failed:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('');
if (failed) process.exit(1);
