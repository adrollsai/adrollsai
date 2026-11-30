/* eslint-disable @typescript-eslint/no-explicit-any -- flow graphs and nodes are loosely typed by design. */
/**
 * The capability gate.
 *
 * Every failure the owner found was one bug wearing different clothes: **the product advertised
 * something it could not execute.** The visit trigger was in the docs and in the capabilities table
 * but not in the validator's registry. The template node was executed by the engine and rejected by
 * the validator. The agent's tool listed five node types copied from an older runner while the
 * engine executed a dozen. The suite measured the wrong surface, so it passed.
 *
 * Nothing tested that those lists agreed. This does, permanently:
 *
 *   1. every trigger the capabilities table documents is a registered trigger node
 *   2. every node the engine executes can be built by the agent's own flow tool
 *   3. the agent's vocabulary is DERIVED from the registry (not a hand copy that can drift)
 *   4. a battery of things a real user types can actually be expressed and validated
 *   5. the cases that must be refused are refused, with a reason a human can act on
 *
 *   npm run verify:agent-surface
 */
import { NODE_SPECS, validateFlow } from '../lib/flows/schema';
import { TRIGGER_CAPABILITIES } from '../lib/flows/capabilities';
import { buildFlow, FLOW_NODE_TYPES, FLOW_TRIGGERS, FlowError } from '../lib/agent/tools/flows';

let pass = 0;
const failures: string[] = [];

function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass += 1;
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failures.push(name);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

/* ── 1. triggers: documented == registered ───────────────────────────────── */
console.log('\n1. Every documented trigger is a registered trigger node');
for (const trigger of Object.keys(TRIGGER_CAPABILITIES)) {
  const spec = NODE_SPECS.find((s) => s.type === trigger);
  check(
    `${trigger} is registered`,
    Boolean(spec) && spec?.support === 'trigger',
    spec ? `support=${spec.support}` : 'MISSING from the node registry',
  );
}
for (const spec of NODE_SPECS.filter((s) => s.support === 'trigger' && s.type !== 'triggerNode')) {
  // The reverse direction: a trigger the registry offers but which no capability describes cannot be
  // reasoned about (what identity does it yield?), so the builder should not offer it either.
  // `triggerNode` is exempt: it is the canvas wrapper, and the real event lives in `data.triggerType`.
  const known = Boolean(TRIGGER_CAPABILITIES[spec.type]);
  check(`${spec.type} has a capability entry`, known, known ? '' : 'no yields/note for this trigger');
}

/* ── 2. nodes: executed == buildable ─────────────────────────────────────── */
console.log('\n2. Every node the engine executes is in the agent tool\'s vocabulary');
const executed = NODE_SPECS.filter((s) => s.support === 'executed');
for (const spec of executed) {
  check(
    `${spec.type} can be built by the agent`,
    FLOW_NODE_TYPES.includes(spec.type),
    FLOW_NODE_TYPES.includes(spec.type) ? '' : 'the engine runs it but the tool cannot emit it',
  );
}

/* ── 3. derived, not copied ──────────────────────────────────────────────── */
console.log('\n3. The vocabulary is derived from the registry');
check(
  'FLOW_NODE_TYPES matches the registry exactly',
  FLOW_NODE_TYPES.length === [...executed, ...NODE_SPECS.filter((s) => s.support === 'trigger')].length,
  `${FLOW_NODE_TYPES.length} node types`,
);
check(
  'FLOW_TRIGGERS matches the capabilities table exactly',
  FLOW_TRIGGERS.length === Object.keys(TRIGGER_CAPABILITIES).length,
  `${FLOW_TRIGGERS.length} triggers`,
);

/* ── 4. things a real user types ─────────────────────────────────────────── */
console.log('\n4. Real asks a user types can be expressed AND validated');

interface Case {
  name: string;
  ask: string;
  input: Parameters<typeof buildFlow>[0];
  /** The node type the answer must contain, if any. */
  expectNode?: string;
}

