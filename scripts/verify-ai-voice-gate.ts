/**
 * No outbound call may be placed while the AI cannot speak.
 *
 * WHAT THIS EXISTS FOR
 * Gemini's prepaid credits ran out. Nothing checked before dialling, so Vobiz kept placing calls:
 * the phone rang, the prospect answered, the carrier billed minutes, and the voice bridge could not
 * produce a word. Telephony money was spent to deliver silence, and from the owner's side those
 * looked like ordinary calls that went nowhere.
 *
 * The rule proven here: the AI's ability to answer is a PRECONDITION of the dial, checked at the
 * two places that actually POST to the carrier — `triggerVobizOutboundCall` (every tenant path,
 * campaigns and the agent tool) and `/api/voice/vobiz/agent-call` (which dials directly and would
 * otherwise bypass it).
 *
 * It fails CLOSED on evidence (a real 402/quota/auth refusal) and OPEN on uncertainty (probe
 * timeout, or a probe request Google rejects for shape), because turning a provider hiccup into a
 * total outage of a customer's phone system is its own incident.
 *
 *   npm run verify:ai-voice-gate
 */
import fs from 'node:fs';
import { isGeminiCreditError } from '../lib/voice/gemini-credit-gate';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

head('1. The errors that actually mean "no money" are recognised');

for (const msg of [
  '[402 Payment Required] Your prepayment credits are depleted. Please go to AI Studio',
  'GoogleGenerativeAIFetchError: [402 Payment Required]',
  'RESOURCE_EXHAUSTED: You exceeded your current quota',
  'quota exceeded for quota metric',
  'insufficient credit',
  'Your billing account is closed',
]) {
  check(`blocks: ${msg.slice(0, 52)}`, isGeminiCreditError(msg));
}

for (const msg of [
  'This operation was aborted',
  'models/gemini-3.1-flash-live-preview only supports real-time bidirectional streaming via WebSocket',
  'GoogleGenerativeAI Error: [504 Deadline Exceeded]',
  'ENOTFOUND generativelanguage.googleapis.com',
]) {
  check(`does not block: ${msg.slice(0, 52)}`, !isGeminiCreditError(msg));
}

head('2. Both carrier dial paths are gated');

const vobizHelper = fs.readFileSync('utils/vobiz-helper.ts', 'utf8');
const dialPost = vobizHelper.indexOf('await fetch(vobizUrl');
const gateCall = vobizHelper.indexOf('await assertAiVoiceReady(');
check('triggerVobizOutboundCall calls the gate', gateCall > 0);
check(
  'and calls it BEFORE the carrier request that costs money',
  gateCall > 0 && dialPost > 0 && gateCall < dialPost,
  `gate ${gateCall} < dial ${dialPost}`,
);
const refusal = vobizHelper.indexOf('return { success: false, error: aiReady.reason }');
check(
  'a refusal returns without dialling',
  refusal > 0 && refusal < dialPost,
  `refusal ${refusal} < dial ${dialPost}: the caller is told why and no call is placed`,
);

const agentCall = fs.readFileSync('app/api/voice/vobiz/agent-call/route.ts', 'utf8');
const agentDial = agentCall.indexOf('await fetch(vobizUrl');
const agentGate = agentCall.indexOf('await assertAiVoiceReady(');
check('the direct-dial agent route is gated too', agentGate > 0);
check(
  'and also before its carrier request',
  agentGate > 0 && agentDial > agentGate,
  `gate ${agentGate} < dial ${agentDial}`,
);
check(
  'it answers 503 with the reason rather than dialling',
  /aiVoiceReady: false \}, \{ status: 503 \}/.test(agentCall),
);

head('3. The gate learns from failures it did not have to cause');

const gate = fs.readFileSync('lib/voice/gemini-credit-gate.ts', 'utf8');
check(
  'a real credit error anywhere marks the provider down',
  /export function markGeminiOutOfCredit/.test(gate),
  'free evidence, better than waiting for the next phone call',
);
const externalApis = fs.readFileSync('utils/external-apis.ts', 'utf8');
check(
  'the Gemini text helper reports its failures to the gate',
  /markGeminiOutOfCredit\(String\(e\?\.message/.test(externalApis),
);
check(
  'the verdict is cached, so 200 dials make one probe',
  /PROBE_TTL_MS/.test(gate) && /cached\.at < PROBE_TTL_MS/.test(gate),
);
check(
  'a probe that cannot decide allows the dial',
  /return \{ ok: true, reason: '', source: 'unknown'/.test(gate),
  'uncertainty must not become a phone-system outage',
);
check(
  'a probe REQUEST that Google rejects for shape is not treated as a wallet verdict',
  /res\.status === 400 && !\/api\[_ \]\?key/.test(gate),
  'the live model answers 400 to generateContent and is perfectly healthy',
);

head('4. The probe targets a model that can actually answer a probe');

check(
  'the probe model is configurable',
  /process\.env\.GEMINI_PROBE_MODEL/.test(gate),
);
check(
  'and defaults to a generateContent-capable model, not the live socket model',
  /gemini-2\.5-flash/.test(gate) && !/'models\/gemini-/.test(gate),
  'the live model only speaks over a WebSocket, so probing it proves nothing',
);

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
