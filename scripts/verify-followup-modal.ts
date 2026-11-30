/**
 * "No Followup Needed" must actually save.
 *
 * THE REPORT
 * ----------
 * A lead (Sachin, Deal/Token stage) in an agent's pipeline: she clicks "🚫 No Followup Needed" in the
 * Next Action section and presses Save. Nothing happens. No error, no spinner, no request — the modal
 * just sits there.
 *
 * THE CAUSE
 * ---------
 * The next-action date input carried `required={!isClosedStatus && !isPostponed}`. Deal/Token is an
 * active stage, so the attribute was present; the "No Followup Needed" button's whole job is to empty
 * that same input; and the browser then refused to submit the form at all. Native constraint
 * validation runs before the submit handler, so the handler never fired: no `setError`, no `loading`,
 * nothing to see. A dead button that looks alive, which is the worst kind of bug to report because
 * there is nothing on screen to screenshot.
 *
 * WHAT IS CHECKED
 * ---------------
 * 1. The rule itself, for every stage/flag combination that matters — including the exact reported
 *    case (Deal/Token + no-followup-clicked).
 * 2. That the JSX is wired to the rule and the old expression is gone. A gate on the pure function
 *    alone would pass while the component kept the broken attribute, which is precisely how this
 *    survived: the logic was fine, the binding was wrong.
 * 3. That the modal still renders for that lead, with the control the agent used.
 *
 *   npm run verify:followup-modal
 */
import fs from 'node:fs';
import * as React from 'react';
import { renderToString } from 'react-dom/server';
import UpdateFollowupModal, { isNextActionRequired } from '../components/UpdateFollowupModal';

const SOURCE = fs.readFileSync('components/UpdateFollowupModal.tsx', 'utf8');
/**
 * Comments are stripped before the source assertions, because the fix's own explanation quotes the
 * broken expression: a check for "the old expression is gone" that reads comments as code would
 * fail on the very comment that documents the bug. The gate cares what the component DOES.
 */
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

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

console.log('\n── the reported case ──');
// Deal/Token is an ACTIVE stage: not closed, not postponed. This is the lead that could not save.
check(
  'Deal/Token + "No Followup Needed" => the date is NOT required',
  isNextActionRequired({ stage: 'Deal/Token', noFutureFollowup: true }) === false
);
check(
  'Deal/Token without the flag => the date IS still required',
  isNextActionRequired({ stage: 'Deal/Token', noFutureFollowup: false }) === true
);

console.log('\n── every other stage keeps the rule it had ──');
const ACTIVE_STAGES = [
  'New Lead',
  'Contacted',
  'Requirement Taken',
  'Visit Planned',
  'Visit Done',
  'Revisit Done',
  'Meeting Planned',
  'Meeting Done',
  'Never Picked',
  'Negotiation',
  'Deal/Token',
  'Appointment Booked',
];
for (const stage of ACTIVE_STAGES) {
  check(`"${stage}" requires a next action`, isNextActionRequired({ stage, noFutureFollowup: false }) === true);
  check(`"${stage}" + no-followup does not`, isNextActionRequired({ stage, noFutureFollowup: true }) === false);
}
const CLOSED_STAGES = ['Lost/NI', 'Already Purchased', 'Different Requirement', 'Dealer', 'Plan Postponed'];
for (const stage of CLOSED_STAGES) {
  check(`"${stage}" never requires a next action`, isNextActionRequired({ stage, noFutureFollowup: false }) === false);
}

console.log('\n── the component is wired to the rule ──');
check(
  'the required attribute comes from isNextActionRequired(...)',
  /required=\{isNextActionRequired\(\{\s*stage:\s*leadStage,\s*noFutureFollowup\s*\}\)\}/.test(CODE),
  'the JSX must read the rule, or the gate above tests a function nothing calls'
);
check(
  'the old expression that caused the dead Save button is gone',
  !/required=\{!isClosedStatus\s*&&\s*!isPostponed\}/.test(CODE)
);
check(
  'the required ASTERISK follows the same rule, so the label cannot lie',
  (CODE.match(/isNextActionRequired\(\{\s*stage:\s*leadStage,\s*noFutureFollowup\s*\}\)\s*&&\s*<span/g) || []).length >= 2
);
check(
  'choosing a date cancels the no-followup flag instead of silently discarding the date',
  /if \(e\.target\.value\) setNoFutureFollowup\(false\)/.test(CODE)
);
check(
  'the no-followup state is visible before saving, not just remembered',
  /No follow-up will be scheduled/.test(CODE) && /🚫 No follow-up/.test(CODE)
);

console.log('\n── it still renders, for the lead that failed ──');
const dealTokenLead = {
  id: 'lead-sachin',
  name: 'Sachin',
  phone: '+91 98123 45678',
  pipeline_stage: 'Deal/Token',
  status: 'Deal/Token',
  client_status: 'Warm',
  custom_fields: '{}',
  next_followup: '2026-12-17T05:30:00+00:00',
};
let html = '';
try {
  html = renderToString(
    React.createElement(UpdateFollowupModal, {
      isOpen: true,
      onClose: () => {},
      onSuccess: () => {},
      lead: dealTokenLead,
      properties: [],
      teamMembers: [],
    }) as any
  );
} catch (err: any) {
  check('the modal renders for a Deal/Token lead', false, err?.message || String(err));
}
if (html) {
  check('the modal renders for a Deal/Token lead', html.length > 2000, `${html.length} bytes`);
  check('the "No Followup Needed" control is on screen', /No Followup Needed/.test(html));
  check('the Save button is on screen', /Save Followup/.test(html));
  check('the stage the agent was looking at is selected', /Deal\/Token/.test(html));
  check(
    'the next-action date input is present and carries datetime-local (so the browser validates it)',
    /type="datetime-local"/.test(html)
  );
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
if (failures.length) {
  console.log('\nwhat failed:');
  for (const f of failures) console.log(`  - ${f}`);
}
console.log('');
if (failed) process.exit(1);
