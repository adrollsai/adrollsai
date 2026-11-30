/**
 * The agent must be predictable, bounded and cheap — and that has to be provable.
 *
 * Every rule here was written because a measured session broke it:
 *   - a 604-line instruction book with FOUR different answers to "how many questions may I ask?",
 *     so one session asked none and the next asked four;
 *   - two opposed rules about narrating work, in the same prompt;
 *   - the clock at line 5, which invalidated the prompt cache (17.9k tokens + every schema) on
 *     every turn — fresh input costs 50x cached input;
 *   - one tool result of 57,678 characters, re-sent on every later step;
 *   - `build_ad_creative_prompt` called five times in one turn, and six tables probed with four
 *     wrong column guesses — none of which any prompt instruction prevented.
 *
 *   npm run verify:agent-discipline
 */
import fs from 'node:fs';
import { budgetToolResult, callKey, createTurnGuard, looksFruitless } from '../lib/agent/harness/turn-guard';

let pass = 0;
let fail = 0;
/** Set below, once we know whether the v2 runner this gate reads is still on disk. */
let runnerGone = false;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else {
    fail++;
    const why = detail || (runnerGone ? 'reads lib/agent/harness/runner.ts, which no longer exists' : '');
    console.log(`FAIL  ${name}${why ? `  — ${why}` : ''}`);
  }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const orchestrator = fs.readFileSync('lib/agent/orchestrator.ts', 'utf8');

/**
 * `lib/agent/harness/runner.ts` NO LONGER EXISTS, AND THIS GATE HAS TO SAY SO IN WORDS.
 *
 * It was deleted in 701dc928 when the v3 engine (`lib/agent/engine/`) replaced the v2 harness runner.
 * Seven assertions below read its source text, so a bare `fs.readFileSync` now throws ENOENT and the
 * gate dies with a Node stack trace — which reads like a broken script rather than what it is: a gate
 * pointed at a file that was deliberately removed, and a real decision nobody has made yet.
 *
 * The decision, stated here so the next person does not have to rediscover it: `createTurnGuard`,
 * `wrapToolsWithIdempotency` and `computeActiveTools` are now DEAD CODE — nothing in `lib/` or `app/`
 * calls them; v3 enforces the same discipline structurally instead (`wanderNudge`'s repeat-call and
 * empty-search brakes and the deadline brake in `lib/agent/engine/loop.ts`, and the proof gate in
 * `lib/agent/engine/proof.ts`, all covered by `npm run verify:agent3`). So those seven assertions
 * describe wiring that no longer runs; they should be repointed at the v3 equivalents or retired by
 * someone who will check each one, and until that happens this gate reports the gap instead of
 * crashing and instead of quietly passing.
 */
const RUNNER_PATH = 'lib/agent/harness/runner.ts';
const runnerMissing = !fs.existsSync(RUNNER_PATH);
runnerGone = runnerMissing;
const runner = runnerMissing ? '' : fs.readFileSync(RUNNER_PATH, 'utf8');
if (runnerMissing) {
  console.log(`\n!! ${RUNNER_PATH} does not exist — the v2 harness runner was replaced by lib/agent/engine/.`);
  console.log('   The assertions that read it are REPORTED AS FAILED below, not skipped: a gate that');
  console.log('   silently skips is how "the agent is disciplined" gets asserted about dead code.\n');
} else {
  console.log(`\n(reading ${RUNNER_PATH} — the v2 harness runner is back; the seven runner assertions are live again)\n`);
}

head('1. The clock is not in the cacheable prefix');

{
  const nowAt = orchestrator.indexOf('parts.push(renderNowBlock(profile?.timezone))');
  const firstPromptPush = orchestrator.indexOf('You are Nobogent Harness');
  const joined = orchestrator.indexOf('const systemPrompt = parts.join');
  check('the clock is still rendered', nowAt > 0, 'the model must know what time it is');
  check(
    'the clock is at the END of the prompt, after every rule',
    nowAt > firstPromptPush && nowAt < joined,
    'one changing line at the top made the whole instruction book uncacheable',
  );
}

head('2. One rule about questions, not four');

{
  const rules = [
    /Ask at most ONE question/,
    /ask the 2-4 questions/,
    /Ask at most two questions/,
    /ask ONE short question/,
  ].filter((re) => re.test(orchestrator));
  check('none of the four conflicting phrasings remain', rules.length === 0, `${rules.length} left`);
  check('one canonical rule exists', /ASK ONCE — THE SINGLE RULE ABOUT QUESTIONS/.test(orchestrator));
  check(
    'and the other places point at it instead of restating a different number',
    /see ASK ONCE/.test(orchestrator) && /there is one rule about questions — ASK ONCE/.test(orchestrator),
  );
  check(
    'the interrupting unit is named: one batch, not one question',
    /ONE batch, then stop and wait/.test(orchestrator),
  );
}

head('3. One rule about narrating, not two that contradict');

{
  check('the old opposed heading is gone', !/WORKING OUT LOUD — the person is watching/.test(orchestrator));
  check('a single narration rule exists', /NARRATION — ONE RULE/.test(orchestrator));
  check(
    'it settles both halves: one line before work, never inside the answer',
    /at most ONE short line saying what you are about to check/.test(orchestrator) &&
      /THE FINAL ANSWER IS CLEAN/.test(orchestrator),
  );
}

head('4. The tool surface cannot grow without bound');

