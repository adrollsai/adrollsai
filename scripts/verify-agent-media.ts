/**
 * The agent can WATCH and HEAR a video, and the account pays for it.
 *
 * THE GAP THIS CLOSES
 * -------------------
 * We have had Gemini video understanding since the video-edit page shipped, and the agent could not
 * reach it: the capability was wired to `analyze_video_with_gemini`, a v2 tool that the engine rewrite
 * deleted. So a customer attaching a reference clip sent the agent to a function it did not have, and
 * the only remaining fallback — ffmpeg frames — gave it the pictures and nothing else. "Make a creative
 * like this" could not hear the reference's voice-over, music or spoken CTA.
 *
 * WHY NOT JUST PUT THE KEY IN THE SANDBOX
 * ---------------------------------------
 * Because the sandbox is a directory the agent writes scripts into. A vendor key in `process.env` there
 * is readable by anything the model runs, and one prompt injection away from being printed into a chat
 * message. The tenant's own scoped token is the ONLY credential it should hold.
 *
 * So `app/api/agent/media` is the door: the app holds the key, the agent holds its token, and the tenant's
 * credits pay. This gate pins the three things that must stay true — it authenticates like the other
 * agent routes, it CHARGES, and it REFUNDS when the work fails — because a route that watches video on
 * our key and forgets to bill is a free tier with extra steps.
 *
 *   npm run verify:agent-media
 *
 * Read-only: source inspection. It never calls Gemini and never spends a credit.
 */
import fs from 'node:fs';

const ROUTE = 'app/api/agent/media/route.ts';
const src = fs.readFileSync(ROUTE, 'utf8');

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

console.log('\n── it authenticates the way the other agent routes do ──');
check(
  'the agent bearer token is accepted, not only a browser cookie',
  /resolveActionCaller\(/.test(src),
  'a cookie-only route is the exact door that made "make me a creative every morning" impossible',
);
check('an unauthenticated call is refused', /401/.test(src));
check('it does not import the cookie-only server client', !/utils\/supabase\/server/.test(src));

console.log('\n── it uses the capability we already pay for ──');
check('it calls the real Gemini video wrapper', /analyzeVideoWithGemini/.test(src));
check('it offers a words-only mode for transcription', /mode === 'audio'/.test(src));
check('it refuses a URL that is not public https', /\^https\?/i.test(src));
check(
  'it explains that a workspace file has no public URL, rather than failing obscurely',
  /workspace has no public URL|file inside your workspace has no public URL/i.test(src),
);

console.log('\n── the account pays, and is made whole when the work fails ──');
check('it charges the ai_generation pot', /deductCredits\(/.test(src) && /'ai_generation'/.test(src));
check('it charges BEFORE the model runs', src.indexOf('deductCredits(') < src.indexOf('analyzeVideoWithGemini('), 'charge must precede the call, or a failure bills nobody');
check('an insufficient balance is a clean 402, not a free analysis', /402/.test(src));
check('a failure refunds the charge', /addCredits\(/.test(src) && /refund/i.test(src));
check('a refund failure cannot mask the real error', /refund must never mask|catch \{\s*\n\s*\/\*/i.test(src) || /refund must never mask/i.test(src));
check('it reports what it charged', /creditsCharged/.test(src));

console.log('\n── the agent is told to use it ──');
const promptTs = fs.readFileSync('lib/agent/engine/prompt.ts', 'utf8');
const guide = fs.readFileSync('lib/agent/engine/attachment-kinds.ts', 'utf8');
/** Comments are stripped: both files explain the removal in prose, and the gate cares what is SENT. */
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
check('the system prompt names the route', /\/api\/agent\/media/.test(promptTs));
check('and says it costs credits', /\/api\/agent\/media[\s\S]{0,200}credits/i.test(promptTs));
check('the attachment guide names it first, frames second', guide.indexOf('/api/agent/media') < guide.indexOf('ffmpeg'));
check('the guide keeps the frames fallback for a local file', /ffmpeg/.test(guide) && /`see`/.test(guide));
check(
  'no instruction still names the deleted v2 tool',
  !/analyze_video_with_gemini/.test(stripComments(promptTs)) && !/analyze_video_with_gemini/.test(stripComments(guide)),
);

console.log('\n── the image route takes the catalogue, not just a brief ──');
/**
 * Same gap the video route had: a render with no property and no facts comes back pleasant and
 * anonymous — no building, no price, no configuration — and there is no error, because nothing was handed
 * in. So the image door must be able to resolve a catalogue row itself.
 */
const img = fs.readFileSync('app/api/agent/image/route.ts', 'utf8');
check('it accepts propertyId', /propertyId/.test(img));
check('and scopes the lookup to the caller, so another tenant is unreachable', /\.eq\('user_id', caller\.userId\)/.test(img));
check('property photos join the reference list', /propertyRefs/.test(img));
check('and its real facts are passed through', /propertyFacts/.test(img));
check('it reports which facts it actually used', /factsUsed/.test(img));
check('a missing property is a 404, not a generic render', /status: 404/.test(img));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nwhat failed:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('');
if (failed) process.exit(1);
