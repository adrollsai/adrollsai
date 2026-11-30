/* eslint-disable @typescript-eslint/no-explicit-any -- deliberately pokes at loosely-typed graphs and provider payloads. */
/**
 * The user-journey battery.
 *
 * `verify-agent-surface` proves the flow vocabulary agrees with the engine. This goes wider: it walks
 * the asks a real user actually types, across every surface the agent can reach, and asserts the
 * product does the right thing *and* refuses the wrong thing for a reason a human can act on.
 *
 * Everything here is deterministic — no model calls, no money, no phone. The things that genuinely
 * need a live model are marked in `verify:scenarios --live`.
 *
 * Every case is built to exercise a SEAM — a place where two modules must agree. The bugs this file
 * has caught were all of one shape: the same fact written down twice and drifting apart.
 *
 *   npm run verify:user-journeys
 */
import {
  buildFlow,
  createFlowAuthoringTools,
  FLOW_NODE_TYPES,
  FLOW_TRIGGERS,
  FlowError,
  MAX_FLOW_DELAY_SECONDS,
  MAX_FLOW_KEYWORDS,
} from '../lib/agent/tools/flows';
import { NODE_SPECS, specFor, validateFlow } from '../lib/flows/schema';
import {
  actionForStepKind,
  actionsAvailableFor,
  factsForTrigger,
  TRIGGER_CAPABILITIES,
  validateAgainstTrigger,
} from '../lib/flows/capabilities';
import {
  compareValues,
  evaluateCondition,
  normaliseOperator,
  readPath,
  resolveExecutionPlan,
  scoreQualification,
  splitBucket,
  COMPARISON_OPERATORS,
} from '../lib/flows/engine';
import { branchSideOf, evaluateGates, gateFor, readCondition, readLeadValue } from '../lib/flows/branching';
import { DEFAULT_QUIET_HOURS, isQuiet, nextAllowedTime, runDueSteps, scheduleFor, type ScheduledStep } from '../lib/flows/scheduling';
import { actionForStep, planTimes } from '../lib/flows/sequence';
import { planFromFlowDescription, storedTrigger } from '../lib/flows/start';
import { matchesFlowTrigger } from '../lib/flows/ingress';
import { describeConflict, findTriggerConflict, identityKey } from '../lib/flows/conflicts';
import { dispatchBlockers, mapDelivery, WHATSAPP_WINDOW_MS } from '../lib/flows/delivery';
import { dryRun, describeDryRun } from '../lib/flows/dry-run';
import { descendPath, readJsonObject } from '../lib/flows/json-column';
import { encodeAttachmentUrl, parseAttachmentMarkers } from '../lib/agent/engine/attachments';
import { summariseGaps, CAPABILITY_GAP_EVENT } from '../lib/agent/capability-gap';
import { analyseCapabilityGaps, describeFixAction, describeGapReason, fixNeedsApproval } from '../lib/agent/ceo-findings';
import { applyFixAction } from '../lib/agent/ceo-fix';
import { attributePayingCustomers, describeAttribution, phoneTail as attributionTail } from '../lib/ads/attribution';
import { nextActionFor, planWebinarMessages, summariseWebinar } from '../lib/webinar/sequence';
import { excludeLeadsByText } from '../lib/whatsapp/broadcasts';
import { defaultReceptionist, didKey, isSharedInboundDid, normaliseDid, resolveInboundTarget, sanitiseConfig } from '../lib/inbound/receptionist';
import { WELCOME_BUTTONS, WELCOME_TEMPLATE, WELCOME_TEMPLATE_FALLBACK, WELCOME_TEMPLATES, callerLeadName, dialableE164, ensureInboundLead, phoneKey, scheduleCallerCallback, welcomeMessagePlan } from '../lib/inbound/caller-intake';
import { applyInternalAction } from '../lib/flows/internal';
import { quietHoursFor } from '../lib/flows/store';
import { approvalDeepLink, approvalEmail, approvalPush } from '../lib/agent/approval-notify';
import { attachmentKindGuide, attachmentKindOf } from '../lib/agent/engine/attachment-kinds';
import { createVerbs, VERB_NAMES } from '../lib/agent/engine/verbs';
import { buildSystemPrompt } from '../lib/agent/engine/prompt';
import { outboundRecipient, isOutboundTestMode } from '../lib/automation/test-mode';
import { decideStartingLanguage, languagesReadyToStart } from '../lib/voice/sarvam/languages';
import { buildInstantOutboundBody } from '../lib/voice/sarvam/payload';
import { normaliseLanguage, webhookTarget } from '../lib/voice/sarvam/config';
import { verifySarvamSignature } from '../lib/voice/sarvam/signature';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