{
  check('the unbounded sub-agent is not registered', !/\.\.\.createDelegationTool\(\)/.test(orchestrator), 'spawn_dynamic_subagent');
  check('nor imported', !/from '\.\/tools\/delegation'/.test(orchestrator));
  check(
    'a tool the model has used becomes inline for the rest of the turn',
    /discovery\.used/.test(runner) && /discovery\.tools\[name\] = guardedTools\[name\]/.test(runner),
    'the second use should be one call, not find + call',
  );
  check(
    'the active set is declared per step, so unused schemas are not sent',
    /prepareStep: async \(/.test(runner) && /activeTools: computeActiveTools\(\)/.test(runner),
    'one prepareStep, doing steering and the toolbox together',
  );
  check(
    'and there is exactly one prepareStep, because two would be a type error and a silent override',
    (runner.match(/prepareStep:/g) || []).length === 1,
  );
  const turnLimits = fs.readFileSync('lib/agent/turn-limits.ts', 'utf8');
  check(
    'the legacy turn cap matches the live one (no 150-step runaway)',
    /\|\|\s*30\s*\)/.test(turnLimits) && !/\|\|\s*150\s*\)/.test(turnLimits),
    '150 steps at 28 minutes each is how one turn ran for most of an hour',
  );
}

head('5. Tool results have a budget');

{
  const small = { ok: true, rows: [1, 2, 3] };
  check('a small result is untouched', budgetToolResult('t', small) === small);

  const big = { ok: true, rows: Array.from({ length: 400 }, (_, i) => ({ id: i, name: `lead ${i}`, blob: 'x'.repeat(40) })) };
  const trimmed: any = budgetToolResult('t', big);
  const size = JSON.stringify(trimmed).length;
  check('a large listing is trimmed under the budget', size < 2_000, `${size} chars`);
  check('it keeps a sample of real rows', Array.isArray(trimmed.rows) && trimmed.rows.length >= 1);
  check(
    'it says what was cut and how to ask for less',
    /truncated/i.test(JSON.stringify(trimmed)) && /narrow the query|smaller limit/.test(JSON.stringify(trimmed)),
    'a trimmed result the model cannot reason about is worse than a big one',
  );

  const hugeString = { body: 'y'.repeat(50_000) };
  check('an oversized string payload is cut too', JSON.stringify(budgetToolResult('t', hugeString)).length < 3_000);
}

head('6. Loops are refused, not discouraged');

{
  const guard = createTurnGuard();
  const args = { table: 'leads', operation: 'count' };
  check('the first call runs', guard.before('query_account_data', args) === null);
  check('the second runs', guard.before('query_account_data', args) === null);
  check('the third runs', guard.before('query_account_data', args) === null);
  const fourth = guard.before('query_account_data', args);
  check('the fourth identical call is refused', !!fourth && fourth.blocked === true);
  check(
    'and it explains itself instead of failing silently',
    !!fourth && /already called/i.test(fourth.error) && /repeating an identical call/.test(fourth.hint),
  );
  check(
    'a different argument is a different call',
    guard.before('query_account_data', { table: 'calls', operation: 'count' }) === null,
  );
  check(
    'argument order does not create a new call',
    callKey('t', { a: 1, b: 2 }) === callKey('t', { b: 2, a: 1 }),
  );
}

head('7. Schema guessing is counted and then stopped');

{
  check('a missing column is recognised as fruitless', looksFruitless({ error: '"campaign" is not a column on leads' }));
  check('a missing table is recognised', looksFruitless({ error: '"foo" is not a table this tool can read' }));
  check('a failed proxy lookup is recognised', looksFruitless({ error: 'no tool named "x"' }));
  check('a real answer is not', !looksFruitless({ ok: true, count: 1584 }));

  const guard = createTurnGuard();
  const g1: any = guard.after('a', {}, { error: '"x" is not a column on leads' });
  const g2: any = guard.after('b', {}, { error: '"y" is not a column on leads' });
  check('two failures do not yet shout', !JSON.stringify(g1).includes('_guard') && !JSON.stringify(g2).includes('_guard'));
  const g3: any = guard.after('c', {}, { error: '"z" is not a column on leads' });
  check(
    'the third tells it to stop guessing and answer',
    JSON.stringify(g3).includes('STOP GUESSING') && JSON.stringify(g3).includes('Answer the owner now'),
  );

  const fresh = createTurnGuard();
  const ok: any = fresh.after('q', {}, { ok: true, count: 1 });
  check('a healthy turn is never told to stop', !JSON.stringify(ok).includes('STOP GUESSING'));
}

head('8. The guard is wired into the loop that actually runs');

{
  check('the live runner wraps every tool with the guard', /createTurnGuard\(\)/.test(runner) && /turnGuard\.before\(/.test(runner) && /turnGuard\.after\(/.test(runner));
  const beforeCall = runner.indexOf('const refusal = turnGuard.before(name, args)');
  const runCall = runner.indexOf('const output = await original(args, options)');
  check('the refusal happens BEFORE the tool runs', beforeCall > 0 && runCall > beforeCall);
  check(
    'and the guard sits inside the idempotency ledger, so proxied and inline tools are both covered',
    runner.indexOf('wrapToolsWithIdempotency') < runner.indexOf('createTurnGuard()'),
  );
}

head('9. Model calls made inside tools are metered');

{
  const plan = fs.readFileSync('lib/agent/creative/business-plan.ts', 'utf8');
  check('the planner charges its tokens', /meterOf\(\)\?\.addModelUsage/.test(plan), 'maxOutputTokens: 9000 was unbilled');
  const compaction = fs.readFileSync('lib/agent/harness/compaction.ts', 'utf8');
  check('so does compaction', /meterOf\(\)\?\.addModelUsage/.test(compaction));
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