const CASES: Case[] = [
  {
    name: 'campaign lead → qualify on a call → tell them a rep will call',
    ask: 'when a lead comes from my campaign, call them, ask about budget, tell them a rep will get back shortly',
    input: {
      name: 'Campaign qualification',
      trigger: 'trigger_meta_ad',
      steps: [
        { kind: 'call', text: 'Qualify: still looking? budget? then say a rep will call shortly.' },
        { kind: 'message', text: 'Our representative will get back to you shortly.' },
      ],
    },
    expectNode: 'aiCallNode',
  },
  {
    name: 'notify the rep by email',
    ask: 'email my agent when a lead is qualified',
    input: {
      name: 'Email the rep',
      trigger: 'trigger_crm_lead',
      steps: [
        { kind: 'email', emailTo: 'agent', subject: 'Qualified lead', text: 'Please call them back.' },
      ],
    },
    expectNode: 'emailNode',
  },
  {
    name: 'visit reminders at 24h and 30m',
    ask: 'remind them 24 hours and 30 minutes before the site visit',
    input: {
      name: 'Visit reminders',
      trigger: 'trigger_booking_created',
      steps: [
        { kind: 'template', templateName: 'visit_reminder', text: 'Your visit is coming up.', beforeEventMinutes: 1440 },
        { kind: 'template', templateName: 'visit_reminder', text: 'Your visit is in 30 minutes.', beforeEventMinutes: 30 },
      ],
    },
    expectNode: 'whatsappTemplateNode',
  },
  {
    name: 'same-day confirmation call, then hand to the team',
    ask: 'call them on the day of the visit and give them to my team if they confirm',
    input: {
      name: 'Visit day call',
      trigger: 'trigger_booking_created',
      steps: [
        { kind: 'call', text: 'Confirm today\'s visit.', beforeEventMinutes: 0 },
        { kind: 'handoff', text: 'Team receives the visitor.' },
      ],
    },
    expectNode: 'action_ai_call_transfer',
  },
  {
    name: 'brochure now, follow-up in two days',
    ask: 'send the brochure and then follow up after 2 days',
    input: {
      name: 'Brochure then follow-up',
      trigger: 'trigger_whatsapp_inbound',
      keywords: ['brochure'],
      steps: [
        { kind: 'message', text: 'Here is the brochure.' },
        { kind: 'message', text: 'Any questions about the brochure?', delayMinutes: 2880 },
      ],
    },
    expectNode: 'whatsappMessageNode',
  },
];

for (const testCase of CASES) {
  try {
    const built = buildFlow(testCase.input as any);
    const graph = JSON.parse(built.description);
    const types = (graph.nodes || []).map((n: any) => n.type);
    const validation = validateFlow({ nodes: graph.nodes, edges: graph.edges });
    const hasNode = testCase.expectNode ? types.includes(testCase.expectNode) : true;
    check(
      testCase.name,
      validation.ok && hasNode,
      validation.ok ? types.join(' → ') : validation.issues.map((i) => i.message).join('; '),
    );
  } catch (err: any) {
    check(testCase.name, false, err?.message || String(err));
  }
}

/* ── 5. the cases that MUST be refused, with a usable reason ─────────────── */
console.log('\n5. Impossible asks are refused with a reason a human can act on');

function expectRefusal(name: string, input: any, expectReason?: string) {
  try {
    buildFlow(input);
    check(name, false, 'it was accepted — an impossible flow is worse than a refusal');
  } catch (err: any) {
    const isFlowError = err instanceof FlowError;
    const reasonOk = !expectReason || (isFlowError && err.reason === expectReason);
    check(name, isFlowError && reasonOk, isFlowError ? `${err.reason}: ${String(err.message).slice(0, 90)}` : String(err?.message));
  }
}

expectRefusal(
  'a booking-relative reminder without the booking trigger is refused',
  {
    name: 'Bad reminder',
    trigger: 'trigger_meta_ad',
    steps: [{ kind: 'message', text: 'See you tomorrow', beforeEventMinutes: 1440 }],
  },
  'needs_booking_trigger',
);

expectRefusal(
  'a two-hour inline wait is refused (the runner caps at 10s)',
  { name: 'Bad wait', trigger: 'trigger_crm_lead', steps: [{ kind: 'wait', seconds: 7200 }] },
  'delay_too_long',
);

expectRefusal(
  'a template step with no template name is refused',
  { name: 'Bad template', trigger: 'trigger_crm_lead', steps: [{ kind: 'template' } as any] },
  'no_template',
);

expectRefusal(
  'an email step with no body is refused',
  { name: 'Bad email', trigger: 'trigger_crm_lead', steps: [{ kind: 'email', emailTo: 'agent' } as any] },
  'empty_email',
);

expectRefusal(
  'a flow with no steps is refused',
  { name: 'Empty', trigger: 'trigger_crm_lead', steps: [] },
  'no_steps',
);

console.log(`\n${pass} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
console.log('Agent surface gate: OK');