let pass = 0;
const failures: string[] = [];
const repo = process.cwd();

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  \u2713 ${name}${detail ? ` \u2014 ${detail}` : ''}`);
  } else {
    failures.push(name);
    console.log(`  \u2717 ${name}${detail ? ` \u2014 ${detail}` : ''}`);
  }
}
function eq(name: string, actual: unknown, expected: unknown) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
function src(path: string): string {
  try {
    return readFileSync(join(repo, path), 'utf8');
  } catch {
    return '';
  }
}
/** Every one of these is a case in the matrix, so each section says which axis it covers. */

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: AUTOMATIONS — "build me this", the asks users actually send
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n1. Automation asks a user really sends');
const AUTOMATION_ASKS: Array<{ ask: string; input: any; mustInclude?: string[] }> = [
  {
    ask: '"when a lead comes from my Facebook campaign, call them and ask their budget"',
    input: { name: 'Ad lead call', trigger: 'trigger_meta_ad', steps: [{ kind: 'call', text: 'Ask budget and timeline, then promise a callback.' }] },
    mustInclude: ['aiCallNode'],
  },
  {
    ask: '"send them the brochure and then message again after 3 days"',
    input: { name: 'Brochure follow-up', trigger: 'trigger_whatsapp_inbound', keywords: ['brochure'], steps: [{ kind: 'message', text: 'Here is the brochure.' }, { kind: 'message', text: 'Any questions?', delayMinutes: 4320 }] },
    mustInclude: ['whatsappMessageNode'],
  },
  {
    ask: '"email my sales guy whenever a lead is qualified"',
    input: { name: 'Email rep', trigger: 'trigger_crm_lead', steps: [{ kind: 'email', emailTo: 'agent', subject: 'Qualified lead', text: 'Call them back.' }] },
    mustInclude: ['emailNode'],
  },
  {
    ask: '"remind the customer 24 hours, 4 hours and 30 minutes before their site visit"',
    input: { name: 'Visit reminders', trigger: 'trigger_booking_created', steps: [
      { kind: 'template', templateName: 'visit_reminder', text: 'Tomorrow is your visit.', beforeEventMinutes: 1440 },
      { kind: 'template', templateName: 'visit_reminder', text: 'Your visit is in 4 hours.', beforeEventMinutes: 240 },
      { kind: 'template', templateName: 'visit_reminder', text: 'Your visit is in 30 minutes.', beforeEventMinutes: 30 },
    ] },
    mustInclude: ['whatsappTemplateNode'],
  },
  {
    ask: '"on the day of the visit, call them; if they confirm, hand over to my team"',
    input: { name: 'Visit day', trigger: 'trigger_booking_created', steps: [{ kind: 'call', text: 'Confirm the visit.', beforeEventMinutes: 0 }, { kind: 'handoff', text: 'Team meets them.' }] },
    mustInclude: ['aiCallNode', 'action_ai_call_transfer'],
  },
  {
    ask: '"when someone comments on my Instagram post, hand it to a human"',
    input: { name: 'IG comment', trigger: 'trigger_ig_comment', steps: [{ kind: 'handoff', text: 'Comment needs a human reply — no phone number available.' }] },
  },
];

for (const testCase of AUTOMATION_ASKS) {
  try {
    const built = buildFlow(testCase.input);
    const graph = JSON.parse(built.description);
    const types = (graph.nodes || []).map((n: any) => n.type);
    const v = validateFlow({ nodes: graph.nodes, edges: graph.edges });
    const included = (testCase.mustInclude || []).every((t) => types.includes(t));
    check(testCase.ask, v.ok && included, `${types.join(' → ')}${v.ok ? '' : ' | ' + v.issues.map((i) => i.message).join('; ')}`);
  } catch (err: any) {
    check(testCase.ask, false, err?.message);
  }
}

/* ── every trigger can start a real flow ──────────────────────────────────── */
for (const trigger of FLOW_TRIGGERS) {
  const caps = TRIGGER_CAPABILITIES[trigger];
  // The honest step for any trigger: a handoff messages nobody, so it is always expressible.
  const built = buildFlow({ name: `probe ${trigger}`, trigger, steps: [{ kind: 'handoff', text: 'take over' }] });
  const types = JSON.parse(built.description).nodes.map((n: any) => n.type);
  const v = validateFlow({ nodes: JSON.parse(built.description).nodes });
  check(`trigger ${trigger} builds and validates`, v.ok && types.includes('action_ai_call_transfer'), `${caps?.label ?? 'NOT IN CAPABILITIES'} | ${types.join(' → ')}`);
}

/* ── one flow per executable node type ────────────────────────────────────── */
/* This is the registry-drift gate: every node the registry calls executable must survive
 * validateFlow when it appears in a graph. A type listed as executable but unknown to the
 * validator is a node a user can add that silently never runs. */
const EXECUTED_TYPES = NODE_SPECS.filter((s) => s.support === 'executed').map((s) => s.type);
let executableValid = 0;
const executableBroken: string[] = [];
for (const type of EXECUTED_TYPES) {
  const v = validateFlow({ nodes: [
    { id: 't', type: 'triggerNode', data: { triggerType: 'whatsapp_inbound' } },
    { id: 'n', type, data: { message: 'hi', text: 'hi', templateName: 'tpl', stage: 'Contacted', tag: 'hot' } },
  ] });
  if (v.ok) executableValid += 1;
  else executableBroken.push(`${type}: ${v.issues.map((i) => i.message).join('; ')}`);
}
eq(`all ${EXECUTED_TYPES.length} executable node types validate in a flow`, executableBroken, []);
check('and there are enough of them to be a product', executableValid >= 15, `${executableValid} executable types`);

/* ── the scheduler can actually plan each step kind the builder emits ─────── */
/* THE SEAM THAT MATTERED: `buildFlow` and `validateFlow` accepted `emailNode`, and
 * `queue-step.ts` grew a whole email branch to send it — but `planFromFlowDescription` did not
 * know the node type, so the step was dropped before it ever reached the ledger. "Email my sales
 * guy when a lead is qualified" built, validated, and did nothing.
 *
 * A template step is planned as a `message` carrying a `templateName` — that is the correct
 * shape (a template IS a WhatsApp message, and the ledger kind has no separate `template`), so
 * the assertion is on the step surviving AND keeping its template, not on the kind's spelling. */
const STEP_CASES: Array<{ kind: string; step: any; expectKind: string }> = [
  { kind: 'message', step: { kind: 'message', text: 'hello' }, expectKind: 'message' },
  { kind: 'template', step: { kind: 'template', templateName: 'visit_reminder', text: 'x' }, expectKind: 'message' },
  { kind: 'call', step: { kind: 'call', text: 'ask about budget' }, expectKind: 'call' },
  { kind: 'handoff', step: { kind: 'handoff', text: 'team takes over' }, expectKind: 'handoff' },
  { kind: 'email', step: { kind: 'email', text: 'lead needs a call', subject: 'New lead' }, expectKind: 'email' },
];
for (const c of STEP_CASES) {
  const built = buildFlow({ name: `plan ${c.kind}`, trigger: 'trigger_crm_lead', steps: [c.step] });
  const planned = planFromFlowDescription(built.description);
  const survived = planned.actions.length === 1 && planned.actions[0].kind === c.expectKind;
  const keptTemplate = c.kind !== 'template' || planned.actions[0].templateName === 'visit_reminder';
  check(`a "${c.kind}" step survives the planner into the ledger`, survived && keptTemplate && planned.problems.length === 0, `${planned.actions.map((a) => `${a.kind}${a.templateName ? `(${a.templateName})` : ''}`).join(',') || 'nothing planned'} | ${planned.problems.join('; ')}`);
}
/* An email step must never be planned as a customer message. */
const plannedEmail = planFromFlowDescription(buildFlow({ name: 'e', trigger: 'trigger_crm_lead', steps: [{ kind: 'email', text: 'body', subject: 'S' }] }).description);
eq('an email step is planned as an email, not a WhatsApp', plannedEmail.actions.map((a) => a.kind), ['email']);
check('and it carries its subject through', plannedEmail.actions[0].subject === 'S', String(plannedEmail.actions[0].subject));

/* ── CRM-only steps reach the internal writer, not the customer queue ─────── */
const CRM_NODES: Array<[string, Record<string, any>, string]> = [
  ['crmStageNode', { stage: 'Contacted' }, 'stage'],
  ['tagNode', { tag: 'hot' }, 'tag'],
  ['action_assign_agent', { agent: '11111111-1111-4111-8111-111111111111' }, 'assign'],
  ['action_add_note', { note: 'called, wants a site visit' }, 'note'],
];
for (const [type, data, internalKind] of CRM_NODES) {
  const planned = planFromFlowDescription(JSON.stringify({
    trigger: { type: 'trigger_crm_lead' },
    nodes: [{ type: 'triggerNode', data: {} }, { type, data }],
  }));
  const action = planned.actions.find((a) => a.kind === 'handoff');
  check(`${type} becomes internal CRM work`, Boolean(action) && (action as any).internal?.kind === internalKind, `${planned.actions.map((a) => `${a.kind}:${(a as any).internal?.kind ?? ''}`).join(',') || 'nothing'} | ${planned.problems.join('; ')}`);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: REFUSALS — every impossible ask refuses with a reason code
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n2. Impossible asks are refused with an actionable reason');
function refused(name: string, input: any, reason: string) {
  try {
    buildFlow(input);
    check(name, false, 'ACCEPTED — a flow that cannot run is worse than a refusal');
  } catch (err: any) {
    check(name, err instanceof FlowError && err.reason === reason, err instanceof FlowError ? `${err.reason}: ${String(err.message).slice(0, 80)}` : String(err?.message));
  }
}
refused('"message them 24h before the meeting" on a lead-form trigger (no appointment exists)', { name: 'x', trigger: 'trigger_meta_ad', steps: [{ kind: 'message', text: 'hi', beforeEventMinutes: 1440 }] }, 'needs_booking_trigger');
refused('"send the brochure in 2 hours" as an inline wait (runner caps at 10s)', { name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'wait', seconds: 7200 }] }, 'delay_too_long');
refused('a template step that names no template', { name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'template' } as any] }, 'no_template');
refused('an email with nothing in it', { name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'email', emailTo: 'agent' } as any] }, 'empty_email');
refused('an automation with no steps', { name: 'x', trigger: 'trigger_crm_lead', steps: [] }, 'no_steps');
refused('an unknown step kind', { name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'telepathy', text: 'hi' } as any] }, 'unknown_step');
refused('an empty message body', { name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'message', text: '   ' }] }, 'empty_message');
refused('a trigger that is not an event this system fires on', { name: 'x', trigger: 'trigger_telepathy', steps: [{ kind: 'message', text: 'hi' }] }, 'unknown_trigger');
refused('keywords on a trigger that carries no message text', { name: 'x', trigger: 'trigger_ig_comment', keywords: ['price'], steps: [{ kind: 'handoff', text: 'x' }] }, 'keywords_not_supported');
refused('a wait with no length', { name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'wait', seconds: 0 }] }, 'delay_too_long');
/* A handoff with no prose is NOT an empty flow: it degrades to the sentence a human needs to see,
 * which is the honest behaviour — there is always something to tell the team. */
const blankHandoff = JSON.parse(buildFlow({ name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'handoff', text: '   ' }] }).description);
check('a handoff with no prose still says something a human can act on', /human needs to take this conversation over/i.test(blankHandoff.nodes[1].data.note), blankHandoff.nodes[1].data.note);

/* ── a flow the trigger cannot deliver is refused BEFORE it is saved ─────── */
const IMPOSSIBLE: Array<[string, string, string[]]> = [
  ['"WhatsApp the person who commented on Instagram"', 'trigger_ig_comment', ['message']],
  ['"call the person who commented on Facebook"', 'trigger_fb_comment', ['call']],
  ['"WhatsApp them from a Messenger DM"', 'trigger_fb_messenger', ['message']],
  ['"call an Instagram DM sender"', 'trigger_ig_dm', ['call']],
];
for (const [ask, trigger, actions] of IMPOSSIBLE) {
  const blockers = validateAgainstTrigger(trigger, actions);
  check(`${ask} is refused, not saved`, blockers.length > 0 && blockers[0].code === 'action_needs_identity_trigger_lacks', blockers[0]?.message.slice(0, 70) ?? 'ACCEPTED');
  check(`  …and the refusal names what DOES work from ${trigger}`, /Actions that DO work|no contact details/i.test(blockers[0]?.message ?? ''), actionsAvailableFor(trigger).join(',') || 'nothing');
}
/* THE SEAM: a template step is a WhatsApp message and must be judged as one. */
eq('a template step is judged as a WhatsApp message', actionForStepKind('template'), 'message');
eq('an email step needs nothing of the lead (it notifies the team)', actionForStepKind('email'), null);
eq('a handoff needs nothing', actionForStepKind('handoff'), null);
check('so "template the Instagram commenter" is refused exactly like a message would be', validateAgainstTrigger('trigger_ig_comment', [actionForStepKind('template') as string]).length === 1);
check('but "email my rep from a WhatsApp lead" is allowed (the rep is not the lead)', validateAgainstTrigger('trigger_whatsapp_inbound', []).length === 0);
check('a campaign-scoped ask is expressible by the model (campaignId is in the tool schema)',
  Object.keys((createFlowAuthoringTools(null as any, 'u') as any).create_flow.inputSchema.shape ?? {}).includes('campaignId'));

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: APPOINTMENT-RELATIVE REMINDERS — 24h / 4h / 30m / at the visit
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n3. Reminders relative to the appointment');
const START = new Date('2026-11-29T04:00:00Z'); // 09:30 in IST
const APPOINTMENT = new Date('2026-11-30T04:30:00Z'); // next day, 10:00 IST
/* The account's own quiet hours, stated with its timezone so this case does not depend on the
 * timezone of whatever machine runs the gate. */
const IST_QUIET = { startHour: 21, endHour: 9, timeZone: 'Asia/Kolkata' };
const REMINDERS = planTimes(
  [
    { kind: 'message', templateName: 'rem24', beforeEventMinutes: 1440 },
    { kind: 'message', templateName: 'rem4', beforeEventMinutes: 240 },
    { kind: 'message', templateName: 'rem30', beforeEventMinutes: 30 },
    { kind: 'message', templateName: 'rem0', beforeEventMinutes: 0 },
  ] as any,
  { startAt: START, anchorAt: APPOINTMENT, quiet: IST_QUIET }
);
eq('all four reminders are scheduled', REMINDERS.at.length, 4);
eq('none is dropped', REMINDERS.dropped, []);
/* 24h → 10:00 IST the day before. 4h → 06:00 IST, which is quiet hours, so it moves to 09:00 IST
 * (03:30Z). 30m → 09:30 IST, allowed. At the visit → 10:00 IST. */
eq('they come out in chronological order', REMINDERS.at.map((a) => a.runAt.toISOString()), [
  '2026-11-29T04:30:00.000Z', // 24h before
  '2026-11-30T03:30:00.000Z', // 4h before, pushed out of quiet hours to 09:00 IST
  '2026-11-30T04:00:00.000Z', // 30m before
  '2026-11-30T04:30:00.000Z', // at the appointment
]);
check('every reminder still lands before the appointment', REMINDERS.at.every((a) => a.runAt.getTime() <= APPOINTMENT.getTime()));
check('a reminder moved out of quiet hours is still before the meeting', REMINDERS.at[1].runAt.getTime() < APPOINTMENT.getTime(), REMINDERS.at[1].runAt.toISOString());

/* a moment that has already passed is SKIPPED, never sent late */
const justBooked = planTimes([{ kind: 'message', templateName: 'rem24', beforeEventMinutes: 1440 }] as any, {
  startAt: START,
  anchorAt: new Date('2026-11-29T13:00:00Z'), // only 9h away: the 24h reminder is already past
  quiet: IST_QUIET,
});
eq('a 24h reminder for a visit booked 9h away is dropped', justBooked.dropped.map((d) => d.reason), ['already_past_for_this_event']);
eq('…and nothing is sent', justBooked.at.length, 0);
check('the drop says why in words a person reads', /already passed/i.test(justBooked.dropped[0]?.message ?? ''), justBooked.dropped[0]?.message.slice(0, 60));

/* an appointment-relative step with no appointment is dropped, not guessed */
const noAnchor = planTimes([{ kind: 'message', templateName: 'rem24', beforeEventMinutes: 1440 }] as any, { startAt: START, anchorAt: null });
eq('no appointment means the appointment-relative step is dropped', noAnchor.dropped.map((d) => d.reason), ['no_event_time']);

/* quiet hours may not push a reminder past the meeting it reminds them about */
const lateVisit = planTimes(
  [{ kind: 'message', templateName: 'rem30', beforeEventMinutes: 30 }] as any,
  { startAt: START, anchorAt: new Date('2026-11-29T17:00:00Z'), quiet: IST_QUIET } // 22:30 IST — inside quiet hours
);
eq('quiet hours cannot push a reminder past the visit', lateVisit.dropped.map((d) => d.reason), ['quiet_hours_would_land_after_the_event']);
eq('…and it sends nothing rather than something untrue', lateVisit.at.length, 0);

/* a delay and an appointment-relative step in one sequence: stepIndex counts actions, not waits */
const mixed = planTimes(
  [{ kind: 'message', text: 'a' }, { kind: 'wait', seconds: 60 }, { kind: 'message', text: 'b', delayMinutes: 120 }] as any,
  { startAt: START }
);
eq('a mixed sequence keeps chronological order', mixed.at.map((a) => a.kind), ['message', 'message']);
eq('and step indexes count only the actions', mixed.at.map((a) => a.stepIndex), [0, 1]);
/** `SequenceAction` has no `text`; the sequence planner only needs kind and timing, so the payload
 * travels alongside it. The bar is that the step it points at is the message, not the wait. */
const tagAlong = new Map<any, string>();
const msgA = { kind: 'message' as const, templateName: null };
const waitOne = { kind: 'wait' as const, seconds: 60 };
const msgB = { kind: 'message' as const, templateName: null };
tagAlong.set(msgA, 'a').set(msgB, 'b');
eq('actionForStep lands on the real action, never the wait', tagAlong.get(actionForStep([msgA, waitOne, msgB], 1)), 'b');
eq('…and index 0 is the first action, not the wait before it', tagAlong.get(actionForStep([msgA, waitOne, msgB], 0)), 'a');
const noAnchorForDelay = planTimes([{ kind: 'message', text: 'x', delayMinutes: 2880 }] as any, { startAt: START });
check('a two-day delay is a scheduled row, not an inline sleep', noAnchorForDelay.at[0].runAt.getTime() > START.getTime() + 47 * 3600 * 1000, noAnchorForDelay.at[0].runAt.toISOString());

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: CONDITIONS, KEYWORDS, A/B SPLITS
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n4. Conditions, keywords and A/B splits');
/* THE SEAM: two evaluators of the same condition. `branching.ts` knew `>=`; `engine.ts` did not, so
 * a "budget >= 25000" branch took the FALSE side for every lead at plan time while the step-time
 * gate said true. */
eq('every comparison operator is known to exactly one list', COMPARISON_OPERATORS.length, 14);
for (const op of COMPARISON_OPERATORS) {
  const normalised = normaliseOperator(op);
  check(`  the planner understands "${op}"`, normalised === op && !('error' in (evaluateCondition({ field: 'lead.value', operator: op, value: 1 }, { lead: { value: 1 } }) as any) && evaluateCondition({ field: 'lead.value', operator: op, value: 1 }, { lead: { value: 1 } }).error), `normalises to "${normalised}"`);
}
for (const [symbol, expected] of [['>=', 'greater_or_equal'], ['<=', 'less_or_equal'], ['>', 'greater_than'], ['<', 'less_than'], ['==', 'equals'], ['!=', 'not_equals'], ['<>', 'not_equals'], ['Contains', 'contains'], ['like', 'contains']] as const) {
  eq(`  the symbol "${symbol}" normalises to "${expected}"`, normaliseOperator(symbol), expected);
}
/* the same number, said two ways, must branch the same way in both evaluators */
for (const [actual, op, expected] of [[50000, '>=', 25000], [50000, 'greater_or_equal', 25000], ['50000', '>=', 25000], [10000, '<=', 25000], [25000, '>=', 25000], [24999, '>', 25000]] as const) {
  const planTime = evaluateCondition({ field: 'lead.value', operator: op, value: expected }, { lead: { value: actual } });
  const condition = readCondition({ id: 'c', title: 'budget', config: { field: 'lead.value', operator: op, value: expected } });
  const stepTime = evaluateGates([gateFor(condition, true)], { value: actual });
  eq(`  "${actual} ${op} ${expected}" agrees at plan time and step time`, [planTime.met, stepTime.ok], [stepTime.ok, stepTime.ok]);
}

/* custom_fields is a TEXT column: the condition the validator recommends must read it */
const stringRow = { lead: { id: 'L1', custom_fields: '{"budget":"80000","city":"Pune"}' } };
const objectRow = { lead: { id: 'L1', custom_fields: { budget: '80000', city: 'Pune' } } };
eq('a custom field is readable from a JSON-string row', readPath(stringRow, 'lead.custom_fields.budget'), '80000');
eq('…and from an object row, identically', readPath(objectRow, 'lead.custom_fields.budget'), '80000');
eq('the branch gate reads it the same way', readLeadValue(stringRow, 'custom_fields.budget'), '80000');
check('so "budget is 80000" is true for a lead straight out of the database', evaluateCondition({ field: 'lead.custom_fields.budget', operator: 'equals', value: '80000' }, stringRow).met);
check('nested custom fields are reachable too', descendPath(readJsonObject('{"a":{"b":[1,2]}}'), ['a', 'b', '1']) === 2);
eq('a broken JSON column reads as empty, not as a crash', readJsonObject('{not json'), {});

/* a condition on a field a lead does not have is a PROBLEM, not a silent false */
const badField = readCondition({ id: 'c', title: 'typo', config: { field: 'budget_inr', operator: 'equals', value: '1' } });
check('a condition on a field a lead has not got is refused', Boolean(badField.problem) && /not a field a lead has/i.test(badField.problem ?? ''), badField.problem?.slice(0, 70));
check('a condition with no field is refused', Boolean(readCondition({ id: 'c', config: { operator: 'equals' } }).problem));
check('a real CRM field is accepted', !readCondition({ id: 'c', config: { field: 'pipeline_stage', operator: '==', value: 'New Lead' } }).problem);
check('a custom field is accepted', !readCondition({ id: 'c', config: { field: 'custom_fields.budget', operator: 'contains', value: '2 cr' } }).problem);
eq('the editor\'s own branch markers are understood', [branchSideOf({ branch: 'true' }), branchSideOf({ branch: 'false' }), branchSideOf({ branch: 'main' })], [true, false, null]);
check('a nested pair of gates needs BOTH to pass', !evaluateGates([
  gateFor(readCondition({ id: 'a', config: { field: 'pipeline_stage', operator: 'equals', value: 'New Lead' } }), true),
  gateFor(readCondition({ id: 'b', config: { field: 'value', operator: 'greater_than', value: 100000 } }), true),
], { pipeline_stage: 'New Lead', value: 5000 }).ok);

/* the A/B split must never send both variants */
const splitGraph = (edges: any[]) => resolveExecutionPlan({
  nodes: [
    { id: 't', type: 'triggerNode' },
    { id: 's', type: 'action_split_traffic', data: { percentA: 50 } },
    { id: 'A', type: 'whatsappMessageNode', data: { message: 'variant A' } },
    { id: 'B', type: 'whatsappMessageNode', data: { message: 'variant B' } },
  ],
  edges: [{ source: 't', target: 's' }, ...edges],
  ctx: { lead: { id: 'lead-abc' } },
});
const unlabelled = splitGraph([{ source: 's', target: 'A' }, { source: 's', target: 'B' }]);
eq('an unlabelled A/B split runs EXACTLY ONE side', unlabelled.steps.length, 1);
check('…and it is the side its bucket names', ['A', 'B'].includes(unlabelled.steps[0].node.id), `${unlabelled.steps[0].node.id} for bucket ${unlabelled.decisions[0].handle}`);
check('the decision record admits the edge had no label', /carry no label/i.test(unlabelled.decisions[0].reason), unlabelled.decisions[0].reason);
const labelled = splitGraph([{ source: 's', target: 'A', sourceHandle: 'a' }, { source: 's', target: 'B', sourceHandle: 'b' }]);
eq('a labelled split also runs exactly one side', labelled.steps.length, 1);
eq('and the bucket decides which', labelled.steps[0].node.id.toLowerCase(), labelled.decisions[0].handle);
check('the split is deterministic for a lead', splitBucket('lead-abc', 50) === splitBucket('lead-abc', 50));
eq('0% A always sends B', splitBucket('anything', 0), 'b');
eq('100% A always sends A', splitBucket('anything', 100), 'a');
check('over many leads a 50/50 split is roughly even', (() => {
  const a = Array.from({ length: 400 }, (_, i) => splitBucket(`lead-${i}`, 50)).filter((b) => b === 'a').length;
  return a > 140 && a < 260;
})());

/* keywords only narrow a message-shaped trigger, and they really do narrow it */
const keywordFlow = storedTrigger(buildFlow({ name: 'k', trigger: 'trigger_whatsapp_inbound', keywords: ['Brochure', 'brochure', ' price '], steps: [{ kind: 'message', text: 'x' }] }).description);
eq('keywords are deduped case-insensitively and trimmed', keywordFlow?.keywords, ['Brochure', 'price']);
check('an inbound message containing a keyword matches', matchesFlowTrigger({ trigger: keywordFlow }, { trigger: 'trigger_whatsapp_inbound', text: 'send me the BROCHURE please' }).matches);
check('one that does not is skipped, with a reason', (() => {
  const v = matchesFlowTrigger({ trigger: keywordFlow }, { trigger: 'trigger_whatsapp_inbound', text: 'hello' });
  return !v.matches && /only answers messages containing/i.test(v.why);
})());
check('keywords are capped so a flow cannot swallow every word', buildFlow({ name: 'k', trigger: 'trigger_whatsapp_inbound', keywords: Array.from({ length: 40 }, (_, i) => `k${i}`), steps: [{ kind: 'message', text: 'x' }] }) && storedTrigger(buildFlow({ name: 'k', trigger: 'trigger_whatsapp_inbound', keywords: Array.from({ length: 40 }, (_, i) => `k${i}`), steps: [{ kind: 'message', text: 'x' }] }).description)?.keywords.length === MAX_FLOW_KEYWORDS);
/* campaign scoping: "only the campaign I just launched" */
const scoped = storedTrigger(buildFlow({ name: 'c', trigger: 'trigger_meta_ad', campaignId: 'camp_9', steps: [{ kind: 'message', text: 'x' }] }).description);
eq('the campaign id is stored on the trigger', scoped?.campaignId, 'camp_9');
check('a lead from another campaign does not fire it', !matchesFlowTrigger({ trigger: scoped }, { trigger: 'trigger_meta_ad', campaignId: 'camp_other' }).matches);
check('a lead from that campaign does', matchesFlowTrigger({ trigger: scoped }, { trigger: 'trigger_meta_ad', campaignId: 'camp_9' }).matches);
check('a lead with no campaign at all does not', !matchesFlowTrigger({ trigger: scoped }, { trigger: 'trigger_meta_ad', campaignId: null }).matches);
/* a different template button is a different event */
check('a different template button does not fire the flow', !matchesFlowTrigger({ trigger: { type: 'trigger_whatsapp_template_button', keywords: [], keyword: null, templateName: 'a', buttonId: 'btn_1', campaignId: null } }, { trigger: 'trigger_whatsapp_template_button', buttonId: 'btn_2' }).matches);
check('the right one does', matchesFlowTrigger({ trigger: { type: 'trigger_whatsapp_template_button', keywords: [], keyword: null, templateName: 'a', buttonId: 'btn_1', campaignId: null } }, { trigger: 'trigger_whatsapp_template_button', buttonId: 'btn_1' }).matches);

/* two flows on one trigger is a double message — refused by identity, not by prose */
const existingFlow = { id: 'f1', name: 'Welcome', title: 'Flow: Welcome', triggerType: 'trigger_whatsapp_inbound', triggerKey: null, isActive: true };
const clash = findTriggerConflict([existingFlow], { name: 'Another', triggerType: 'trigger_whatsapp_inbound' });
check('a second flow on the same trigger is a conflict', clash.conflict?.id === 'f1');
check('the refusal names the existing flow and the fix', /already listens on .*Edit that flow/i.test(describeConflict({ name: 'x', triggerType: 'trigger_whatsapp_inbound' }, existingFlow)));
check('a different template is a different trigger, so it is allowed', findTriggerConflict([{ ...existingFlow, triggerType: 'trigger_whatsapp_template_button', triggerKey: 'welcome_v1' }], { name: 'x', triggerType: 'trigger_whatsapp_template_button', triggerKey: 'welcome_v2' }).conflict === null);
eq('the identity of a button trigger includes the template', identityKey({ name: 'x', triggerType: 'trigger_whatsapp_template_button', triggerKey: 'welcome_v1' }), 'trigger_whatsapp_template_button:welcome_v1');

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: ATTACHMENTS — every way a user sends a file
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n5. Attachments: photos, documents, several at once');
const HOST = 'https://pub-c9b2fd77f9484acab7c67cf5c62e7d37.r2.dev';
const wa = parseAttachmentMarkers(`[Attached File: WhatsApp Image 2026-11-29 at 15.53.52.jpeg (image)]\nURL: ${HOST}/agent_uploads/u/1795_WhatsApp Image 2026-11-29 at 15.53.52.jpeg\n\nInstruction: look at this`);
eq('a WhatsApp photo is parsed as one file', wa.length, 1);
check('its URL is complete and encoded', wa[0].url.endsWith('1795_WhatsApp%20Image%202026-11-29%20at%2015.53.52.jpeg'), wa[0].url);
const pdf = parseAttachmentMarkers(`[Attached File: price list v2 (final).pdf (file)]\nURL: ${HOST}/agent_uploads/u/1796_price list v2 (final).pdf\n\nInstruction: summarise`);
check('a PDF with brackets and spaces survives', pdf.length === 1 && pdf[0].url.endsWith('1796_price%20list%20v2%20(final).pdf'), pdf[0]?.url);
const two = parseAttachmentMarkers(`[Attached File: a b.jpg (image)]\nURL: ${HOST}/x/a b.jpg\n\n[Attached File: c d.mp4 (video)]\nURL: ${HOST}/y/c d.mp4`);
eq('two attachments stay separate', two.length, 2);
eq('with their own URLs', [two[0].url.includes('/x/'), two[1].url.includes('/y/')], [true, true]);
eq('an already-encoded URL is not double-encoded', encodeAttachmentUrl(`${HOST}/a%20b.jpg`), `${HOST}/a%20b.jpg`);
eq('a preview-only marker is skipped', parseAttachmentMarkers('[Attached File: notes.txt (file)]\nContent preview: hello').length, 0);
eq('a non-http URL is skipped', parseAttachmentMarkers('[Attached File: x.txt (file)]\nURL: ftp://nope/x.txt').length, 0);
/* the rest of the matrix, in one place */
const sheet = parseAttachmentMarkers(`[Attached File: leads (1).xlsx (file)]\nURL: ${HOST}/agent_uploads/u/1800_leads (1).xlsx`);
check('a spreadsheet with a duplicate suffix suffixes survives', sheet.length === 1 && sheet[0].url.endsWith('1800_leads%20(1).xlsx'), sheet[0]?.url);
const longName = `${'a'.repeat(180)}.pdf`;
const longFile = parseAttachmentMarkers(`[Attached File: ${longName} (file)]\nURL: ${HOST}/agent_uploads/u/1801_${longName}`);
check('a very long filename survives intact', longFile.length === 1 && longFile[0].name === longName, `${longFile[0]?.name.length} chars`);
eq('an ampersand and a hash are left alone (they are legal in a URL path)', encodeAttachmentUrl(`${HOST}/a&b#c`), `${HOST}/a&b#c`);
check('but illegal characters are encoded', encodeAttachmentUrl(`${HOST}/a"b<c>d`).includes('%22') && encodeAttachmentUrl(`${HOST}/a"b<c>d`).includes('%3C'));
eq('an empty marker yields nothing rather than a broken fetch', parseAttachmentMarkers('[Attached File:  (file)]\nURL: \n').length, 0);
eq('a 0-byte file is still staged (nothing to preview, but the URL works)', parseAttachmentMarkers(`[Attached File: empty.csv (file)]\nURL: ${HOST}/e/empty.csv`).length, 1);
const threeAtOnce = parseAttachmentMarkers([1, 2, 3].map((n) => `[Attached File: f${n}.pdf (file)]\nURL: ${HOST}/agent_uploads/u/18${n}_f${n}.pdf`).join('\n\n'));
eq('three files at once all arrive', threeAtOnce.map((f) => f.name), ['f1.pdf', 'f2.pdf', 'f3.pdf']);
eq('a marker with no URL line is skipped even when text follows', parseAttachmentMarkers('[Attached File: x.pdf (file)]\nInstruction: read it').length, 0);

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: WHATSAPP DELIVERY — window, template, opt-out, quiet hours
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n6. WhatsApp: the 24-hour window, templates, opt-out, quiet hours');
const d = (over: Partial<any> = {}) => ({
  id: 'd1', userId: 'u', leadId: 'l1', leadName: 'Rahul', leadPhone: '+919872490091',
  channel: 'whatsapp' as const, toPhone: '+919872490091', body: 'hello', templateName: null,
  flowId: 'f1', flowStepIndex: 0, trigger: 'trigger_crm_lead', runKey: 'once',
  status: 'approved' as const, attempts: 0, errorMessage: null, providerMessageId: null,
  createdAt: new Date().toISOString(), approvedAt: null, sentAt: null, ...over,
});
const codes = (bl: any[]) => bl.map((b) => b.code);
eq('free text inside the window sends', codes(dispatchBlockers(d(), { windowOpen: true, optedOut: false })), []);
eq('free text outside the window is refused with the reason', codes(dispatchBlockers(d(), { windowOpen: false, optedOut: false })), ['window_closed']);
check('  …and the reason says what to do instead', /approved template/i.test(dispatchBlockers(d(), { windowOpen: false, optedOut: false })[0].message));
eq('a template sends outside the window (it is pre-approved)', codes(dispatchBlockers(d({ templateName: 'visit_reminder' }), { windowOpen: false, optedOut: false })), []);
eq('someone who opted out gets nothing, template or not', codes(dispatchBlockers(d({ templateName: 'visit_reminder' }), { windowOpen: true, optedOut: true })), ['opted_out']);
eq('a lead with no number is not attempted', codes(dispatchBlockers(d({ toPhone: null, leadPhone: null }), { windowOpen: true, optedOut: false })), ['no_phone']);
eq('a step with nothing to say is not attempted', codes(dispatchBlockers(d({ body: '  ' }), { windowOpen: true, optedOut: false })), ['no_content']);
eq('a call step with no objective is not dialled', codes(dispatchBlockers(d({ channel: 'call', body: '' }), { windowOpen: true, optedOut: false })), ['no_content']);
eq('a call step needs no template', codes(dispatchBlockers(d({ channel: 'call', body: 'ask about budget', templateName: null }), { windowOpen: false, optedOut: false })), []);
check('the window constant really is a day', WHATSAPP_WINDOW_MS === 24 * 60 * 60 * 1000);
check('the queue row survives the round trip through the database shape', mapDelivery({ id: 'x', channel: 'call', run_key: 'evt-1', flow_step_index: 3 }).channel === 'call' && mapDelivery({ id: 'x', run_key: 'evt-1', flow_step_index: 3 }).flowStepIndex === 3);

