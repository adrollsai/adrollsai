/**
 * The agent must be predictable, bounded and cheap — and that has to be provable against the code that
 * actually runs.
 *
 * Every rule here was written because a measured session broke it:
 *   - a 604-line instruction book with FOUR different answers to "how many questions may I ask?",
 *     so one session asked none and the next asked four;
 *   - two opposed rules about narrating work, in the same prompt;
 *   - the clock at line 5, which invalidated the prompt cache (17.9k tokens + every schema) on
 *     every turn — fresh input costs 50x cached input;
 *   - one tool result of 57,678 characters, re-sent on every later step;
 *   - a poster job that wrote nine near-identical scratch scripts, a Meta report that read the same
 *     recipe three times, and a report turn that made 101 calls to answer one question.
 *
 * WHAT CHANGED, AND WHY THIS FILE WAS REWRITTEN
 * --------------------------------------------
 * This gate used to read `lib/agent/harness/runner.ts` and `lib/agent/harness/turn-guard.ts` — the v2
 * harness. The v3 engine (`lib/agent/engine/`) replaced both, and `turn-guard.ts` became dead code that
 * nothing in `lib/` or `app/` imports. Thirteen assertions therefore failed on every run, all of them
 * reporting "a file that no longer exists" rather than a defect. A gate that can only fail is worse than
 * no gate: it teaches everyone to ignore the one run where it means something.
 *
 * So each rule is now asserted where the engine enforces it: the prompt (`prompt.ts`), the tool surface
 * and its output budget (`verbs.ts`), and the brakes (`loop.ts`). The brakes are exercised as real
 * functions with real step shapes, not pattern-matched for a variable name.
 *
 *   npm run verify:agent-discipline
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const prompt = fs.readFileSync('lib/agent/engine/prompt.ts', 'utf8');
const verbs = fs.readFileSync('lib/agent/engine/verbs.ts', 'utf8');
const loop = fs.readFileSync('lib/agent/engine/loop.ts', 'utf8');

head('1. The clock is at the end of the prompt, not in the cacheable prefix');

{
  const whenAt = prompt.indexOf('${when}');
  const bodyStart = prompt.indexOf('return `');
  /** The prompt body ends at the last line that closes the template, so compare inside it only. */
  const bodyEnd = prompt.indexOf('`', whenAt);
  const lastRule = prompt.lastIndexOf('**', bodyEnd > 0 ? bodyEnd : undefined);
  check('the current time is rendered at all', whenAt > 0, 'the model must know what day it is');
  check(
    'it comes after every rule, at the very end',
    whenAt > bodyStart && whenAt > lastRule,
    'one changing line at the top makes the whole instruction book uncacheable',
  );
  check(
    'and nothing rule-shaped follows it',
    bodyEnd > whenAt && bodyEnd - whenAt < 60,
    `${bodyEnd > whenAt ? bodyEnd - whenAt : '?'} characters after the clock`,
  );
  check(
    'the timezone is the business\'s, defaulting to IST rather than the server\'s UTC',
    /timeZone:\s*ctx\.timezone\s*\|\|\s*'Asia\/Kolkata'/.test(prompt),
  );
}

head('2. One rule about questions, not four');

{
  const rules = [
    /Ask at most ONE question/,
    /ask the 2-4 questions/,
    /Ask at most two questions/,
    /ask ONE short question/,
  ].filter((re) => re.test(prompt));
  check('none of the old conflicting phrasings survive', rules.length === 0, `${rules.length} left`);
  check('one canonical question rule exists', /Ask once, for the things that are actually theirs/.test(prompt));
  check(
    'and it names what a question is for: money and messages to real customers',
    /Money, and messages to real customers/.test(prompt),
  );
  check(
    'it also says guessing beats interrogating for everything else',
    /pick the option you would defend and say why/.test(prompt),
  );
}

head('3. Narration cannot contradict itself');

{
  const narrationRules = prompt.match(
    /(say (?:one|a) (?:short )?line|narrate|working out loud|no preamble)/gi,
  ) || [];
  check('at most one narration rule is stated', narrationRules.length <= 1, `${narrationRules.length} found`);
  check(
    'reasoning is streamed as its own event, so the answer can stay clean without a second rule',
    /assistant\.reasoning/.test(fs.readFileSync('lib/agent/harness/events.ts', 'utf8')),
  );
}

head('4. The tool surface cannot grow without bound');

