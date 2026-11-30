/**
 * Proves a QUEUED run executes on the v3 engine — the automated half of the product.
 *
 * WHY THIS IS SEPARATE FROM THE FIXTURES
 * --------------------------------------
 * The fixture runner goes through `runEngineSessionTurn`, which claims its own run and finishes it.
 * The worker does neither: it is handed a run somebody else enqueued (a routine, the morning
 * briefing, a continuation), it must not finish it, and it has no browser session to borrow a
 * credential from. Those three differences are the whole risk of the port, and none of them is
 * exercised by a fixture.
 *
 * So this enqueues a real run, executes one slice exactly as `scripts/worker.ts` does, and checks
 * the things that would break silently:
 *
 *   - the instruction is found on the run (the bug that dead-lettered 36 runs over 11 days)
 *   - a scoped token is minted, because the sandbox is useless without one
 *   - the slice returns a status the worker's retry/backoff logic can act on
 *   - the slice did NOT finish the run itself (the worker owns that, and a double finish would
 *     overwrite a `queued` continuation with `completed`)
 *   - an answer actually landed in the session log
 *
 *     npm run verify:agent3:worker -- --user=<uuid>
 */
const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const { createSession, loadEvents } = await import('../lib/agent/harness/store');
  const { createClaimedRun, finishRun, getRun } = await import('../lib/agent/harness/runs');
  const { executeEngineSlice, mintScopedToken } = await import('../lib/agent/engine/worker');

  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });
  const worker = 'engine-v3-verify';

  console.log('\n── the credential the worker has to mint ──');
  let token = '';
  try {
    token = await mintScopedToken(db, userId);
  } catch (e: any) {
    check('a scoped token can be minted server-side', false, e?.message);
  }
  if (token) {
    check('a scoped token can be minted server-side', token.split('.').length === 3, 'JWT shape');
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    check('the token belongs to the run owner', claims.sub === userId, `sub=${String(claims.sub).slice(0, 8)}`);
    check('the token is short-lived', Number(claims.exp) - Math.floor(Date.now() / 1000) < 7200, `exp in ${Math.round((claims.exp - Date.now() / 1000) / 60)} min`);
  }

  console.log('\n── a queued run, drained as the worker drains it ──');
  const session = await createSession(db, userId, { title: 'verify:agent3 worker' });
  if (!session) throw new Error('could not open a session');

  const goal = 'How many leads do I have right now? Answer in one short line and name the number.';
  const claimed = await createClaimedRun(db, { sessionId: session.id, userId, goal, worker, leaseSeconds: 600 });
  if (!claimed.ok) throw new Error(`could not claim a run: ${claimed.reason}`);
  const run = claimed.run;
  console.log(`  run ${String(run.id).slice(0, 8)} claimed (goal on the row: "${goal.slice(0, 40)}…")\n`);

  const started = Date.now();
  const result = await executeEngineSlice(db, run, { worker, budgetMs: 240_000, maxSteps: 10 });
  const elapsed = Math.round((Date.now() - started) / 1000);
  check('the slice returned a status the worker can act on', ['completed', 'queued', 'failed', 'cancelled', 'dead'].includes(result.status), `status=${result.status} steps=${result.steps} in ${elapsed}s`);
  check('the slice did not dead-letter a run it could read', result.status !== 'dead', result.error || 'ok');

  const after = await getRun(db, String(run.id), userId);
  check(
    'the slice did NOT finish the run itself',
    after?.status === 'running',
    `run status is "${after?.status}" — the worker owns finishRun`
  );

  const events = (await loadEvents(db, session.id, 0)) as any[];
  const answered = events.filter((e) => e.type === 'assistant.text' && String(e?.data?.text || '').trim().length > 0);
  check('an answer landed in the durable log', answered.length > 0, `${answered.length} assistant.text event(s)`);
  const said = String(answered[answered.length - 1]?.data?.text || '');
  console.log(`\n  answer: ${said.slice(0, 260).replace(/\n+/g, ' ')}\n`);

  // Finish it the way the worker would, so the run is not left leased.
  await finishRun(db, String(run.id), worker, { status: 'completed' }).catch(() => null);
  const finished = await getRun(db, String(run.id), userId);
  check('the worker can finish the run afterwards', finished?.status === 'completed', `status=${finished?.status}`);

  try { await db.from('harness_sessions').delete().eq('id', session.id); } catch { /* cleanup is best-effort */ }

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('worker verification failed:', e?.message || e);
  process.exit(1);
});

/** Marks this file as a MODULE.
 *
 * Without an import/export at top level TypeScript treats a .ts file as a GLOBAL script, so its
 * rgs, lag, check, passed and ailed land in the global scope and collide with the same
 * names in every other standalone script in this folder. esbuild bundles each file alone and never
 * noticed, which is exactly why the project-wide typecheck — the one with the 8 GB heap — is the
 * only place this shows up.
 */
export {};
