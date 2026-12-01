/**
 * The fast lane must never take work away from the agent.
 *
 * This is the risk that matters: a door that matches a REQUEST would answer it with a snapshot and never run the
 * job — the agent would look like it ignored the instruction. So the classifier is tested as a pure function:
 * every work verb disqualifies, every question shape matches, and a paragraph is never a lookup.
 *
 *   npm run verify:fast-lane
 */
import { classifyFastLane } from '../lib/agent/engine/fast-lane';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? `  — ${detail}` : ''}`);
  }
};
const door = (text: string) => classifyFastLane(text) ?? '(engine)';

console.log('\n── questions land on a door ──────────────────────────────');
check('the account snapshot', door('What business am I looking at, and how many leads do I have?') === 'account-snapshot', door('What business am I looking at?'));
check('the broadcast why', door('Why did my last broadcast fail for a thousand people?') === 'broadcast-why');
check('team performance', door('Show me how my team is performing this month') === 'team-performance');
check('who is sitting on leads', door('Who is sitting on leads right now?') === 'team-performance');
check('hot leads', door('Which leads are most likely to close soon?') === 'hot-leads');
check('follow-up list', door('Give me a follow up list for this week') === 'hot-leads');
check('spend', door('How much have I spent on ads this month?') === 'spend-state');

console.log('\n── work never lands on a door ───────────────────────────');
const workRequests = [
  'Create a Meta ad campaign for the business',
  'Send the invite template to my registrants',
  'Pause the hiring campaign',
  'Make a poster for Skyline Heights',
  'Call the leads from the webinar form',
  'Set up an automation when a lead arrives',
  'Write me a script that exports uncontacted leads',
  'Launch the broadcast now',
  'Generate a 30 second video about the villa project',
];
for (const text of workRequests) {
  check(`"${text.slice(0, 44)}…" goes to the engine`, classifyFastLane(text) === null, door(text));
}

console.log('\n── and neither does anything else ───────────────────────');
check('a chatty greeting', classifyFastLane('hello') === null);
check('a long brief', classifyFastLane('x'.repeat(500)) === null);
const paragraph =
  'We are launching a new tower in Sector 88 and I want to know whether the leads from the Diwali campaign are ' +
  'worth calling again before the weekend, and if so which ones, because the last broadcast reached far fewer ' +
  'people than we expected and I would like to understand why that happened as well.';
check('a paragraph of context', classifyFastLane(paragraph) === null, door(paragraph));

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
