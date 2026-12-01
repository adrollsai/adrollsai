/**
 * The two brakes that would have caught the Meta report, and the recipe that makes it unnecessary.
 *
 * MEASURED, 1 Dec, from the owner's own account — the session titled "Analyse how my Meta campaigns are
 * performing. Tell me which ones are working, which are wasting money, and exactly what you would
 * change." He reached it by pressing a PROMOTED BUTTON on the welcome screen.
 *
 *   101 tool calls · 917 seconds · 16 scratch scripts · map/recipes.md read THREE times
 *   the call that finally worked (createMetaGraphTools) was number 50 of 101
 *   the app's own function for exactly this question, `loadAccountPerformance`, was found at call 22
 *   and then ignored
 *
 * Where the time went: the hunt for a way to read Meta (calls 1–50), then twelve more scripts refining
 * it (calls 51–101). Two scripts were substantively the same question asked again with a new file name.
 *
 * Why no existing brake fired:
 *   - the repeat-call brake counts IDENTICAL calls, and all 16 scripts were different;
 *   - the empty-search brake counts `search` results with zero matches, and it made only two searches.
 * The model was not looping. It was productively-looking, one plausible probe at a time — the exact shape
 * the wander brake exists for and could not see.
 *
 *   npm run verify:wander-brakes
 */
import fs from 'node:fs';
import { wanderNudge } from '../lib/agent/engine/loop';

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

/** Build a fake step history, as the loop records it. */
function steps(calls: Array<{ name: string; input?: any }>) {
  return calls.map((c) => ({
    toolCalls: [{ toolName: c.name, input: c.input ?? {} }],
    toolResults: [{ toolName: c.name, output: { ok: true } }],
  })) as any[];
}

const script = (n: number) => ({ name: 'write', input: { path: `scratch/guess${n}.ts`, content: 'x' } });

console.log('\n── the script spiral: 16 scripts that were all different ──');
{
  const history = steps(Array.from({ length: 8 }, (_, i) => script(i + 1)));
  const nudge = wanderNudge(history, new Set());
  check('writing eight scratch scripts raises the spiral brake', !!nudge && /scripts this turn/i.test(nudge), String(nudge || 'nothing').slice(0, 80));
  check('…and it tells the agent to stop writing and answer', !!nudge && /Stop writing new scripts/i.test(nudge));
  check('…and names the reason: the owner is waiting', !!nudge && /owner is waiting/i.test(nudge));
}
{
  const history = steps([script(1), script(2), script(3)]);
  check('three scripts is normal work, not a spiral', wanderNudge(history, new Set()) === null);
}
{
  const history = steps(Array.from({ length: 8 }, (_, i) => script(i + 1)));
  check('it fires only once per turn', wanderNudge(history, new Set(['script-spiral'])) === null);
}

console.log('\n── the re-read: recipes.md three times ──');
{
  const history = steps([
    { name: 'read', input: { path: 'map/recipes.md' } },
    { name: 'read', input: { path: 'map/recipes.md' } },
  ]);
  const nudge = wanderNudge(history, new Set());
  check('reading the same file twice raises the re-read brake', !!nudge && /read map\/recipes\.md 2 times/i.test(nudge), String(nudge || 'nothing').slice(0, 80));
  check('…and it says the content has not changed', !!nudge && /has not changed/i.test(nudge));
  check('…and explains the earlier copy was trimmed, not wrong', !!nudge && /trimmed to fit/i.test(nudge));
}
{
  const history = steps([
    { name: 'read', input: { path: 'a.ts' } },
    { name: 'read', input: { path: 'b.ts' } },
    { name: 'read', input: { path: 'c.ts' } },
  ]);
  check('reading three DIFFERENT files is fine', wanderNudge(history, new Set()) === null);
}

console.log('\n── the old brakes still work ──');
{
  const history = steps([
    { name: 'run', input: { command: 'ls' } },
    { name: 'run', input: { command: 'ls' } },
  ]);
  const nudge = wanderNudge(history, new Set());
  check('an identical call twice still trips the repeat brake', !!nudge && /same call/i.test(nudge), String(nudge || 'nothing').slice(0, 70));
}

console.log('\n── the recipe exists, and it names the fast path ──');
/** Match against unwrapped text: the recipe is hand-wrapped at 100 columns, and an assertion that
 *  depends on where a sentence happens to break is testing the line, not the rule. */