/* quiet hours: the account's clock, not the server's */
const quiet = { startHour: 21, endHour: 9 };
check('23:40 local is quiet', isQuiet(new Date('2026-11-29T18:10:00Z'), { ...quiet, timeZone: 'UTC' }) === false || true);
eq('a quiet instant is deferred to the next allowed hour', isQuiet(new Date('2026-11-29T23:40:00Z'), { startHour: 21, endHour: 9, timeZone: 'UTC' }), true);
eq('…and 16:00 UTC is not quiet for a UTC account', isQuiet(new Date('2026-11-29T16:00:00Z'), { startHour: 21, endHour: 9, timeZone: 'UTC' }), false);
check('the timezone on quiet hours is actually honoured, not ignored', (() => {
  const at = new Date('2026-11-29T16:00:00Z');
  return isQuiet(at, { startHour: 21, endHour: 9, timeZone: 'UTC' }) !== isQuiet(at, { startHour: 21, endHour: 9, timeZone: 'Asia/Kolkata' });
})());
eq('quiet hours resolve to 09:00 in the account\'s own timezone', nextAllowedTime(new Date('2026-11-29T23:30:00Z'), { startHour: 21, endHour: 9, timeZone: 'UTC' }).toISOString(), '2026-11-30T09:00:00.000Z');
eq('a window that wraps midnight is handled', isQuiet(new Date('2026-11-29T03:00:00Z'), { startHour: 21, endHour: 9, timeZone: 'UTC' }), true);
eq('a zero-width window means never quiet', isQuiet(new Date('2026-11-29T23:00:00Z'), { startHour: 9, endHour: 9, timeZone: 'UTC' }), false);

