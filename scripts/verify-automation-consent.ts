/**
 * An automation may run itself — but only the one the owner said yes to.
 *
 * THE POLICY (owner, 1 Dec), and every part of it is a brake:
 *
 *   1. an automation runs its own steps only when the owner approved THAT automation — not the account,
 *      not a global switch, that flow id;
 *   2. a step naming a template only runs itself when the template is APPROVED at Meta, because an
 *      unapproved name is refused at send time, in front of a customer;
 *   3. anything else falls back to per-step approval, with the reason written on the delivery row;
 *   4. and the consent itself must live where the agent's own token cannot write it.
 *
 * Point 4 is the one that makes the other three mean anything: measured on 1 Dec, the agent's credentials
 * could insert an `agent_events` row already marked `approved`, so before the RLS fix any of these brakes
 * could have been satisfied by the thing they constrain.
 *
 *   npm run verify:automation-consent
 */
import fs from 'node:fs';
import { FLOW_ACTION_PREFIX, flowActionId } from '../lib/flows/consent';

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
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 54 - t.length))}`);

const queue = fs.readFileSync('lib/flows/queue-step.ts', 'utf8');
const consent = fs.readFileSync('lib/flows/consent.ts', 'utf8');
const actionRoute = fs.readFileSync('app/api/agent/v2/action/route.ts', 'utf8');
const migration = fs.readFileSync('supabase/migrations/20261201000100_consent_writes_are_server_only.sql', 'utf8');

head('the consent is tied to one automation');

{
  check('an automation is addressed by a stable id', flowActionId('abc-123') === `${FLOW_ACTION_PREFIX}abc-123`, flowActionId('abc-123'));
  check('the approval is read for THIS flow id', /\.eq\('payload->>actionId', flowActionId\(flowId\)\)/.test(consent));
  check('and only an "approved" row counts', /status !== 'approved'/.test(consent));
  check('a missing approval explains itself instead of silently allowing', /has not been approved by the owner yet/.test(consent));
}

head('auto-send needs all three facts');

{
  check('the account switch is read', /autoSendAllowedForAccount\(supabase, userId\)/.test(queue));
  check('the per-flow approval is read', /sequenceApprovedByOwner\(supabase, userId, step\.flowId\)/.test(queue));
  check('both must hold before a row is auto-approved', /let autoSend = accountAllows && consent\.approved/.test(queue));
  check(
    'a template step also needs an APPROVED template',
    /if \(autoSend && templateName\)/.test(queue) && /templateApprovalState\(supabase, userId, templateName\)/.test(queue) && /template !== 'approved'/.test(queue),
  );
  check('an unapproved template holds the step for a person', /autoSend = false;/.test(queue) && /holdReason = `the template/.test(queue));
  check('the row records why it is waiting', /error_message: holdReason/.test(queue));
  check('the status is the only thing consent changes', /status: autoSend \? 'approved' : 'pending_approval'/.test(queue));
}

head('the agent cannot manufacture its own consent');

{
  check(
    'consent is read from agent_events, not from the flow row the agent authors',
    /from\('agent_events'\)/.test(consent) && !/from\('automations'\)/.test(consent),
    'the agent can write the automation row — measured',
  );
  check(
    'no write of any kind happens in the consent module',
    !/\.insert\(|\.update\(|\.delete\(/.test(consent),
    'it may only read',
  );
  check(
    'the database refuses authenticated writes to agent_events',
    /DROP POLICY IF EXISTS "tenant_isolation" ON public\.agent_events/.test(migration),
    'the permissive tenant_isolation policy was the one that allowed self-approval',
  );
  check(
    'and to the delivery queue',
    /DROP POLICY IF EXISTS "tenant_isolation" ON public\.agent_pending_deliveries/.test(migration),
  );
  check(
    'the approval route decides a row once',
    /currentStatus !== 'pending'/.test(actionRoute) && /already \$\{currentStatus/.test(actionRoute),
    'a spent approval must not become live again',
  );
  check(
    'and writes the decision with the service key, not the caller\u2019s token',
    /const admin = createAdminClient\(/.test(actionRoute) && /await admin\s*\n?\s*\.from\('agent_events'\)/.test(actionRoute),
  );
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