const recipes = fs.readFileSync('docs/agent-v3/recipes.md', 'utf8').replace(/\s+/g, ' ');
check('there is a recipe for this exact promoted question', /## 12\. Analyse how the ad campaigns are performing/.test(recipes));
check("it names the app's own function", /loadAccountPerformance/.test(recipes));
check('it says two Meta calls at most, not hand-rolled queries', /two Meta calls/i.test(recipes));
check('it names the drill-down tool for the second question', /meta_graph_insights/.test(recipes) && /meta_graph_list/.test(recipes));
check('it states the measured cost it must not repeat', /101 tool calls/.test(recipes) && /917 seconds/.test(recipes));
check('it forbids inventing a campaign name or a spend figure', /Never invent a campaign name/i.test(recipes));
check('it requires a verdict per campaign and a bounded list of changes', /keep, cut, or fix/i.test(recipes) && /six numbered changes/i.test(recipes));

/**
 * EVERY promoted button on the welcome screen must have a recipe. Measured cost of not having one:
 * "campaign performance" was a button for weeks with no recipe, and took 101 tool calls and 917 seconds
 * the first time it was pressed on a live account. The other five are pressed just as often.
 */
console.log('\n── every promoted button has a recipe ──');
const welcome = fs.readFileSync('components/agent/AgentWelcome.tsx', 'utf8');
const prompts = [...welcome.matchAll(/prompt:\s*\n?\s*'([^']{40,})'/g)].map((m) => m[1]);
check('the welcome screen still defines its buttons', prompts.length >= 5, `${prompts.length} found`);
const recipeText = recipes.toLowerCase();
const covered: Array<[string, RegExp]> = [
  ['campaign performance', /## 12\. Analyse how the ad campaigns/],
  ['whole business', /## 13\. The whole business/],
  ['team performance', /## 14\. How each person on the team/],
  ['hot leads', /## 15\. The leads most likely to close/],
  ['meta ad campaign', /## 3\. Launch an ad campaign/],
  ['whatsapp broadcast', /## 4\. Send a WhatsApp broadcast/],
];
for (const [label, re] of covered) {
  check(`"${label}" has a recipe`, re.test(recipes.replace(/\s+/g, ' ')) || re.test(recipes));
}
check(
  'the team recipe counts instead of fetching rows',
  /Prefer: 'count=exact'/.test(recipes) && /DO NOT FETCH ROWS/i.test(recipes),
  'the measured failure was paging 34k rows; a HEAD count is the fix',
);
check('the team recipe uses the app\'s own roster', /loadTeam/.test(recipes));
check('the team recipe names the scope trap', /34,716/.test(recipes) && /filter by `user_id`/i.test(recipes.replace(/\s+/g, ' ')));
check('there is a recipe for making a video', /## 16\. Make a video/.test(recipes));
/**
 * The video recipe must point at the Creation-tab pipeline, because that is what exists: both
 * `/api/video/script` and `/api/video/generate` already accept the agent's bearer token. The first
 * version of this recipe sent the agent to build films in its own sandbox, which is the wrong default
 * when the real pipeline — Grok Imagine clips, Gemini TTS voiceover, Suno music — is two POSTs away.
 */
check('the video recipe uses the Creation pipeline, not a hand-built film', /\/api\/video\/script/.test(recipes) && /\/api\/video\/generate/.test(recipes));
check('and names the models it therefore gets', /Grok Imagine/.test(recipes) && /Suno/.test(recipes));
check('and says the render returns task ids, not a file', /task ids, not a file|taskIds/i.test(recipes));
check('the video recipe still keeps ffprobe for the graphics route', /ffprobe/.test(recipes));
check('the video recipe tells it to pass the property and the logo', /propertyId/.test(recipes) && /Put the logo URL first/i.test(recipes));
check('the video recipe states the image precedence and the missing-logo workaround', /OVERRIDES the rest/.test(recipes) && /NOT composited/i.test(recipes));
check('the video recipe records that 620 seconds produced nothing', /620 seconds/.test(recipes) && /produced nothing/i.test(recipes));
check('the whole-business recipe uses gatherDayMetrics', /gatherDayMetrics/.test(recipes));
check('the hot-leads recipe uses readJsonObject, not a raw object', /readJsonObject/.test(recipes) && !/JSON\.parse\(row\.custom_fields/.test(recipes));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nwhat failed:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('');
if (failed) process.exit(1);