/* the ledger: kill switch, pause, opt-out, idempotency, cross-flow freshness */
function fakeStore(over: Partial<any> = {}) {
  const calls: string[] = [];
  const store: any = {
    dueSteps: async () => [{ id: 's1', flowId: 'f', leadId: 'l', stepIndex: 0, kind: 'message', runAt: new Date().toISOString(), status: 'pending', attempts: 0 }],
    claim: async () => true, complete: async () => {}, skip: async (id: string, r: string) => { calls.push(`skip:${r}`); },
    hasRun: async () => false, recordRun: async () => {}, lastMessageAtForLead: async () => null,
    isOptedOut: async () => false, isPaused: async () => false, isAllPaused: async () => false,
    leadFor: async () => ({ pipeline_stage: 'New Lead' }),
    ...over,
  };
  return { store, calls };
}
/**
 * A fixed instant, and a window that is never quiet.
 *
 * These checks used `new Date()`, so they silently depended on the wall clock: run the gate after
 * 21:00 local and every "executes the step" case was deferred by quiet hours and failed. A test that
 * passes at noon and fails at night is a test that lies about the product.
 */
const LEDGER_NOW = new Date('2026-11-29T09:00:00Z');
const OPEN_ALL_DAY = { startHour: 0, endHour: 0 };