{
  const listAt = verbs.indexOf('export const VERB_NAMES');
  const list = listAt > 0 ? verbs.slice(listAt, verbs.indexOf(';', listAt)) : '';
  const count = (list.match(/'[a-z]+'/g) || []).length;
  check('the surface is exactly the eight verbs', count === 8, `${count} verbs: ${list.replace(/\s+/g, ' ').slice(0, 80)}`);
  check(
    'a sub-agent cannot be spawned per turn',
    !/createDelegationTool|spawn_dynamic_subagent/.test(verbs) && !/createDelegationTool/.test(prompt),
  );
  check(
    'the verb descriptions carry the routing rule, so the model does not need per-task schemas',
    /export function createVerbs/.test(verbs) && /describe\(/.test(verbs),
  );
  check(
    'the prompt states there is no fixed number of steps',
    /There is no fixed number of steps/.test(prompt),
    'a step cap in prose is what produced "I stopped at 25"',
  );
}

head('5. Tool results have a budget');

{
  check('one output budget exists', /const OUTPUT_BUDGET = 12_000/.test(verbs));
  check(
    'a long result keeps its head AND its tail',
    /OUTPUT_BUDGET \* 0\.7/.test(verbs) && /slice\(-OUTPUT_BUDGET \* 0\.25\)/.test(verbs),
    'the tail is usually the error or the total',
  );
  check(
    'it says what was cut and how to ask for less',
    /narrow with path\/glob, or raise maxMatches/.test(verbs) || /truncated/i.test(verbs),
  );
  check('individual lines are capped too', /const MAX_LINE_CHARS = 400/.test(verbs));
  check(
    'the run verb has a real timeout rather than hanging forever',
    /max\(900_000\)/.test(verbs),
  );
}

head('6. Loops are broken by the brakes, on real step shapes');

{
  // The brakes are imported for real: a test of a copy of the logic proves nothing.
  const { wanderNudge } = require('../lib/agent/engine/loop') as typeof import('../lib/agent/engine/loop');
  const step = (name: string, args: any, output?: any) => ({
    toolCalls: [{ toolName: name, args }],
    toolResults: output === undefined ? [] : [{ toolName: name, output }],
  });

  const healthy = [step('read', { path: 'a.md' }), step('run', { command: 'ls' })];
  check('a healthy turn is never nudged', wanderNudge(healthy as any, new Set()) === null);

  const repeated = [step('run', { command: 'ls map' }), step('run', { command: 'ls map' }), step('run', { command: 'ls map' })];
  const rep = wanderNudge(repeated as any, new Set());
  check('the same call three times is named', !!rep && /same call/.test(rep), rep ? rep.slice(0, 90) : 'nothing');

  const empty = [1, 2, 3].map(() => step('search', { pattern: 'zzz' }, { matches: 0 }));
  const emp = wanderNudge(empty as any, new Set());
  check('empty searches stop being bad luck', !!emp && /found nothing/.test(emp), emp ? emp.slice(0, 90) : 'nothing');

  const reread = [1, 2].map(() => step('read', { path: 'map/schema.md' }));
  const rr = wanderNudge(reread as any, new Set());
  check('re-reading the same file is called out', !!rr && /read map\/schema\.md 2 times/.test(rr), rr ? rr.slice(0, 90) : 'nothing');

  const spiralling = Array.from({ length: 6 }, (_, i) => step('write', { path: `scratch/s${i}.ts` }));
  const sp = wanderNudge(spiralling as any, new Set());
  check('six scratch scripts is hunting, not progress', !!sp && /signature of hunting/.test(sp), sp ? sp.slice(0, 90) : 'nothing');

  check('a brake fires once, not on every later step', wanderNudge(repeated as any, new Set(['repeat-calls'])) === null);
}

head('7. The deadline names the conclusion instead of going silent');

{
  const { deadlineNudge } = require('../lib/agent/engine/loop') as typeof import('../lib/agent/engine/loop');
  const quiet = deadlineNudge({ taken: 2, expectedSteps: 60, elapsedMs: 5_000, budgetMs: 900_000, sent: new Set() });
  check('nothing is said early in a turn', quiet === null, String(quiet || ''));

  const late = deadlineNudge({ taken: 40, expectedSteps: 60, elapsedMs: 800_000, budgetMs: 900_000, sent: new Set() });
  check('past the deadline it tells the model to answer with what it has', !!late, late ? late.slice(0, 100) : 'nothing');

  const final = deadlineNudge({ taken: 59, expectedSteps: 60, elapsedMs: 890_000, budgetMs: 900_000, sent: new Set(['deadline-1']) });
  check('and near the end it says an absent capability is a legitimate answer', !!final, final ? final.slice(0, 100) : 'nothing');
}

head('8. Every brake is wired into the loop that actually runs');

{
  const start = loop.indexOf('export async function runEngineTurn');
  check('the engine turn exists', start > 0);
  const body = start > 0 ? loop.slice(start) : '';
  check('the loop asks for a mid-turn nudge every step', /midTurnNudge\(/.test(body), 'a brake nobody calls is dead code');
  check('and the nudges are spent, so they cannot repeat', /const nudged = new Set<string>\(\)/.test(loop) && /nudged/.test(body));
  check('a runaway step ceiling exists as the only hard stop', /RUNAWAY_STEP_CEILING/.test(loop));
  check(
    'time, not steps, is what actually aborts a turn',
    /new AbortController\(\)/.test(body) && /stopReason = 'time'|'time'/.test(body),
  );
  check(
    'the proof gate sends back an unproven claim instead of shipping it',
    /assessProof\(/.test(body) && /proofRetries/.test(body),
  );
  check(
    'the shape budgets are time budgets, not step caps',
    /budgetMs/.test(loop) && /SHAPE_BUDGETS/.test(body),
    'a step cap that produces silence is worse than a slightly late answer',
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
