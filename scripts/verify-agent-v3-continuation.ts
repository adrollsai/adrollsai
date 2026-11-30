/**
 * Proves that a turn which runs out of room CONTINUES instead of dying.
 *
 * THE COMPLAINT THIS ANSWERS
 * --------------------------
 * "If the agent runs for long and the session breaks, is everything lost?" Before this, the honest
 * answer was partly yes: a chat turn that hit its step budget was finished as `completed`, so the task
 * simply stopped. The durable machinery to carry on existed the whole time — the run queue, the cron
 * worker, `harness_reap_runs` — the chat path just never handed the run over.
 *
 * It does now: a budget-stop puts the run back as `queued`, and the worker picks it up.
 *
 * WHAT THIS ASSERTS
 *   - a turn given a tiny budget stops with stopReason `steps`
 *   - its closing message says it is carrying on, NOT "retry"
 *   - the run's status is `queued`, not `completed`
 *   - a worker slice then claims that run and advances it, so the transcript keeps growing
 *   - completed steps survived, so nothing was lost in between
 *
 *     npm run verify:agent3:continuation -- --user=<uuid>
 */
const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  ok ? passed++ : failed++;
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const { createSession, loadEvents } = await import('../lib/agent/harness/store');
  const { createClaimedRun, finishRun, getRun } = await import('../lib/agent/harness/runs');
  const { runEngineOnClaimedRun } = await import('../lib/agent/engine/session');
  const { executeEngineSlice, mintScopedToken } = await import('../lib/agent/engine/worker');

  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });
  const worker = 'engine-v3-continuation-test';

  const session = await createSession(db, userId, { title: 'verify: continuation' });
  if (!session) throw new Error('could not open a session');

  const userJwt = await mintScopedToken(db, userId);
  const prompt =
    'Two answers, each with the number you read: (1) how many leads do I have in total, and (2) how many have pipeline_stage "Contacted"?';

  const claimed = await createClaimedRun(db, { sessionId: session.id, userId, goal: prompt, worker, leaseSeconds: 600 });
  if (!claimed.ok) throw new Error(`could not claim: ${claimed.reason}`);
  const firstRunId = String(claimed.run.id);

  console.log('\n── a turn deliberately given almost no room ──');
  const bounded = await runEngineOnClaimedRun({
    supabase: db,
    userId,
    sessionId: session.id,
    prompt,
    userJwt,
    worker,
    tenant: { businessName: 'Test Business' },
    // Two steps cannot answer that, which is the point: it must stop honestly and queue the rest.
    maxSteps: 2,
    run: { id: firstRunId, session_id: session.id },
  });

  check('the turn stopped on its step budget', bounded.stopReason === 'steps', `stopReason=${bounded.stopReason} steps=${bounded.steps}`);
  check(
    'it says it is carrying on, not "retry"',
    /carrying on in the background/i.test(bounded.text) && !/retry/i.test(bounded.text),
    bounded.text.slice(0, 120),
  );

  const afterFirst = await getRun(db, firstRunId, userId);
  check("the run is QUEUED, not completed", afterFirst?.status === 'queued', `status=${afterFirst?.status}`);
  check('its continuation counter moved', Number(afterFirst?.continuations ?? 0) > 0, `continuations=${afterFirst?.continuations}`);

  const eventsAfterFirst = (await loadEvents(db, session.id, 0)) as any[];
  const stepsBefore = eventsAfterFirst.filter((e) => e.type === 'tool.result').length;
  check('the work it did before stopping is saved', stepsBefore > 0, `${stepsBefore} tool results in the log`);

  console.log('\n── the background worker picks it up and carries on ──');
  const slice = await executeEngineSlice(db, afterFirst as any, { worker, budgetMs: 240_000, maxSteps: 12 });
  check('the worker could execute the queued run', ['completed', 'queued'].includes(slice.status), `status=${slice.status} steps=${slice.steps}`);

  const eventsAfterWorker = (await loadEvents(db, session.id, 0)) as any[];
  const stepsAfter = eventsAfterWorker.filter((e) => e.type === 'tool.result').length;
  check('the transcript grew, so work continued across the handoff', stepsAfter > stepsBefore, `${stepsBefore} → ${stepsAfter} tool results`);

  const answers = eventsAfterWorker.filter((e) => e.type === 'assistant.text' && String(e?.data?.text || '').trim());
  const lastAnswer = String(answers[answers.length - 1]?.data?.text || '');
  console.log(`\n  continued answer: ${lastAnswer.slice(0, 260).replace(/\n+/g, ' ')}\n`);
  check('a real answer was produced by the continued work', lastAnswer.length > 20, `${lastAnswer.length} chars`);

  await finishRun(db, firstRunId, worker, { status: 'completed' }).catch(() => null);

  // Clean up only what this test created.
  try {
    await db.from('harness_events').delete().eq('session_id', session.id);
    await db.from('harness_sessions').delete().eq('id', session.id);
  } catch { /* best effort */ }

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('continuation verification failed:', e?.message || e);
  process.exit(1);
});

/** Marks this file as a MODULE so its top-level names do not join the global scope. */
export {};