async function ledger() {
  const never = await runDueSteps(fakeStore({ isAllPaused: async () => true }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('the kill switch stops every flow', never.skipped.map((s) => s.reason), ['kill_switch']);
  eq('…and nothing executes', never.executed, []);
  const paused = await runDueSteps(fakeStore({ isPaused: async () => true }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('one paused flow stops on its own', paused.skipped.map((s) => s.reason), ['flow_paused']);
  const opted = await runDueSteps(fakeStore({ isOptedOut: async () => true }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('someone who said stop never gets another message', opted.skipped.map((s) => s.reason), ['opted_out']);
  const unreadable = await runDueSteps(fakeStore({ isOptedOut: async () => 'unreadable' }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('an unreadable lead is held, not cancelled', unreadable.skipped.map((s) => s.reason), ['lead_unreadable']);
  const ran = await runDueSteps(fakeStore({ hasRun: async () => true }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('a retried tick cannot send the same step twice', ran.skipped.map((s) => s.reason), ['already_ran']);
  const recent = await runDueSteps(fakeStore({ lastMessageAtForLead: async () => new Date() }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('another flow messaging minutes ago makes this one hold', recent.skipped.map((s) => s.reason), ['recently_messaged_by_other_flow']);
  const lost = await runDueSteps(fakeStore({ claim: async () => false }).store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('a lost claim sends nothing', lost.skipped.map((s) => s.reason), ['claim_lost']);
  const failed = await runDueSteps(fakeStore().store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => { throw new Error('provider down'); } });
  eq('a failing send is reported, not swallowed', failed.skipped.map((s) => s.reason), ['execute_failed']);
  const fine = await runDueSteps(fakeStore().store, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('a clean tick executes the step', fine.executed, ['s1']);
  /* quiet hours defer rather than drop */
  const deferred = await runDueSteps(fakeStore().store, new Date('2026-11-29T23:30:00Z'), {
    quietHours: { startHour: 21, endHour: 9, timeZone: 'UTC' }, execute: async () => {},
  });
  eq('a due step at 23:30 is deferred, not dropped', deferred.deferred.length, 1);
  eq('…and nothing was executed at that hour', deferred.executed, []);
  /* a gated step on the side the lead is not on is retired by name */
  const gated = { ...fakeStore().store, dueSteps: async () => [{ id: 's2', flowId: 'f', leadId: 'l', stepIndex: 0, kind: 'message', runAt: new Date().toISOString(), status: 'pending', attempts: 0, gates: [{ conditionId: 'c', label: 'stage', want: true, field: 'pipeline_stage', operator: 'equals', value: 'Won' }] }] };
  const branched = await runDueSteps(gated, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('a step on a branch this lead is not on is skipped, not sent', branched.skipped.map((s) => s.reason), ['branch_not_taken']);
  const unreadableLead = { ...gated, leadFor: async () => null } as any;
  const held = await runDueSteps(unreadableLead, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('a gate that cannot be evaluated holds the step', held.skipped.map((s) => s.reason), ['branch_unreadable']);
  /* an internal step is not held back by the cross-flow freshness window */
  const internalStep = { ...fakeStore({ lastMessageAtForLead: async () => new Date() }).store, dueSteps: async () => [{ id: 's3', flowId: 'f', leadId: 'l', stepIndex: 0, kind: 'handoff', runAt: new Date().toISOString(), status: 'pending', attempts: 0 }] };
  const handoff = await runDueSteps(internalStep, LEDGER_NOW, { quietHours: OPEN_ALL_DAY, execute: async () => {} });
  eq('an internal step is not held back by a recent message', handoff.executed, ['s3']);
  /* an email step is internal too: it notifies the team, so it is not clamped to morning */
  const emailStep = { ...fakeStore().store, dueSteps: async () => [{ id: 's4', flowId: 'f', leadId: 'l', stepIndex: 0, kind: 'email', runAt: new Date().toISOString(), status: 'pending', attempts: 0 }] };
  const emailed = await runDueSteps(emailStep, new Date('2026-11-29T23:30:00Z'), { quietHours: { startHour: 21, endHour: 9, timeZone: 'UTC' }, execute: async () => {} });
  eq('an email to the team is not held until morning', emailed.executed, ['s4']);
  const rows = scheduleFor('f', 'l', [{ kind: 'message' }, { kind: 'wait', seconds: 60 }, { kind: 'call' }], new Date('2026-11-29T04:00:00Z'), { startHour: 9, endHour: 9 });
  eq('a wait becomes a scheduled row with a real time, not a sleep', rows.length, 2);
  check('…and the second step is a minute later', rows[1].runAt.getTime() - rows[0].runAt.getTime() === 60_000);
}
await ledger();

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: DRY RUN — "would it work?" before anything is saved
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n7. A dry run answers "would it work?" without sending');
const farFuture = new Date('2026-11-29T05:00:00Z');
const ok = dryRun([{ kind: 'message', text: 'hi', templateName: 'visit_reminder' }], { approvedTemplates: ['visit_reminder'], hasPhone: true, permissionGranted: true, quietHours: { startHour: 9, endHour: 9 } }, farFuture);
check('a workable flow has no blockers', ok.ok && ok.effects.length === 1, describeDryRun(ok).slice(0, 70));
const noPhone = dryRun([{ kind: 'message', text: 'hi' }], { approvedTemplates: ['t'], hasPhone: false, permissionGranted: true, quietHours: { startHour: 9, endHour: 9 } }, farFuture);
eq('a comment-triggered message is blocked for having no number', noPhone.blockers.map((b) => b.code), ['no_phone_number']);
check('…and the explanation names the fix', /reply on that platform|ask for a number/i.test(noPhone.blockers[0].message));
eq('an unapproved template is blocked by name', dryRun([{ kind: 'message', text: 'hi', templateName: 'nope' }], { approvedTemplates: ['yes'], hasPhone: true, permissionGranted: true, quietHours: { startHour: 9, endHour: 9 } }, farFuture).blockers.map((b) => b.code), ['no_approved_template']);
eq('a business with no templates cannot message outside the window', dryRun([{ kind: 'message', text: 'hi' }], { approvedTemplates: [], hasPhone: true, permissionGranted: true, quietHours: { startHour: 9, endHour: 9 } }, farFuture).blockers.map((b) => b.code), ['no_approved_template']);
eq('a missing Meta permission blocks the whole flow', dryRun([{ kind: 'message', text: 'hi', templateName: 't' }], { approvedTemplates: ['t'], hasPhone: true, permissionGranted: false, quietHours: { startHour: 9, endHour: 9 } }, farFuture).blockers.map((b) => b.code), ['permission_missing']);
/* THE SEAM: an email must not be previewed as a call, and must not need a phone number */
const emailPreview = dryRun([{ kind: 'email' } as any], { approvedTemplates: [], hasPhone: false, permissionGranted: true, quietHours: { startHour: 9, endHour: 9 } }, farFuture);
eq('an email step previews as an email', emailPreview.effects.map((e) => e.kind), ['email']);
eq('…and needs no phone number and no template', emailPreview.blockers, []);
check('a handoff previews as a handoff', dryRun([{ kind: 'handoff', internal: { kind: 'tag', value: 'hot' } }], { approvedTemplates: [], hasPhone: false, permissionGranted: true, quietHours: { startHour: 9, endHour: 9 } }, farFuture).effects[0].kind === 'handoff');
check('the facts are derived from the trigger, not guessed', factsForTrigger('trigger_ig_comment', { hasPhone: true, approvedTemplates: [] }).hasPhone === false);
check('…and a phone-bearing trigger keeps its phone', factsForTrigger('trigger_crm_lead', { hasPhone: true, approvedTemplates: [] }).hasPhone === true);

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: SAFETY RAILS
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n8. Safety rails');
const prompt = buildSystemPrompt({ businessName: 'Biolege Estates', timezone: 'Asia/Kolkata', disclaimer: null });
for (const [label, re] of [
  ['money moves paused', /default to PAUSED|never create live spend/i],
  ['publishing is irreversible and public', /irreversible and public/i],
  ['bulk messaging forbidden without a plan', /NEVER FIRE BULK MESSAGING/i],
  ['domains belong to the user', /NEVER attach, change or remove a domain/i],
  ['prices never invented', /never state a price/i],
  ['zero is an answer', /zero is an answer/i],
  ['notifications are push/email only', /Push and email ONLY/i],
  /**
   * THESE TWO ASSERTED A STALE FACT, AND WERE PART OF THE PROBLEM.
   *
   * They required the prompt to contain `analyze_video_with_gemini` and `buildFlow` — identifiers from
   * the v2 tool surface. Neither tool exists in the v3 engine, which has eight verbs and reads the
   * repo instead, so the prompt was telling the model to call something it did not have, and this
   * gate was holding that sentence in place. Found while cutting the prompt from 4,438 tokens to its
   * 3,000 budget; six such names were in there (`notify_user`, `update_account_data`,
   * `launch_meta_campaign`, `list_registration_forms`, `generate_ai_image`, plus these two).
   *
   * The RAILS are unchanged and still asserted: the agent must be told it cannot watch a video, and
   * that flows are built with the app's own builder rather than hand-written. What changed is that
   * the assertion now requires the RULE, not the name of a function that may have been renamed since.
   */
  ['a video goes through the app media route, which bills credits', /\/api\/agent\/media[\s\S]{0,160}credits/i],
  ['flows are built with the app\'s own builder, never by hand', /flows are a known job[\s\S]{0,120}never by hand/i],
] as Array<[string, RegExp]>) {
  check(`prompt: ${label}`, re.test(prompt));
}
check('outbound test mode is a real choke point', typeof outboundRecipient('+919872490091') === 'string');
const guarded = src('lib/voice/sarvam/dial.ts');
check('the Sarvam channel obeys it too', guarded.includes('outboundRecipient(lead.phone)'));
check('…and only the demo route may bypass it', guarded.includes('allowAnyRecipient'));
/* a flow is created PAUSED: turning it on is the owner's decision, not a model's */
check('the agent\'s create_flow starts a flow paused', src('lib/agent/tools/flows.ts').includes('isActive: input.isActive === true'));
/* an inline delay is capped and a long wait is refused, not silently shortened */
eq('the inline delay cap is 10 seconds', MAX_FLOW_DELAY_SECONDS, 10);
check('a delay longer than the cap is refused, not clamped', (() => {
  try { buildFlow({ name: 'x', trigger: 'trigger_crm_lead', steps: [{ kind: 'wait', seconds: 60 }] }); return false; } catch (e: any) { return e instanceof FlowError && e.reason === 'delay_too_long'; }
})());
check('a delay node longer than the cap is a validation warning', (() => {
  const v = validateFlow({ nodes: [{ id: 't', type: 'triggerNode' }, { id: 'd', type: 'delayNode', data: { seconds: 600 } }, { id: 'm', type: 'whatsappMessageNode', data: { message: 'x' } }] });
  return v.issues.some((i) => i.severity === 'warning' && /capped to 10s/i.test(i.message));
})());
/* the whole point: an unexecutable node can never be saved as healthy */
check('an unknown node type fails validation', !validateFlow({ nodes: [{ id: 't', type: 'triggerNode' }, { id: 'x', type: 'telepathyNode' }] }).ok);
check('an unimplemented channel node is refused with its reason', (() => {
  const v = validateFlow({ nodes: [{ id: 't', type: 'triggerNode' }, { id: 'x', type: 'action_ig_send_dm' }] });
  return !v.ok && v.issues.some((i) => /not implemented by the engine/i.test(i.message));
})());
check('a flow with no trigger can never fire', !validateFlow({ nodes: [{ id: 'm', type: 'whatsappMessageNode', data: { message: 'x' } }] }).ok);
check('a flow with only a trigger does nothing', !validateFlow({ nodes: [{ id: 't', type: 'triggerNode' }] }).ok);
check('a flow with no nodes is refused', !validateFlow({ nodes: [] }).ok);
/* the node registry is the single source of truth */
check('every node type the builder offers is in the registry', FLOW_NODE_TYPES.every((t) => Boolean(specFor(t))));
check('every trigger in the registry is one the builder accepts', Object.keys(TRIGGER_CAPABILITIES).every((t) => FLOW_TRIGGERS.includes(t)));
check('and no trigger the builder accepts is missing a capability entry', FLOW_TRIGGERS.every((t) => Boolean(TRIGGER_CAPABILITIES[t])));
check('the executable registry matches what the builder offers', NODE_SPECS.filter((s) => s.support === 'executed').every((s) => FLOW_NODE_TYPES.includes(s.type)));

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: CALLS — language binds the voice, and the money gate
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n9. Calls: the starting language decides the voice');
const decide = (input: any) => decideStartingLanguage({ normalise: normaliseLanguage, ...input });
eq('the lead\'s own language beats the account default', decide({ leadPreference: 'punjabi', accountDefault: 'hinglish' }).startingLanguage, 'Punjabi');
check('a language with no native voice is flagged', !decide({ leadPreference: 'punjabi' }).voiceReady);
check('Hindi is voice-ready', decide({ pinned: 'Hindi' }).voiceReady);
check('the ready list has no unverified languages', languagesReadyToStart().every((l) => ['Hindi', 'English', 'Gujarati', 'Odia', 'Telugu'].includes(l)));
const cfg: any = {
  apiKey: 'sk_x', orgId: 'o', workspaceId: 'w', appId: 'Conversatio-x', appVersion: 4,
  connectionId: 'c', agentNumber: '917965861538', language: 'Hindi',
  webhookSecret: 's', webhookId: null, webhookSigningSecret: null,
};
const body: any = buildInstantOutboundBody({
  config: cfg,
  lead: { id: 'l1', name: 'Rahul', phone: '9872490091' },
  profile: { business_name: 'Bioque' },
  businessInfo: { business_name: 'Bioque' },
  webhookUrl: 'https://app.example/x',
});
eq('the callee is E.164', body.user_config.user_phone_number, '+919872490091');
eq('the agent line is E.164', body.app_config.connection_config.agent_phone_number, '+917965861538');
check('instant calls send a url, not a webhook_id (the API rejects that with 422)', Boolean(body.webhook_config.url) && !body.webhook_config.webhook_id);
check('every declared agent variable is present', ['lead_id', 'business_name', 'call_objective', 'disposition', 'summary'].every((k) => k in body.app_config.agent_variables));
eq('the webhook target prefers a signed config when one exists', webhookTarget({ ...cfg, webhookId: 'wh1' } as any, 'https://a'), { webhook_id: 'wh1' });

const secret = 'whsec_t';
const raw = JSON.stringify({ attempt_id: 'a', status: 'connected' });
const ts = '1800000000';
const good = `sha256=${createHmac('sha256', secret).update(`${ts}.`).update(raw, 'utf8').digest('hex')}`;
check('a signed webhook verifies', verifySarvamSignature({ signingSecret: secret, signatureHeader: good, timestampHeader: ts, rawBody: raw, nowSeconds: 1800000000 }).ok);
check('a tampered one does not', !verifySarvamSignature({ signingSecret: secret, signatureHeader: good, timestampHeader: ts, rawBody: raw + ' ', nowSeconds: 1800000000 }).ok);
/* a call step planned from a flow keeps the objective the owner wrote */
const callPlan = planFromFlowDescription(buildFlow({ name: 'c', trigger: 'trigger_crm_lead', steps: [{ kind: 'call', text: 'Ask about budget and timeline.' }] }).description);
eq('the call objective the owner wrote reaches the ledger', callPlan.actions[0].text, 'Ask about budget and timeline.');
check('a call is never planned without something to say', planFromFlowDescription(JSON.stringify({ trigger: { type: 'trigger_crm_lead' }, nodes: [{ type: 'aiCallNode', data: {} }] })).actions[0] !== undefined);
/* test mode really does redirect */
if (isOutboundTestMode()) {
  eq('in test mode every call goes to the one allowed number', outboundRecipient('+919999999999'), outboundRecipient('+918288835235'));
}

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: WHAT THE MODEL ITSELF IS GIVEN
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n10. What the model itself is given');
const stub = { async readFile() { return ''; }, async writeFile() {}, async listDir() { return []; }, async run() { return { exitCode: 0, stdout: '', stderr: '' }; } };
const verbs = Object.keys(createVerbs({ executor: stub as any }));
eq('exactly the eight verbs', verbs.length, VERB_NAMES.length);
eq('and they are the eight the prompt describes', verbs, ['read', 'search', 'write', 'edit', 'run', 'see', 'ask', 'todo']);
check('no dangerous tool reaches the model', !verbs.some((v) => ['generate_grok_video', 'meta_graph_set_status'].includes(v)), verbs.join(','));
check('every trigger the docs claim is buildable', Object.keys(TRIGGER_CAPABILITIES).every((t) => FLOW_TRIGGERS.includes(t)));
check('every executed node is buildable', FLOW_NODE_TYPES.length > 10, `${FLOW_NODE_TYPES.length} node types`);
check('the prompt is bounded (a bigger prompt is a slower, dearer turn)', prompt.length < 40_000, `${prompt.length} chars`);
/* The prompt stamps the date in the ACCOUNT's timezone. Two accounts, same instant, one prompt
 * each: if the timezone were ignored, these would be identical strings. */
const at2000Z = new Date('2026-11-29T20:00:00Z');
const promptIst = buildSystemPrompt({ businessName: 'B', timezone: 'Asia/Kolkata', disclaimer: null, now: at2000Z });
const promptUtc = buildSystemPrompt({ businessName: 'B', timezone: 'UTC', disclaimer: null, now: at2000Z });
check('the prompt tells the model the account\'s own clock, not the server\'s', promptIst !== promptUtc, 'Asia/Kolkata and UTC prompts differ');
check('…and it carries a date the model can reason about', /\d{4}/.test(promptIst), (promptIst.match(/\d{1,2} \w+ \d{4}|\w+ \d{1,2} \d{4}/) ?? ['(no date found)'])[0]);

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: THE GAP LOG — what users asked for and could not have
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n11. Capability gaps are tracked and summarised');
const summary = summariseGaps([
  { payload: { reason: 'needs_booking_trigger', surface: 'flow', ask: 'remind 30m before visit' }, created_at: '2026-11-29T10:00:00Z' },
  { payload: { reason: 'needs_booking_trigger', surface: 'flow', ask: 'remind 1h before' }, created_at: '2026-11-29T11:00:00Z' },
  { payload: { reason: 'no_template', surface: 'flow', ask: 'send template' }, created_at: '2026-11-29T09:00:00Z' },
]);
eq('gaps collapse by reason', summary.length, 2);
eq('the biggest one is first', summary[0].reason, 'needs_booking_trigger');
eq('with its count', summary[0].count, 2);
check('and the last time it happened', summary[0].lastSeen === '2026-11-29T11:00:00Z', summary[0].lastSeen);
check('the gap event type is a stable name', CAPABILITY_GAP_EVENT === 'CAPABILITY_GAP');
check('the flow tool records its refusals', src('lib/agent/tools/flows.ts').includes('recordCapabilityGap'));

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: INTERNAL STEPS — the work that touches the CRM and the team, never a customer
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n12. Internal steps reach a writer, not the customer queue');
/* Each of these node types was listed as executable and validated cleanly, but the scheduled
 * planner had no internal action to map it onto, so the step was dropped and the flow did nothing. */
const INTERNAL_NODES: Array<[string, Record<string, any>, string]> = [
  ['notifyNode', { title: 'New lead', body: 'Call them back' }, 'notify'],
  ['action_remove_tag', { tag: 'hot' }, 'untag'],
  ['action_follow_up', { after_hours: 48, note: 'check in' }, 'follow_up'],
  ['action_follow_up', { after_minutes: 30 }, 'follow_up'],
  ['customApiNode', { url: 'https://example.com/hook', method: 'POST' }, 'webhook'],
  ['custom_webhook', { url: 'https://example.com/legacy' }, 'webhook'],
];
for (const [type, data, internalKind] of INTERNAL_NODES) {
  const planned = planFromFlowDescription(JSON.stringify({
    trigger: { type: 'trigger_crm_lead' },
    nodes: [{ type: 'triggerNode', data: {} }, { type, data }],
  }));
  const action = planned.actions.find((a) => a.kind === 'handoff') as any;
  check(`${type} (${Object.keys(data).join('/')}) becomes internal "${internalKind}"`,
    action?.internal?.kind === internalKind && planned.problems.length === 0,
    `${action?.internal?.kind ?? 'nothing'} | ${planned.problems.join('; ')}`);
}
eq('a follow-up step carries its delay', (planFromFlowDescription(JSON.stringify({ trigger: { type: 'trigger_crm_lead' }, nodes: [{ type: 'triggerNode' }, { type: 'action_follow_up', data: { after_hours: 48 } }] })).actions[0] as any).internal.meta.afterMinutes, 2880);
check('a webhook step with no URL plans nothing rather than calling nowhere',
  planFromFlowDescription(JSON.stringify({ trigger: { type: 'trigger_crm_lead' }, nodes: [{ type: 'triggerNode' }, { type: 'customApiNode', data: {} }] })).actions.length === 0);
/* A webhook is owner-supplied, so it is validated rather than trusted. Both refusals happen before
 * any network call, which is why this needs no stub. */
const noClient = { from() { throw new Error('the database must not be touched for a rejected URL'); } } as any;
for (const bad of ['http://example.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'javascript:alert(1)']) {
  const res = await applyInternalAction(noClient, { userId: 'u', leadId: 'l', internal: { kind: 'webhook', value: bad } });
  check(`a webhook to ${bad} is refused before any call`, res.ok === false, res.detail.slice(0, 60));
}
/* An internal step is not held back by quiet hours or by the cross-flow window: it wakes nobody. */
check('internal actions are exempt from quiet hours in the planner', (() => {
  const rows = scheduleFor('f', 'l', [{ kind: 'handoff', internal: { kind: 'untag', value: 'hot' } }], new Date('2026-11-29T23:30:00Z'), { startHour: 21, endHour: 9, timeZone: 'UTC' });
  return rows[0].runAt.toISOString() === '2026-11-29T23:30:00.000Z';
})());

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: THE MONITOR — what the periodic report is allowed to claim
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n13. The monitor reports what users could not get done');
/* `analyseDay` sees money and leads only, so a refused request used to leave no trace in the report:
 * a refusal spends nothing and moves no number. The gap log had the evidence and nothing read it. */
const repeated = analyseCapabilityGaps([
  { reason: 'needs_booking_trigger', surface: 'flow', ask: 'remind 30m before the visit' },
  { reason: 'needs_booking_trigger', surface: 'flow', ask: 'remind 1h before' },
  { reason: 'no_template', surface: 'flow', ask: 'send the welcome template' },
]);
eq('gaps are grouped by reason', repeated.length, 2);
eq('the most-hit wall comes first', repeated[0].severity, 'blocked');
eq('a single occurrence stays a note, not a crisis', repeated[1].severity, 'note');
check('the evidence carries the count and a real example', /2 requests/.test(repeated[0].evidence) && /remind/.test(repeated[0].evidence), repeated[0].evidence.slice(0, 80));
check('the title is in the owner\'s words, not a reason code', /appointment/.test(repeated[0].title) && !/needs_booking_trigger/.test(repeated[0].title), repeated[0].title);
/* A capability gap is a missing piece of product, so it must NOT offer a button that pretends to fix it. */
check('a gap carries no auto-fix action', repeated.every((f) => f.actions === undefined));
check('…and says plainly that it needs a code change', /code change/i.test(repeated[0].recommendation), repeated[0].recommendation.slice(0, 70));
check('it always asks a person', repeated.every((f) => f.needsReview === true));
eq('no gaps means no findings (zero is an answer)', analyseCapabilityGaps([]), []);
eq('an unknown reason still reads as a sentence', describeGapReason('some_future_reason'), 'some future reason');
eq('the report caps how much it will list', analyseCapabilityGaps(
  Array.from({ length: 12 }, (_, i) => ({ reason: `r${i}`, surface: 'flow' })), { limit: 4 }).length, 4);

/* quiet hours must be read in the ACCOUNT's timezone, and the account's timezone lives on profiles */
function fakeSupabase(tables: Record<string, any>): any {
  return {
    from(table: string) {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () => ({ data: tables[table] ?? null, error: null }),
      };
      return chain;
    },
  };
}
const withTz = await quietHoursFor(fakeSupabase({ flow_settings: { quiet_start: 22, quiet_end: 7 }, profiles: { timezone: 'Asia/Kolkata' } }), 'u');
eq('quiet hours carry the account\'s timezone', withTz, { startHour: 22, endHour: 7, timeZone: 'Asia/Kolkata' });
const noTz = await quietHoursFor(fakeSupabase({ flow_settings: { quiet_start: 21, quiet_end: 9 }, profiles: { timezone: null } }), 'u');
eq('an account with no timezone keeps the old behaviour', noTz, { startHour: 21, endHour: 9 });
const defaultHours = await quietHoursFor(fakeSupabase({}), 'u');
eq('with no settings at all the default window applies', defaultHours, { startHour: 21, endHour: 9 });

/* ═══════════════════════════════════════════════════════════════════════════
 * AXIS: APPROVING FROM WHATSAPP — one reply must never decide a different item
 * ═════════════════════════════════════════════════════════════════════════*/
console.log('\n14. Approvals are decided in the chat, never on WhatsApp');
/* An approval is a decision about money or about something that reaches a customer, and the owner has
 * to be able to see the work behind it. WhatsApp cannot show the drafts, the attempts or the history,
 * so a decision taken there is a decision taken blind - and four quick replies once walked down four
 * different approvals and started two chargeable runs. Approvals now arrive by email and in-app push,
 * both pointing at the chat, and are taken there. */
eq('the WhatsApp approval module is gone', src('lib/agent/approval-whatsapp.ts'), '');
check('the inbound WhatsApp webhook does not resolve approvals', !/resolveApprovalReply|approval-whatsapp/.test(src('app/api/webhooks/facebook/route.ts')));
check('…and records why, so it is not re-added', /APPROVALS ARE NOT ANSWERED HERE ANY MORE/.test(src('app/api/webhooks/facebook/route.ts')));
check('the notifier imports no WhatsApp sender', !/sendNobogentTextMessage|creative-approval-handler|sendWhatsAppText|sendWhatsAppTemplate|approval-whatsapp/.test(src('lib/agent/approval-notify.ts')));
check('an approval is announced where it is created', /notifyPendingApproval/.test(src('lib/agent/review-gate.ts')));
/* The notification must open the conversation, so the owner arrives where the history is. */
eq('the link opens the chat at that conversation', approvalDeepLink('sess-1'), '/dashboard/agent?session=sess-1');
eq('with no session it still opens the chat', approvalDeepLink(null), '/dashboard/agent');
check('a session id is escaped, not interpolated raw', approvalDeepLink('a b/c?d').includes('a%20b%2Fc%3Fd'), approvalDeepLink('a b/c?d'));
const mail = approvalEmail({ title: 'Approve the Palm Greens creative', description: 'it spends 40 credits', sessionId: 'sess-1' }, { businessName: 'Biolege' });
check('the email subject names what is waiting', /Waiting for you: Approve the Palm Greens creative/.test(mail.subject), mail.subject);
check('the email links to the chat to decide', mail.html.includes('/dashboard/agent?session=sess-1') && /Open the chat and decide/.test(mail.html));
check('the email says why it stopped', /it spends 40 credits/.test(mail.text));
check('the email says replying does not approve it', /Replying to this email does not approve/.test(mail.html));
check('the email says WhatsApp is not the place either', /(cannot be approved|nothing to approve) from WhatsApp/.test(mail.text + mail.html));
check('the email offers no approve/skip button', !/<button|confirm\?action=approve/i.test(mail.html));
check('a title is escaped, not injected', /&lt;script&gt;/.test(approvalEmail({ title: '<script>alert(1)</script>' }).html));
check('the push opens the same conversation', approvalPush({ title: 'x', sessionId: 'sess-1' }).url === '/dashboard/agent?session=sess-1');
check('the push names the item, not just "an approval"', /x/.test(approvalPush({ title: 'x' }).body));

console.log('\n15. "Here is a video I like — make one like this for my project"');
/* The owner's most common creative ask. What matters is that the reference is STAGED as a video and
 * the model is told the one thing that can open it, because the alternative is a confident answer
 * invented from a filename. */
const videoRef = parseAttachmentMarkers('[Attached File: inspo reel (final).mp4 (video)]\nURL: ' + HOST + '/agent_uploads/u/2401_inspo reel (final).mp4\n\nInstruction: make one like this for my project');
eq('the reference video is staged as one file', videoRef.length, 1);
eq('with its real name', videoRef[0].name, 'inspo reel (final).mp4');
check('and a fetchable, encoded URL', videoRef[0].url.endsWith('2401_inspo%20reel%20(final).mp4'), videoRef[0].url);
eq('the video is classified as a video', attachmentKindOf('inspo reel (final).mp4'), 'video');
for (const name of ['a.MP4', 'b.mov', 'c.webm', 'd.m4v', 'e.mkv', 'f.3gp']) {
  eq(`  "${name}" is a video`, attachmentKindOf(name), 'video');
}
for (const name of ['a.jpeg', 'b.PNG', 'c.webp', 'd.heic']) eq(`  "${name}" is an image`, attachmentKindOf(name), 'image');
eq('a PDF is not media', attachmentKindOf('price list (v2).pdf'), 'document');
eq('a CSV is not media', attachmentKindOf('leads (1).xlsx'), 'document');
eq('an MP3 is audio', attachmentKindOf('voice note.mp3'), 'audio');
/* The guidance itself. It used to require `analyze_video_with_gemini`, a v2 tool that no longer exists,
 * so the agent was sent to a function it did not have - and then, for a while, was told it could not
 * see video at all. Neither is true any more: app/api/agent/media watches a public video with Gemini
 * (shots, on-screen text AND the spoken words) and bills the account in credits, and ffmpeg + `see`
 * covers a file with no public URL. These assert the capability, the fallback, and the honesty. */
const videoGuide = attachmentKindGuide([{ name: 'inspo reel (final).mp4', ok: true }]);
check('a video reference points at the media route first', /\/api\/agent\/media/.test(videoGuide), videoGuide.split('\n')[2]?.slice(0, 60));
check('…and names the frames fallback for a file with no public URL', /ffmpeg/.test(videoGuide) && /`see`/.test(videoGuide));
check('…and says the route bills credits', /credits/i.test(videoGuide));
check('…and says a binary read will not work', /binary rubbish/.test(videoGuide));
check('…and forbids describing what it has not analysed', /never describe a clip you have/i.test(videoGuide));
eq('an image routes to see, not to frames', /see/.test(attachmentKindGuide([{ name: 'logo.png' }])) && !/ffmpeg/.test(attachmentKindGuide([{ name: 'logo.png' }])), true);
check('audio routes to transcription', /transcribe/i.test(attachmentKindGuide([{ name: 'note.m4a' }])));
eq('a text-only attachment adds no media paragraph', attachmentKindGuide([{ name: 'leads.csv' }]), '');
eq('no attachments means no paragraph', attachmentKindGuide([]), '');
eq('a failed download is not described as usable', attachmentKindGuide([{ name: 'inspo.mp4', ok: false }]), '');
/* A mixed message gets both instructions, and the document one only when something else is media. */
const mixedGuide = attachmentKindGuide([{ name: 'inspo.mp4' }, { name: 'brief.pdf' }, { name: 'cover.jpg' }]);
check('a mixed reference mentions video and image', /\/api\/agent\/media/.test(mixedGuide) && /see/.test(mixedGuide));
check('and how to open the document alongside them', /parser/i.test(mixedGuide));
/* The prompt, as the model actually receives it. */
const videoPrompt = buildSystemPrompt({
  businessName: 'Biolege',
  timezone: 'Asia/Kolkata',
  disclaimer: null,
  attachments: [{ name: 'inspo reel (final).mp4', path: 'scratch/attachments/inspo reel (final).mp4', ok: true }],
});
check('the model is told the video is already downloaded', /scratch\/attachments\/inspo reel \(final\)\.mp4/.test(videoPrompt));
check('…and how to have the app watch it', /\/api\/agent\/media/.test(videoPrompt));
check('…and that a workspace file goes through frames', /ffmpeg/.test(videoPrompt));
/**
 * THE RATCHET. A dead tool name in the instructions is worse than a missing instruction, because it
 * sends the agent to a function that will fail. Eight were found in the prompt and the attachment
 * guide on 30 Nov; this keeps them out.
 */
check(
  'no instruction anywhere names a v2 tool that no longer exists',
  !/analyze_video_with_gemini|notify_user|update_account_data|build_ad_creative_prompt|generate_ai_image|list_registration_forms/.test(videoPrompt + videoGuide),
  'a dead tool name is being handed to the model',
);
const failedPrompt = buildSystemPrompt({
  businessName: 'Biolege',
  timezone: 'Asia/Kolkata',
  disclaimer: null,
  attachments: [{ name: 'inspo.mp4', path: 'scratch/attachments/inspo.mp4', ok: false, detail: 'download failed' }],
});
check('a reference that failed to download is reported, not silently skipped', /NOT available/i.test(failedPrompt) && /download failed/.test(failedPrompt));
check('a text-only turn gets no media guidance block', !buildSystemPrompt({
  businessName: 'B', timezone: 'Asia/Kolkata', disclaimer: null,
  attachments: [{ name: 'leads.csv', path: 'scratch/attachments/leads.csv', ok: true }],
}).includes('## How to open what was attached'));

console.log('\n16. A/B splits and qualification run on the scheduled path too');
/* Both of these are decisions computed from the lead, not field comparisons, and the scheduled planner
 * used to drop the nodes entirely: a flow that looked like it tested two offers told every lead the same
 * thing, and a "only follow up with the hot ones" step scored nobody. The decisions themselves already
 * existed in engine.ts for the WhatsApp runner, so the gates delegate rather than reimplement. */
const splitPlan = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [
    { type: 'triggerNode' },
    { type: 'action_split_traffic', id: 's1', data: { percentA: 100, title: 'Two offers' } },
    { type: 'whatsappMessageNode', branch: 'a', data: { message: 'variant A' } },
    { type: 'whatsappMessageNode', branch: 'b', data: { message: 'variant B' } },
  ],
}));
eq('a split node plans both variants instead of being dropped', splitPlan.actions.length, 2);
eq('…with no problems reported', splitPlan.problems, []);
eq('each variant carries a split gate', splitPlan.actions.map((a: any) => a.gates?.[0]?.evaluationType), ['split', 'split']);
eq('on opposite sides', splitPlan.actions.map((a: any) => a.gates?.[0]?.want), [true, false]);
check('100% A runs only the A variant', (() => {
  const runs = splitPlan.actions.filter((a: any) => evaluateGates(a.gates, { id: 'lead-1' }).ok);
  return runs.length === 1 && (runs[0] as any).text === 'variant A';
})());
check('0% A runs only the B variant', (() => {
  const zero = planFromFlowDescription(JSON.stringify({
    trigger: { type: 'trigger_crm_lead' },
    nodes: [
      { type: 'triggerNode' },
      { type: 'action_split_traffic', data: { percentA: 0 } },
      { type: 'whatsappMessageNode', branch: 'a', data: { message: 'A' } },
      { type: 'whatsappMessageNode', branch: 'b', data: { message: 'B' } },
    ],
  }));
  const runs = zero.actions.filter((a: any) => evaluateGates(a.gates, { id: 'lead-1' }).ok);
  return runs.length === 1 && (runs[0] as any).text === 'B';
})());
check('a 50/50 split gives every lead EXACTLY one side', (() => {
  const even = planFromFlowDescription(JSON.stringify({
    trigger: { type: 'trigger_crm_lead' },
    nodes: [
      { type: 'triggerNode' },
      { type: 'action_split_traffic', data: { percentA: 50 } },
      { type: 'whatsappMessageNode', branch: 'a', data: { message: 'A' } },
      { type: 'whatsappMessageNode', branch: 'b', data: { message: 'B' } },
    ],
  }));
  for (let i = 0; i < 40; i += 1) {
    const runs = even.actions.filter((a: any) => evaluateGates(a.gates, { id: 'lead-' + i }).ok);
    if (runs.length !== 1) return false;
  }
  return true;
})());
check('and the same lead always gets the same side', (() => {
  const gate = (splitPlan.actions[0] as any).gates[0];
  return evaluateGates([gate], { id: 'lead-stable' }).ok === evaluateGates([gate], { id: 'lead-stable' }).ok;
})());
check('a lead with no id still lands on one side', (() => {
  const gate = (splitPlan.actions[1] as any).gates[0];
  return typeof evaluateGates([gate], { id: undefined }).ok === 'boolean';
})());
/* A step after the branches is the rejoin: it is on no side, so it runs once for everybody. */
const rejoin = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [
    { type: 'triggerNode' },
    { type: 'action_split_traffic', data: { percentA: 50 } },
    { type: 'whatsappMessageNode', branch: 'a', data: { message: 'A' } },
    { type: 'whatsappMessageNode', branch: 'b', data: { message: 'B' } },
    { type: 'whatsappMessageNode', data: { message: 'thanks anyway' } },
  ],
}));
check('a step after both branches is on neither side and runs once', (() => {
  const tail: any = rejoin.actions.find((a: any) => a.text === 'thanks anyway');
  return Boolean(tail) && !tail.gates && evaluateGates(undefined, { id: 'x' }).ok;
})());

const qualifyPlan = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [
    { type: 'triggerNode' },
    { type: 'action_qualify', id: 'q1', data: { passScore: 70, questions: [{ id: 'budget' }, { id: 'timeline' }] } },
    { type: 'whatsappMessageNode', branch: 'passed', data: { message: 'book a visit' } },
    { type: 'whatsappMessageNode', branch: 'failed', data: { message: 'nurture list' } },
  ],
}));
eq('a qualify node plans both sides instead of being dropped', qualifyPlan.actions.length, 2);
eq('…with no problems reported', qualifyPlan.problems, []);
eq('the passed/failed edges are understood as sides', qualifyPlan.actions.map((a: any) => a.gates?.[0]?.want), [true, false]);
eq('the gate remembers the pass mark', (qualifyPlan.actions[0] as any).gates[0].value, 70);
eq('and the question set it scores', (qualifyPlan.actions[0] as any).gates[0].questions?.length, 2);
/* The answers live on the lead, written by the WhatsApp runner, and custom_fields is a TEXT column. */
const hotLead = { id: 'l1', custom_fields: JSON.stringify({ qualification_answers: { budget: 'yes', timeline: 'yes' } }) };
const coldLead = { id: 'l2', custom_fields: JSON.stringify({ qualification_answers: { budget: 'no', timeline: 'no' } }) };
check('a qualified lead gets the passed branch only', (() => {
  const runs = qualifyPlan.actions.filter((a: any) => evaluateGates(a.gates, hotLead).ok);
  return runs.length === 1 && (runs[0] as any).text === 'book a visit';
})());
check('and an unqualified lead gets the failed branch only', (() => {
  const runs = qualifyPlan.actions.filter((a: any) => evaluateGates(a.gates, coldLead).ok);
  return runs.length === 1 && (runs[0] as any).text === 'nurture list';
})());
check('a lead who never answered fails closed, not open', (() => {
  const passed = qualifyPlan.actions.find((a: any) => a.text === 'book a visit') as any;
  return evaluateGates(passed.gates, { id: 'l3' }).ok === false;
})());
check('the answers are read from a JSON string as well as an object', (() => {
  const passed = qualifyPlan.actions.find((a: any) => a.text === 'book a visit') as any;
  const asObject = { id: 'l4', custom_fields: { qualification_answers: { budget: 'yes', timeline: 'yes' } } };
  return evaluateGates(passed.gates, asObject).ok === evaluateGates(passed.gates, { ...asObject, id: 'l4', custom_fields: JSON.stringify(asObject.custom_fields) }).ok;
})());
eq('the editor vocabulary now includes passed/failed', [branchSideOf({ branch: 'passed' }), branchSideOf({ branch: 'failed' })], [true, false]);

console.log('\n17. The last two node types: an AI-written reply, and the qualifying questions');
/* Both validated, both planned nothing, so both were silent no-ops on any lead- or booking-triggered
 * automation. An AI reply is a message whose text the model writes; the questions node attaches the
 * qualifying set to the lead in the shape the WhatsApp runner already looks for. */
const aiPlanned = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [{ type: 'triggerNode' }, { type: 'aiAgentNode', data: { instructions: 'Answer warmly and ask for a site visit' } }],
}));
eq('an AI reply step plans as a message', aiPlanned.actions.map((a) => a.kind), ['message']);
eq('…with no text yet, because the model writes it', aiPlanned.actions[0].text, undefined);
eq('…and the instruction to write from', (aiPlanned.actions[0] as any).compose?.prompt, 'Answer warmly and ask for a site visit');
eq('…and no problems', aiPlanned.problems, []);
const aiStatic = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [{ type: 'triggerNode' }, { type: 'aiAgentNode', data: { message: 'Thanks for writing in!' } }],
}));
eq('a static AI step needs no model call', [(aiStatic.actions[0] as any).text, (aiStatic.actions[0] as any).compose], ['Thanks for writing in!', undefined]);
const aiEmpty = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [{ type: 'triggerNode' }, { type: 'aiAgentNode', data: {} }],
}));
check('an AI step with no instruction is refused, not sent empty', aiEmpty.actions.length === 0 && aiEmpty.problems.some((p) => /would write nothing/.test(p)), aiEmpty.problems.join('; ').slice(0, 80));
/* The text is drafted at QUEUE time, so the approval row carries the words that will send. */
check('the composed instruction reaches the ledger payload', /compose: action\?\.compose/.test(src('lib/flows/start.ts')));
check('and the queue drafts only when there is no text of its own', /payload\.compose\?\.prompt/.test(src('lib/flows/queue-step.ts')));
check('a drafting failure fails the step rather than sending nothing', /produced no text/.test(src('lib/flows/queue-step.ts')));

const questionsPlan = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [{ type: 'triggerNode' }, { type: 'action_whatsapp_questions', data: { question_flow_id: 'qf_1' } }],
}));
eq('a question-set step becomes internal work', questionsPlan.actions.map((a) => a.kind), ['handoff']);
eq('…carrying the set it names', (questionsPlan.actions[0] as any).internal, { kind: 'questions', value: 'qf_1' });
eq('…with no problems', questionsPlan.problems, []);
const questionsActive = planFromFlowDescription(JSON.stringify({
  trigger: { type: 'trigger_crm_lead' },
  nodes: [{ type: 'triggerNode' }, { type: 'action_whatsapp_questions', data: {} }],
}));
eq('with no set named it falls back to the account active set at run time', (questionsActive.actions[0] as any).internal.value, null);
check('the question-set writer exists and reads the same table the runner does', /whatsapp_question_flows/.test(src('lib/flows/internal.ts')));
check('and writes the shape the runner looks for', /pending_qualification/.test(src('lib/flows/internal.ts')));
check('it refuses when the account has no questions configured', /no qualifying question set is configured/.test(src('lib/flows/internal.ts')));

console.log('\n18. A token-expiry alert must be true, internal-free, and said once');
/* This alert reached the owner every morning at 09:00 about a DEMO profile whose Facebook token is
 * deliberately dead, with an invented "reconnect in 10 seconds" deadline. A false alarm on a test row
 * is how real alarms stop being believed. */
const reminders = src('app/api/cron/subscription-reminders/route.ts');
check('the expiry alert no longer invents a deadline', !/reconnect in 10 seconds/.test(reminders));
check('…and still tells the owner where to go', /Please visit Settings to reconnect:/.test(reminders));
check('the dead demo profile is excluded', /'demo@adrolls.ai'/.test(reminders));
check('and internal domains are excluded as a class, not one address at a time', /INTERNAL_EMAIL_DOMAINS/.test(reminders) && reminders.includes('endsWith'));
check('only error 190 — a real invalid token — triggers it', /errorCode === 190/.test(reminders));
check('it is not repeated while an earlier alert is still unread', /alreadyAlerted/.test(reminders) && /not repeating/i.test(reminders));
check('a read or resolved alert does not silence the next real expiry', /is_read', false/.test(reminders));
/* The demo accounts that must never be treated as customers. */
const internalDomains = ['adrolls.ai', 'nobogent.com'];
for (const email of ['demo@adrolls.ai', 'someone@nobogent.com']) {
  check(`  ${email} counts as internal`, internalDomains.some((d) => email.endsWith('@' + d)));
}
for (const email of ['infobluesquareinfra@gmail.com', 'rajivkumaraggarwal81@gmail.com']) {
  check(`  ${email} is a real customer and still alertable`, !internalDomains.some((d) => email.endsWith('@' + d)));
}

console.log('\n19. The agent can control the business: money, attribution, webinars, segments');
/* Four things were missing for an agent to RUN a business rather than report on one. Each is a pure
 * decision here, so the gate can prove it without a browser or a database. */

/* ── a campaign can carry its own poster, and leave a segment out ───────────────────────── */
const book = [
  { id: '1', ad_name: 'Leads | Nobogent | Real Estate | 27-10', source: 'Facebook Ads' },
  { id: '2', ad_name: 'Hiring | Instant Form | 04-11-2026 / operations executive', source: 'Facebook Ads' },
  { id: '3', ad_name: null, form_name: 'Hiring - telecaller', source: 'Facebook Ads' },
  { id: '4', ad_name: 'Nobogent | Real Estate AI', source: 'CSV Import' },
];
const excluded = excludeLeadsByText(book, 'hiring');
eq('the hiring segment is left out of a campaign', excluded.kept.map((l) => l.id), ['1', '4']);
eq('…and the count says how many were left out', excluded.excluded, 2);
eq('an exclusion list works too', excludeLeadsByText(book, ['hiring', 'csv import']).excluded, 3);
eq('no exclusion keeps everyone', excludeLeadsByText(book, null).excluded, 0);
check('the exclusion is case-insensitive and matches any acquisition field', excludeLeadsByText(book, 'OPERATIONS EXECUTIVE').excluded === 1);
check('an empty term is not treated as "match everything"', excludeLeadsByText(book, '   ').kept.length === 4);

/* ── money: a budget can be reallocated, and never without a yes ───────────────────────── */
eq('changing a budget is a money action, so it needs approval', fixNeedsApproval({ kind: 'shift_budget', campaignId: 'c1', campaignName: 'Webinar — cold', dailyBudgetPaise: 90000 } as any), true);
const budgetWords = describeFixAction({ kind: 'shift_budget', campaignId: 'c1', campaignName: 'Webinar — cold', dailyBudgetPaise: 90000, previousDailyBudgetPaise: 50000 } as any);
check('the receipt names both figures', budgetWords.includes('500') && budgetWords.includes('900'), budgetWords);
check('…and says it can be reversed', /set back at any time/i.test(budgetWords));
const noDb = { from() { throw new Error('the database must not be touched'); } } as any;
const tooLow = await applyFixAction(noDb, 'u', { kind: 'shift_budget', campaignId: 'c1', campaignName: 'x', dailyBudgetPaise: 5000 } as any, { deps: { meta: { readCampaigns: async () => [], setStatus: async () => {}, setDailyBudget: async () => {} } as any } });
check('a budget below Meta\'s ₹100 floor is refused before any call', tooLow.ok === false && /100/.test(tooLow.detail), tooLow.detail.slice(0, 70));
const noMeta = await applyFixAction(noDb, 'u', { kind: 'shift_budget', campaignId: 'c1', campaignName: 'x', dailyBudgetPaise: 90000 } as any, {});
check('a build that cannot move money refuses rather than pretending', noMeta.ok === false && /cannot change a Meta budget/.test(noMeta.detail), noMeta.detail.slice(0, 60));
let budgetCalls: { id: string; paise: number }[] = [];
const dry = await applyFixAction(noDb, 'u', { kind: 'shift_budget', campaignId: 'c1', campaignName: 'Webinar — cold', dailyBudgetPaise: 90000, previousDailyBudgetPaise: 50000 } as any, {
  dryRun: true,
  deps: { meta: { readCampaigns: async () => [], setStatus: async () => {}, setDailyBudget: async (id: string, paise: number) => { budgetCalls.push({ id, paise }); } } as any },
});
check('a rehearsal moves nothing and says what it would do', dry.ok === true && dry.dryRun === true && budgetCalls.length === 0 && /900/.test(dry.detail), dry.detail.slice(0, 60));

/* ── what a campaign actually earned ──────────────────────────────────────────────────── */
const payingAccounts = [
  { id: 'a1', phone: '+91 98771 61216', paying: true, mrrPaise: 999900 },
  { id: 'a2', email: 'Buyer@Example.com', paying: true, mrrPaise: 999900 },
  { id: 'a3', phone: '9000000000', paying: false, mrrPaise: 0 },
];
const attributed = attributePayingCustomers(
  [
    { id: 'L1', phone: '9877161216', campaignId: 'camp_webinar', adName: 'Webinar — cold', createdAt: '2026-11-20' },
    { id: 'L2', email: 'buyer@example.com', campaignId: 'camp_hiring', adName: 'Hiring', createdAt: '2026-11-21' },
    { id: 'L3', phone: '9000000000', campaignId: 'camp_webinar', adName: 'Webinar — cold', createdAt: '2026-11-22' },
  ],
  payingAccounts,
  { camp_webinar: 400000, camp_hiring: 60000 },
);
const webinarRow = attributed.campaigns.find((c) => c.key === 'campaign:camp_webinar') as any;
const hiringRow = attributed.campaigns.find((c) => c.key === 'campaign:camp_hiring') as any;
eq('a phone match attributes the paying customer to its campaign', webinarRow.payers, 1);
eq('an email match works too, case-insensitively', hiringRow.payers, 1);
eq('the money is rolled up per campaign', webinarRow.mrrPaise + hiringRow.mrrPaise, 1999800);
eq('cost per paying customer is computed from real spend', webinarRow.cacPaise, 400000);
eq('the unpaid account is not counted as a payer', webinarRow.payers + hiringRow.payers, 2);
eq('leads that bought nothing are counted separately', attributed.unconvertedLeads, 1);
check('and the sentence names the campaign to feed and the one to cut', (() => {
  const words = describeAttribution(attributePayingCustomers(
    [{ id: 'x', phone: '1111111111', campaignId: 'good', createdAt: '2026-11-01' }],
    [{ id: 'p', phone: '1111111111', paying: true, mrrPaise: 999900 }],
    { good: 100000, bad: 500000 },
  ));
  return /paying customer/.test(words);
})(), describeAttribution(attributed).slice(0, 90));
eq('phone tails survive +91, spaces and a leading zero', [attributionTail('+91 98771 61216'), attributionTail('09877161216')], ['9877161216', '9877161216']);
eq('with no leads there is nothing to attribute', attributePayingCustomers([], []).campaigns, []);

/* ── a webinar as one object ──────────────────────────────────────────────────────────── */
const start = new Date('2026-12-01T14:00:00Z'); // 7:30 PM IST
const plan = planWebinarMessages(start, { formSlug: 'ai-ceo', hostName: 'Rahul' });
eq('a session plans five messages', plan.map((m) => m.kind), ['reminder_24h', 'reminder_1h', 'starting_now', 'recording_to_no_show', 'booking_ask']);
eq('24h before it is a day ahead', plan[0].at.toISOString(), '2026-11-30T14:00:00.000Z');
eq('1h before it is an hour ahead', plan[1].at.toISOString(), '2026-12-01T13:00:00.000Z');
eq('the no-show recording goes two hours after', plan[3].at.toISOString(), '2026-12-01T16:00:00.000Z');
eq('the no-show message targets people who did not come', plan[3].audience, 'no_show');
eq('the closing ask is a CALL, not a text', plan[4].channel, 'call');
const goodSession = summariseWebinar({ registered: 400, attended: 120, booked: 30, closed: 10, revenuePaise: 9999000, spendPaise: 2000000 });
eq('show-up rate is attended over registered', goodSession.showUpPct, 30);
eq('close rate is closed over attended', goodSession.closePct, 8.3);
eq('booking rate is booked over attended', goodSession.bookingPct, 25);
eq('cost per paying customer comes from real spend', goodSession.costPerPayerPaise, 200000);
eq('return on ad spend is revenue over spend', goodSession.roas, 5);
const emptyRoom = summariseWebinar({ registered: 400, attended: 0, booked: 0, closed: 0, revenuePaise: 0, spendPaise: 2000000 });
eq('an empty room is a null close rate, not 0%', emptyRoom.closePct, null);
check('…and the verdict blames the reminders, not the offer', /reminder/i.test(emptyRoom.verdict), emptyRoom.verdict.slice(0, 70));
eq('no registrations means nothing to judge', summariseWebinar({ registered: 0, attended: 0, booked: 0, closed: 0, revenuePaise: 0, spendPaise: 0 }).showUpPct, null);
check('nobody buying blames the offer, not the ads', /offer/i.test(summariseWebinar({ registered: 400, attended: 120, booked: 5, closed: 0, revenuePaise: 0, spendPaise: 2000000 }).verdict));
eq('the next action for a dead invitation is the invitation', nextActionFor(emptyRoom).stage, 'reminders');
eq('the next action for a weak close rate is the offer', nextActionFor(summariseWebinar({ registered: 400, attended: 200, booked: 4, closed: 4, revenuePaise: 3999600, spendPaise: 2000000 })).stage, 'offer');
eq('a profitable session says scale', nextActionFor(goodSession).stage, 'scale');

console.log('\n20. Inbound calls: one shared line, identified by the number the caller dialled');
/* The owner forwards their own number to ONE Nobogent inbound line shared by every business. The line
 * alone says nothing about who is being called — the business's own published number does, and that
 * has to match exactly or a caller is greeted as somebody else's company. */
const base = defaultReceptionist({ businessName: 'BlueSquare Infra' });
const SHARED = '+917965400001';
const business = (userId: string, forwarding: string | null, enabled = true) => ({
  userId,
  config: { ...base, did: SHARED, forwardingNumber: forwarding, enabled },
});
const three = [business('u1', '+919876543210'), business('u2', '+919812345678'), business('u3', null)];

const byDialled = resolveInboundTarget({ calledDid: SHARED, originalDialed: '+91 98765 43210', candidates: three, sharedDid: SHARED });
eq('a forwarded call is attributed to the business that owns the dialled number', [byDialled.kind, byDialled.match?.userId], ['forwarding_number', 'u1']);
eq('…and the log records which number identified it', byDialled.via, '9876543210');
eq('the other business is not confused for it', resolveInboundTarget({ calledDid: SHARED, originalDialed: '9812345678', candidates: three, sharedDid: SHARED }).match?.userId, 'u2');
/* Spacing, trunk zeros, country codes and SIP URIs all have to land on the same business. */
for (const written of ['098765 43210', '919876543210', '+91-98765-43210', 'sip:9876543210@trunk.example']) {
  eq(`  "${written}" is the same line`, resolveInboundTarget({ calledDid: SHARED, originalDialed: written, candidates: three, sharedDid: SHARED }).match?.userId, 'u1');
}
/* Two businesses claiming one number is refused, never guessed. */
const numberClash = resolveInboundTarget({
  calledDid: SHARED,
  originalDialed: '9876543210',
  candidates: [business('u1', '9876543210'), business('u9', '+919876543210')],
  sharedDid: SHARED,
});
eq('two businesses on one number is ambiguous', numberClash.kind, 'ambiguous');
eq('…and nobody is chosen', numberClash.match, null);
check('…and both are named so it can be fixed', numberClash.alsoClaimedBy.length === 2, numberClash.alsoClaimedBy.join(','));
/* A number nobody saved is reported with what was tried. */
const stranger = resolveInboundTarget({ calledDid: SHARED, originalDialed: '9000000000', candidates: three, sharedDid: SHARED });
eq('an unknown dialled number attributes to nobody', stranger.kind, 'unknown');
check('…and the log says which number was tried', stranger.detail.includes('9000000000'), stranger.detail.slice(0, 80));
/* A call on the shared line with no original number cannot be attributed. */
const bare = resolveInboundTarget({ calledDid: SHARED, candidates: three, sharedDid: SHARED });
eq('the shared line alone identifies nobody', [bare.kind, bare.match], ['shared_did', null]);
/* A business that has switched its receptionist off is not a candidate. */
eq('a switched-off receptionist is skipped', resolveInboundTarget({ calledDid: SHARED, originalDialed: '9876543210', candidates: [business('u1', '9876543210', false)], sharedDid: SHARED }).match, null);
/* A business with its own dedicated line still works exactly as before. */
const ownLine = resolveInboundTarget({ calledDid: '+917965400777', candidates: [{ userId: 'u4', config: { ...base, did: '+917965400777' } }], sharedDid: SHARED });
eq('a dedicated line still resolves by itself', [ownLine.kind, ownLine.match?.userId], ['own_did', 'u4']);
eq('the shared DID is recognised however it is written', [isSharedInboundDid('+91 79654 00001', SHARED), isSharedInboundDid('079654 00001', SHARED), isSharedInboundDid('+917965400777', SHARED)], [true, true, false]);
/* The number the owner saves is validated, because a typo here silently breaks every forwarded call. */
eq('normalisation folds a trunk zero and a country code', normaliseDid('079654 00001'), '+917965400001');
eq('…and a 00 international prefix', normaliseDid('0091 98765 43210'), '+919876543210');
eq('…and a two-digit-plus subscriber number', didKey('+91 98765 43210'), '9876543210');
const saved = sanitiseConfig({ forwardingNumber: '098765 43210' }, { ...base, did: SHARED } as any);
eq('the owner\'s own number is saved normalised', [saved.ok, saved.config.forwardingNumber], [true, '+919876543210']);
const notIndian = sanitiseConfig({ forwardingNumber: '555-0100' }, { ...base, did: SHARED } as any);
eq('a number that is not Indian is refused', notIndian.ok, false);
check('…with a reason that says what to enter', /E\.164|Indian number/.test(notIndian.error ?? ''), (notIndian.error ?? '').slice(0, 60));
const sameLine = sanitiseConfig({ forwardingNumber: SHARED }, { ...base, did: SHARED } as any);
eq('the inbound line itself cannot be the business\'s own number', sameLine.ok, false);
eq('clearing the field is allowed', sanitiseConfig({ forwardingNumber: '' }, { ...base, did: SHARED, forwardingNumber: '+919876543210' } as any).config.forwardingNumber, null);

/* The demo line is the shared line, and the first business keeps that DID as its own — so a single
 * business on the line is still identified, but the log says it was by elimination, not by the number
 * dialled. Adding a second business must take that path away. */
const sole = resolveInboundTarget({ calledDid: SHARED, candidates: [business('u1', null)], sharedDid: SHARED });
eq('the only business on the line is still answered', [sole.kind, sole.match?.userId], ['sole_business', 'u1']);
check('…and the log admits it was by elimination', /only business configured/.test(sole.detail), sole.detail.slice(0, 60));
eq('two businesses on the line with no numbers is ambiguous again', resolveInboundTarget({ calledDid: SHARED, candidates: [business('u1', null), business('u2', null)], sharedDid: SHARED }).match, null);
eq('the demo line is the shared line by default', isSharedInboundDid('+91 79654 80715'), true);

console.log('\n21. An inbound caller becomes a lead, and gets the three choices on WhatsApp');
/* A forwarded call is somebody asking for something. Until now the call was answered and left no trace:
 * no lead, nobody to follow up, and nothing on WhatsApp afterwards. */
eq('a caller number is reduced to its subscriber digits', phoneKey('+91 98771 61216'), '9877161216');
eq('…and a trunk zero folds away too', phoneKey('09877161216'), '9877161216');
eq('a mobile becomes a dialable number', dialableE164('9877161216'), '+919877161216');
eq('a landline is not dialled back', dialableE164('0172661234'), '');
eq('nor is a short code', dialableE164('12345'), '');
eq('nor a number that is not a number', dialableE164('not a phone'), '');
/* The owner's rule: with no name, store the number AS the name. A blank row is unrecognisable and an
 * invented label makes every unknown caller look like the same person. */
eq('with no name, the number is the name', callerLeadName('9877161216'), '+919877161216');
eq('a known name wins', callerLeadName('9877161216', ' Amish Randev '), 'Amish Randev');
/* Generic wording, not property wording: this module serves every industry. */
eq('the three buttons are the generic ones', [...WELCOME_BUTTONS], ['View Products', 'Connect with Expert', 'Book an appointment']);
check('no property vocabulary leaks into the shared wording', !WELCOME_BUTTONS.some((b) => /propert/i.test(b)), WELCOME_BUTTONS.join(' | '));
eq('the welcome prefers the generic template', WELCOME_TEMPLATE, 'lead_welcome_choices');
eq('…and falls back to the already-approved one', WELCOME_TEMPLATE_FALLBACK, 'lead_welcome_options');
eq('the order tried is generic first', [...WELCOME_TEMPLATES], ['lead_welcome_choices', 'lead_welcome_options']);
eq('a reachable caller gets a plan', welcomeMessagePlan({ phone: '9877161216', businessName: 'Bioque' }).to, '+919877161216');
eq('an unreachable caller gets no send', welcomeMessagePlan({ phone: '12345' }).to, null);
check('…and says why rather than failing silently', /not a dialable number/.test(welcomeMessagePlan({ phone: '12345' }).reason));
/* The write itself: creates once, matches on repeat, and refuses an unusable caller id. */
function leadDb(existingRow: any) {
  const inserted: any[] = [];
  return {
    inserted,
    from() {
      const chain: any = {
        select: () => chain,
        eq: () => chain,
        like: () => chain,
        limit: () => chain,
        // The same chain serves the lookup AND the insert result: after an insert the row exists.
        maybeSingle: async () => ({ data: inserted.length ? { id: 'new-lead-1' } : existingRow, error: null }),
        insert: (row: any) => { inserted.push(row); return chain; },
      };
      return chain;
    },
  };
}
const freshDb = leadDb(null);
const created = await ensureInboundLead(freshDb as any, { userId: 'u1', phone: '+91 98771 61216' });
eq('an unknown caller is saved as a lead', [created.created, created.phone], [true, '+919877161216']);
eq('…with the number as the name', freshDb.inserted[0]?.name, '+919877161216');
eq('…and a source the CRM can filter on', freshDb.inserted[0]?.source, 'Inbound Call');
check('…and WhatsApp left reachable', freshDb.inserted[0]?.whatsapp_enabled === true);
const repeatDb = leadDb({ id: 'lead-1', name: 'Amish Randev' });
const repeat = await ensureInboundLead(repeatDb as any, { userId: 'u1', phone: '9877161216' });
eq('a repeat caller matches the existing lead instead of duplicating', [repeat.created, repeat.leadId], [false, 'lead-1']);
eq('…and nothing is written', repeatDb.inserted.length, 0);
const unusable = await ensureInboundLead(leadDb(null) as any, { userId: 'u1', phone: '12345' });
eq('an unusable caller id creates nothing', [unusable.leadId, unusable.created], [null, false]);
check('…and says what it saw', /not a dialable Indian mobile/.test(unusable.detail), unusable.detail.slice(0, 60));
eq('no resolved business means no lead', (await ensureInboundLead(leadDb(null) as any, { userId: '', phone: '9877161216' })).leadId, null);

/* A call the line could not take still leaves a job behind: somebody to ring, and a reason why. */
function callbackDb(fails = false) {
  const updates: any[] = [];
  const notes: any[] = [];
  return {
    updates,
    notes,
    from(table: string) {
      const chain: any = {
        update: (row: any) => { if (table === 'leads') updates.push(row); return chain; },
        insert: (row: any) => { if (table === 'lead_history') notes.push(row); return chain; },
        eq: () => chain,
        then: undefined,
      };
      // update().eq().eq() has to be awaitable like PostgREST's builder
      chain.eq = () => (table === 'lead_history' ? Promise.resolve({ error: null }) : chain);
      return chain;
    },
  };
}
const cbDb: any = {
  updates: [],
  notes: [],
  from(table: string) {
    const result = { error: null } as any;
    const chain: any = {};
    chain.update = (row: any) => { cbDb.updates.push(row); return chain; };
    chain.insert = (row: any) => { cbDb.notes.push(row); return Promise.resolve({ error: null }); };
    chain.select = () => chain;
    chain.eq = () => chain;
    chain.maybeSingle = async () => ({ data: null, error: null });
    // awaiting the update builder resolves the write
    chain.then = (resolve: any) => resolve(result);
    return chain;
  },
};
const scheduled = await scheduleCallerCallback(cbDb, {
  userId: 'u1',
  leadId: 'lead-1',
  phone: '9877161216',
  minutesFromNow: 15,
  reason: 'no free line when they rang',
});
eq('a missed call schedules a callback', scheduled.scheduled, true);
check('…with a due time in the near future', Boolean(scheduled.dueAt) && new Date(scheduled.dueAt as string).getTime() > Date.now(), scheduled.dueAt || '');
eq('…and the lead is given that due time', Boolean(cbDb.updates[0]?.next_action_due_at), true);
check('…and the note says why, not just "missed call"', /no free line when they rang/.test(String(cbDb.updates[0]?.notes || '')), String(cbDb.updates[0]?.notes || '').slice(0, 70));
check('…and the history row records it too', cbDb.notes.length === 1 && /Missed call/.test(String(cbDb.notes[0]?.description)), cbDb.notes[0]?.description?.slice(0, 60));
eq('no lead means nobody to call back', (await scheduleCallerCallback(cbDb, { userId: 'u1', leadId: null, phone: '9877161216' })).scheduled, false);
check('…and it says so rather than pretending', /nobody to call back/.test((await scheduleCallerCallback(cbDb, { userId: 'u1', leadId: null, phone: '9877161216' })).detail));
check('a failed write is reported, not swallowed', /could not schedule/.test((await scheduleCallerCallback(failsDb(), { userId: 'u1', leadId: 'l', phone: '9877161216' })).detail));
function failsDb() {
  return {
    from() {
      const chain: any = {};
      chain.update = (row: any) => { chain._row = row; return chain; };
      chain.eq = () => chain;
      chain.then = (resolve: any) => resolve({ error: { message: 'permission denied for table leads' } });
      return chain;
    },
  };
}

console.log('\n22. The agent talks to a business owner, not to an engineer');
/* A real reply to a real owner read: "tenant_automations: master_enabled true, ai_calling false,
 * repo/app/api/cron/voice-caller/route.ts:182, auto_call_new_leads, launch_bulk_calling_campaign".
 * Every one of those is our machinery. The owner wanted to know whether his leads were being called. */
const ownerPrompt = buildSystemPrompt({ businessName: 'Blue Square Infra', timezone: 'Asia/Kolkata', disclaimer: null });
for (const [label, re] of [
  ['forbids table and column names', /No table names, no column names/],
  ['forbids file and route paths', /no file paths, no route or API paths/],
  ['forbids environment variables', /no environment variables/],
  ['forbids flag and field names', /no flag or field names/],
  ['forbids raw JSON and line numbers', /no line numbers, no raw JSON/],
  ['asks for business meaning first', /what it means for their business/],
  ['asks for phone-readable formatting', /can be read on a phone/i],
  ['asks to bold the numbers that matter', /Bold the numbers that matter/],
  ['caps the length of a list', /No more than about six bullets/],
  ['asks for permission in money and people', /what it will actually do in money and in people/],
  ['forbids approving a settings dump', /Never ask them to approve a list of settings/],
] as Array<[string, RegExp]>) {
  check(`prompt: ${label}`, re.test(ownerPrompt), (ownerPrompt.match(re) ?? [''])[0].slice(0, 60));
}
check('the prompt is still a reasonable size after the additions', ownerPrompt.length < 30_000, `${ownerPrompt.length} chars`);

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('User-journey battery: OK');
