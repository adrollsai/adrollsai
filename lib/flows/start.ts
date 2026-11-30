import type { SupabaseClient } from '@supabase/supabase-js';
import { DEFAULT_QUIET_HOURS, scheduleFor, type InternalAction, type PlannedAction, type QuietHours } from './scheduling';
import { actionForStep, planTimes } from './sequence';
import { enqueueFlowRun, quietHoursFor, type EnqueueKind } from './store';
import { TRIGGER_CAPABILITIES, validateAgainstTrigger } from './capabilities';
import { branchSideOf, gateFor, readCondition, type BranchGate, type BuiltCondition } from './branching';

/**
 * Starting a flow.
 *
 * A flow created by the agent is an `automations` row whose description holds
 * `{ name, trigger: { type }, nodes: [...] }`. Until now nothing turned that into work: the builder
 * could save a flow and no event ever walked it. This module is the executor's front half — it reads
 * the stored shape, refuses anything the trigger cannot support, and writes the steps into the
 * ledger with absolute times so the clock picks them up.
 *
 * It is deliberately separate from the send path. Starting a flow costs nothing and messages nobody;
 * the clock decides what actually goes out, under the gates in scheduling.ts, and a human decides
 * whether each step is sent at all (lib/flows/delivery.ts).
 *
 * TWO THINGS THE STORED SHAPE DOES NOT ALWAYS CARRY
 *   1. The trigger. Seven flows on real accounts record none, and the honest answer is not to guess
 *      one from the flow's prose — it is to let the EVENT that is firing declare itself. A flow with
 *      no trigger can therefore still run when an inbound message starts it, and is still refused
 *      when nothing does.
 *   2. Which run it is. `runKey` comes from the event ('inbound:<message id>'), so a genuinely new
 *      message starts a new run while a replayed webhook cannot. A flow that should only ever fire
 *      once per lead keeps the default 'once'.
 */

export interface StoredFlowNode {
  type?: string;
  data?: {
    message?: string;
    body?: string;
    description?: string;
    prompt?: string;
    seconds?: number;
    duration?: number;
    minutes?: number;
    hours?: number;
    days?: number;
    /** Timing relative to an appointment instead of to the trigger: 1440 = 24 hours before it. */
    beforeEventMinutes?: number;
    beforeEvent?: number;
    templateName?: string;
    template?: string;
    buttons?: { id?: string; title?: string; text?: string }[] | string[];
    triggerType?: string;
    agent?: string;
    assignAgent?: string;
    note?: string;
    /** `emailNode`: the body, the subject line, and who to notify. */
    text?: string;
    subject?: string;
    recipient?: string;
    emailTo?: string;
    /** A/B split. */
    percentA?: number;
    splitPercent?: number;
    /** Qualify. */
    questions?: any[];
    passScore?: number;
    threshold?: number;
    /** Node label. */
    title?: string;
    /** AI reply node. */
    instructions?: string;
    systemPrompt?: string;
    reply?: string;
    /** Question-set node. */
    question_flow_id?: string;
    questionFlowId?: string;
  };
}

export interface PlannedFlowStep extends PlannedAction {
  text?: string;
  templateName?: string | null;
  /** `email` steps: the subject line, and who to notify ("agent" = the account inbox). */
  subject?: string;
  emailTo?: string;
  /** Quick-reply buttons, which turn a free-form send into an interactive message. */
  buttons?: { id: string; title: string }[];
  /** An AI step in front of this action: the text is written at approval time, not before it. */
  compose?: { prompt: string };
  /**
   * This step's moment is relative to the event's own time (an appointment), not to the trigger.
   * A negative value lands after the event.
   */
  beforeEventMinutes?: number;
  /**
   * The branch predicates this step has to satisfy before it may run, evaluated when it is due.
   * A step on the FALSE side of "stage == New" carries the same condition with `want: false`, so
   * exactly one side of every branch runs and the other is skipped, visibly.
   */
  gates?: BranchGate[];
}

const numberFrom = (value: unknown): number => (Number.isFinite(Number(value)) ? Number(value) : NaN);

/**
 * The CRM-only node types, mapped onto the internal actions `internal.ts` already applies.
 *
 * Returns [] for anything else, and [] for a node that names nothing to write — an empty stage or
 * tag would otherwise be a step that runs and then reports "the step asked for a stage but named
 * none", which reads as a system failure rather than a node the owner left blank.
 */
function internalActionsFor(type: string, data: Record<string, any>): InternalAction[] {
  const value = (...keys: string[]): string => {
    for (const key of keys) {
      const raw = data?.[key];
      const text = Array.isArray(raw) ? String(raw[0] ?? '').trim() : String(raw ?? '').trim();
      if (text) return text;
    }
    return '';
  };

  if (type === 'crmStageNode' || type === 'action_crm_stage') {
    const out: InternalAction[] = [];
    const stage = value('stage', 'pipeline_stage', 'value');
    if (stage) out.push({ kind: 'stage', value: stage });
    // The same node may also hand the lead to a person; that is a second write, not a second node.
    const agent = value('assignAgent', 'agent');
    if (agent) out.push({ kind: 'assign', value: agent });
    return out;
  }

  if (type === 'tagNode' || type === 'action_add_tag') {
    const tag = value('tag', 'tags', 'value');
    return tag ? [{ kind: 'tag', value: tag }] : [];
  }

  if (type === 'action_assign_agent' || type === 'assign_agent') {
    const agent = value('agent', 'assignAgent', 'value');
    return agent ? [{ kind: 'assign', value: agent }] : [];
  }

  if (type === 'action_add_note') {
    const note = value('note', 'message', 'text');
    return note ? [{ kind: 'note', value: note }] : [];
  }

  if (type === 'action_remove_tag') {
    const tag = value('tag', 'tags', 'value');
    return tag ? [{ kind: 'untag', value: tag }] : [];
  }

  /** `notifyNode`: tell the owner's team — push and email, never a customer channel. */
  if (type === 'notifyNode' || type === 'action_notify_team' || type === 'action_notify_admin') {
    const body = value('body', 'message', 'text');
    const title = value('title');
    if (!body && !title) return [];
    return [{
      kind: 'notify',
      value: body || title,
      meta: { ...(title ? { title } : {}), ...(value('url', 'link') ? { url: value('url', 'link') } : {}) },
    }];
  }

  /**
   * `action_follow_up`: the schema says this writes the lead's follow-up schedule so the follow-up
   * engine picks it up. It planned nothing, so the documented behaviour never happened.
   */
  if (type === 'action_follow_up') {
    const hours = Number(data?.after_hours ?? NaN);
    const minutes = Number(data?.after_minutes ?? NaN);
    const afterMinutes = Number.isFinite(minutes) && minutes > 0
      ? minutes
      : Number.isFinite(hours) && hours > 0
        ? hours * 60
        : NaN;
    if (!Number.isFinite(afterMinutes)) return [];
    return [{ kind: 'follow_up', value: value('note'), meta: { afterMinutes } }];
  }

  /**
   * 'action_whatsapp_questions': attach the qualifying question set to the lead, in exactly the shape
   * the WhatsApp runner looks for ('pending_qualification'), so the next message asks them. The node
   * validated and then planned nothing, so "ask them the qualifying questions" was a silent no-op.
   */
  if (type === 'action_whatsapp_questions') {
    const flowId = value('question_flow_id', 'questionFlowId', 'questions_id');
    return [{ kind: 'questions', value: flowId || null }];
  }

  /** `customApiNode`: POST to the owner's own endpoint. Internal — it reaches no customer. */
  if (type === 'customApiNode' || type === 'action_webhook' || type === 'custom_webhook') {
    const url = value('url', 'endpoint');
    if (!url) return [];
    return [{ kind: 'webhook', value: url, meta: { method: value('method') || 'POST' } }];
  }

  return [];
}

export interface StoredTrigger {
  type: string;
  keywords: string[];
  keyword: string | null;
  templateName: string | null;
  buttonId: string | null;
  /** When set, this flow only fires for leads that came from this campaign. */
  campaignId: string | null;
}

/** Read the trigger out of a stored flow description, without guessing one that is absent. */
export function storedTrigger(description: string | null | undefined): StoredTrigger | null {
  const parsed = parseDescription(description);
  if (!parsed) return null;
  const raw = parsed.trigger ?? {};
  const type = raw.type ? String(raw.type) : null;
  if (!type) return null;
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.map((k: any) => String(k)).filter(Boolean)
    : raw.keywords
      ? [String(raw.keywords)]
      : [];
  return {
    type,
    keywords,
    keyword: raw.keyword ? String(raw.keyword) : null,
    templateName: raw.templateName ? String(raw.templateName) : null,
    buttonId: raw.button_id ? String(raw.button_id) : raw.buttonId ? String(raw.buttonId) : null,
    campaignId: raw.campaignId ? String(raw.campaignId) : raw.campaign_id ? String(raw.campaign_id) : null,
  };
}

function parseDescription(description: string | null | undefined): any | null {
  try {
    const raw = String(description ?? '');
    const brace = raw.indexOf('{');
    if (brace < 0) return null;
    return JSON.parse(raw.slice(brace));
  } catch {
    return null;
  }
}

function buttonsFrom(raw: unknown): { id: string; title: string }[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const buttons = raw
    .slice(0, 3)
    .map((b: any, i: number) => {
      const title = String(b?.title ?? b?.text ?? b ?? '').trim();
      if (!title) return null;
      return { id: String(b?.id ?? `flow_btn_${i}`).slice(0, 256), title: title.slice(0, 20) };
    })
    .filter(Boolean) as { id: string; title: string }[];
  return buttons.length ? buttons : undefined;
}

/**
 * Read the actions out of a stored flow description.
 *
 * A node the scheduler cannot execute is reported as a problem rather than skipped, because a flow
 * that silently drops a step is the failure mode this whole module exists to prevent.
 */
export function planFromFlowDescription(description: string | null | undefined): {
  actions: PlannedFlowStep[];
  triggerType: string | null;
  templateName: string | null;
  problems: string[];
} {
  const problems: string[] = [];
  const parsed = parseDescription(description);
  if (!parsed) {
    problems.push('the flow description is not readable JSON, so its steps cannot be recovered');
    return { actions: [], triggerType: null, templateName: null, problems };
  }

  const triggerType = parsed.trigger?.type ? String(parsed.trigger.type) : null;
  const templateName = parsed.trigger?.templateName ? String(parsed.trigger.templateName) : null;
  const nodes: StoredFlowNode[] = Array.isArray(parsed.nodes) ? parsed.nodes : [];

  const actions: PlannedFlowStep[] = [];
  /** An AI step writes the copy for the action that follows it. */
  let pendingCompose: { prompt: string } | null = null;
  /** A delay node that said "before the appointment" times the step that follows it. */
  let pendingBeforeEvent: number | null = null;
  /** The most recent branch, and the side the node being read belongs to. */
  let currentCondition: BuiltCondition | null = null;
  let nodeSide: boolean | null = null;

  const withBeforeEvent = (step: PlannedFlowStep): PlannedFlowStep => {
    if (pendingBeforeEvent != null) {
      step.beforeEventMinutes = pendingBeforeEvent;
      pendingBeforeEvent = null;
    }
    return step;
  };

  const attach = (step: PlannedFlowStep) => {
    if (pendingCompose) {
      step.compose = pendingCompose;
      pendingCompose = null;
    }
    // The gate travels with the step, into the ledger row, so the decision is made at the step's own
    // due time against the lead as it is then — not guessed when the flow fired.
    if (nodeSide !== null && currentCondition) step.gates = [gateFor(currentCondition, nodeSide)];
    withBeforeEvent(step);
    actions.push(step);
  };

  for (const node of nodes) {
    const type = String(node?.type ?? '');
    const data = node?.data ?? {};
    nodeSide = branchSideOf({ branch: (node as any)?.branch });

    if (type === 'triggerNode') continue;

    // A branch is not a step: it is the predicate the following steps of BOTH sides are gated on.
    if (type === 'conditionNode' || type === 'action_condition' || type === 'action_if_else') {
      const condition = readCondition({ id: String((node as any)?.id ?? ''), config: data as Record<string, any>, data: data as Record<string, any> });
      if (condition.problem) {
        problems.push(condition.problem);
        currentCondition = null;
        continue;
      }
      currentCondition = condition;
      continue;
    }

    /**
     * A/B SPLIT. Not a field comparison — a deterministic bucket per lead (`splitBucket`), so the same
     * lead always sees the same variant and a prospect never sees both. The planner used to drop this
     * node entirely, so an A/B flow messaged every lead with whatever ran first.
     */
    if (type === 'action_split_traffic' || type === 'splitNode' || type === 'action_ab_split') {
      const percentA = Number(data.percentA ?? data.splitPercent ?? 50);
      currentCondition = {
        conditionId: String((node as any)?.id ?? 'split'),
        label: String(data.title ?? 'A/B split'),
        field: '',
        operator: 'in_bucket',
        value: Number.isFinite(percentA) ? Math.max(0, Math.min(100, percentA)) : 50,
        evaluationType: 'split',
      };
      continue;
    }

    /**
     * QUALIFY. Scores the answers the lead already gave (the WhatsApp runner stores them on the lead)
     * and routes passed/failed. Also dropped by the planner before this.
     */
    if (type === 'action_qualify' || type === 'qualifyNode' || type === 'action_qualification') {
      const questions = Array.isArray(data.questions) ? data.questions : [];
      currentCondition = {
        conditionId: String((node as any)?.id ?? 'qualify'),
        label: String(data.title ?? 'Qualify'),
        field: '',
        operator: 'score_at_least',
        value: Number(data.passScore ?? data.threshold ?? 70),
        questions,
        evaluationType: 'qualify',
      };
      continue;
    }

    if (type === 'whatsappMessageNode' || type === 'action_whatsapp_msg' || type === 'action_send_whatsapp' || type === 'inventoryDeliveryNode') {
      const text = String(data.message ?? data.body ?? '').trim();
      const tpl = data.templateName ? String(data.templateName) : null;
      if (!text && !tpl) {
        problems.push('a message step has no text');
        continue;
      }
      attach({ kind: 'message', text, templateName: tpl });
      continue;
    }

    if (type === 'action_whatsapp_interactive') {
      const text = String(data.message ?? data.body ?? '').trim();
      if (!text) {
        problems.push('an interactive WhatsApp step has no body text');
        continue;
      }
      const buttons = buttonsFrom(data.buttons);
      if (!buttons) {
        problems.push('an interactive WhatsApp step has no buttons, so it is just a plain message');
        attach({ kind: 'message', text, templateName: data.templateName ? String(data.templateName) : null });
        continue;
      }
      attach({ kind: 'message', text, templateName: data.templateName ? String(data.templateName) : null, buttons });
      continue;
    }

    if (type === 'aiCallNode' || type === 'action_ai_call') {
      attach({ kind: 'call', text: String(data.description ?? data.message ?? '').trim() || undefined });
      continue;
    }

    if (type === 'delayNode' || type === 'action_delay') {
      /**
       * A wait can be written in seconds, minutes, hours or days — an owner saying "two days" should
       * not have to convert it, and the old ten-second ceiling is gone: the scheduler puts every
       * wait on the durable ledger as an absolute time, so a two-day gap is a row, not a held
       * connection. `beforeEventMinutes` is the other kind of timing: relative to an appointment.
       */
      const beforeEventMinutes = Number(data.beforeEventMinutes ?? data.beforeEvent ?? NaN);
      if (Number.isFinite(beforeEventMinutes)) {
        pendingBeforeEvent = beforeEventMinutes;
        continue;
      }
      const seconds = numberFrom(data.seconds ?? data.duration ?? NaN);
      const minutes = numberFrom(data.minutes ?? NaN);
      const hours = numberFrom(data.hours ?? NaN);
      const days = numberFrom(data.days ?? NaN);
      const totalSeconds = Number.isFinite(seconds) && seconds > 0
        ? seconds
        : (Number.isFinite(minutes) ? minutes : 0) * 60 +
          (Number.isFinite(hours) ? hours : 0) * 3600 +
          (Number.isFinite(days) ? days : 0) * 86400;
      if (Number.isFinite(totalSeconds) && totalSeconds > 0) actions.push({ kind: 'wait', seconds: totalSeconds });
      continue;
    }

    // An approved template, written as its own step. This is the only way to reach someone after
    // their 24-hour reply window has closed, which is exactly the case for a two-day follow-up.
    if (type === 'whatsappTemplateNode' || type === 'action_template' || type === 'templateNode') {
      const tpl = String(data.templateName ?? data.template ?? '').trim();
      if (!tpl) {
        problems.push('a template step names no template, so there would be nothing to send');
        continue;
      }
      attach(withBeforeEvent({ kind: 'message', text: String(data.message ?? data.body ?? '').trim(), templateName: tpl }));
      continue;
    }

    // ── the three nodes that used to be "unsupported" ──────────────────────
    if (type === 'ai_deepseek' || type === 'aiStepNode') {
      const prompt = String(data.prompt ?? data.description ?? data.message ?? '').trim();
      if (!prompt) {
        // An AI step with no instruction cannot write anything; saying so beats sending a blank.
        problems.push('an AI step has no instruction, so it would write nothing');
        continue;
      }
      pendingCompose = { prompt };
      continue;
    }

    if (type === 'action_ai_call_transfer') {
      const agent = String(data.agent ?? data.assignAgent ?? '').trim();
      const internal: InternalAction = agent ? { kind: 'assign', value: agent } : { kind: 'note', value: String(data.note ?? 'A human needs to take this conversation over.').trim() };
      attach({ kind: 'handoff', internal });
      continue;
    }

    /**
     * EMAIL THE TEAM.
     *
     * `lib/flows/queue-step.ts` grew a whole email branch — it resolves the account's notification
     * inbox and sends the message there instead of queueing a WhatsApp to the lead's phone — and the
     * `create_flow` tool was taught to build an `emailNode`. Neither could ever run, because this
     * planner did not recognise the node type and reported "not a step the scheduler can run", so
     * the step was dropped before it reached the ledger. "Email my sales guy whenever a lead is
     * qualified" built, validated, and then did nothing at all.
     *
     * The email is internal: it goes to the business's own team, so it needs no lead identity, no
     * approval and no quiet-hours clamp.
     */
    if (type === 'emailNode' || type === 'action_send_email' || type === 'action_email') {
      const body = String(data.text ?? data.body ?? data.message ?? '').trim();
      if (!body) {
        problems.push('an email step has no body, so there would be nothing to send');
        continue;
      }
      attach({
        kind: 'email',
        text: body,
        subject: String(data.subject ?? '').trim() || undefined,
        emailTo: String(data.recipient ?? data.emailTo ?? '').trim() || undefined,
      });
      continue;
    }

    /**
     * CRM steps the scheduler can run as internal work.
     *
     * `applyInternalAction` in `lib/flows/internal.ts` has implemented stage / tag / assign / note
     * since the handoff work, and `flow-runner.ts` executes these same node types on the inbound
     * WhatsApp path — but this planner did not recognise any of them, so on the SCHEDULED path
     * (a CRM lead, a booking) "when a lead is added, move them to Contacted and tag them hot"
     * planned zero steps and reported them as unrunnable. The handler existed; nothing called it.
     */
    /**
     * 'aiAgentNode': a WhatsApp reply the model writes.
     *
     * Planned as a MESSAGE with a `compose` instruction rather than as internal work: the text is
     * drafted when the step is queued (`queue-step.ts`), so the row that goes out — auto-sent, or
     * waiting for approval — carries the exact words that will be sent.
     */
    if (type === 'aiAgentNode') {
      const instruction = String(data.instructions ?? data.prompt ?? data.systemPrompt ?? '').trim();
      const staticReply = String(data.message ?? data.reply ?? data.text ?? '').trim();
      if (!instruction && !staticReply) {
        problems.push('an AI reply step has neither instructions nor a message, so it would write nothing');
        continue;
      }
      attach({
        kind: 'message',
        text: staticReply || undefined,
        ...(instruction ? { compose: { prompt: instruction } } : {}),
      });
      continue;
    }

    const internal = internalActionsFor(type, data);
    if (internal.length) {
      for (const action of internal) attach({ kind: 'handoff', internal: action });
      continue;
    }

    // A node type the scheduler does not walk. Loud, not silent.
    if (type) problems.push(`"${type}" is not a step the scheduler can run, so it would be skipped`);
  }

  if (pendingCompose) {
    problems.push('an AI step has nothing after it, so the text it writes is never used');
  }
  if (!actions.some((a) => a.kind !== 'wait')) {
    problems.push('the flow has waits but nothing that does anything (no message, call, email or CRM change)');
  }
  return { actions, triggerType, templateName, problems };
}

export interface StartResult {
  ok: boolean;
  queued: number;
  firstRunAt?: string;
  blockers: string[];
  /** Machine-readable reason, so a caller can tell "refused" from "already queued". */
  reason?: 'no_trigger' | 'unknown_trigger' | 'infeasible' | 'nothing_to_do' | 'already_queued';
  /** The trigger this run actually used — the stored one, or the event's. */
  triggerType?: string | null;
  runKey?: string;
}

/**
 * Start one run of a flow for one lead: validate against the trigger's identity, then write the
 * steps into the ledger. Nothing is sent here and nothing can be sent ahead of its time.
 */
export async function startFlowRun(
  supabase: SupabaseClient,
  input: {
    userId: string;
    flowId: string;
    leadId: string;
    description: string | null | undefined;
    now?: Date;
    quietHours?: QuietHours;
    /**
     * The event that is starting this run. Used when the flow itself records no trigger — the
     * alternative was guessing from the flow's prose, which is how two flows ended up "on the same
     * trigger" while describing it differently.
     */
    triggerType?: string | null;
    /** Which run this is. Defaults to 'once' — a flow that fires once per lead for ever. */
    runKey?: string;
    /**
     * The event's own moment, for steps timed against it — the appointment time on a booking.
     * Steps that say "before the appointment" are meaningless without it, and are dropped with a
     * reason rather than guessed.
     */
    anchorAt?: Date | string | null;
  }
): Promise<StartResult> {
  const now = input.now ?? new Date();
  const runKey = (input.runKey || 'once').slice(0, 120);
  const quiet = input.quietHours ?? (await quietHoursFor(supabase, input.userId)) ?? DEFAULT_QUIET_HOURS;
  const plan = planFromFlowDescription(input.description);

  const triggerType = plan.triggerType ?? input.triggerType ?? null;
  if (!triggerType) {
    return {
      ok: false,
      queued: 0,
      blockers: ['the flow does not record which event starts it'],
      reason: 'no_trigger',
      runKey,
    };
  }
  if (!TRIGGER_CAPABILITIES[triggerType]) {
    return {
      ok: false,
      queued: 0,
      blockers: [`"${triggerType}" is not an event this system fires on`],
      reason: 'unknown_trigger',
      triggerType,
      runKey,
    };
  }

  // Waits are not actions: they need no identity from the trigger, so they are excluded from the
  // feasibility check (a flow is otherwise refused for containing a perfectly normal delay).
  const identityBlockers = validateAgainstTrigger(
    triggerType,
    plan.actions.filter((a) => a.kind !== 'wait' && a.kind !== 'handoff').map((a) => a.kind)
  ).map((b) => b.message);

  const blockers = [...plan.problems, ...identityBlockers];
  if (blockers.length) return { ok: false, queued: 0, blockers, reason: 'infeasible', triggerType, runKey };

  const anchorAt = input.anchorAt ? new Date(input.anchorAt) : null;
  const timePlan = planTimes(plan.actions, {
    startAt: now,
    anchorAt: anchorAt && !Number.isNaN(anchorAt.getTime()) ? anchorAt : null,
    quiet,
  });
  const scheduled = timePlan.at;
  if (!scheduled.length) {
    return {
      ok: false,
      queued: 0,
      blockers: [
        ...timePlan.dropped.map((drop) => `step ${drop.position + 1}: ${drop.message}`),
        'the flow has nothing to run',
      ],
      reason: 'nothing_to_do',
      triggerType,
      runKey,
    };
  }

  const keyed = scheduled.map((row) => {
    // `row.stepIndex` counts the runnable steps, so the RAW action list must be filtered by the same
    // rule before it is indexed. It was not, which meant any sequence with a delay resolved the step
    // after the delay to the delay itself and sent an empty message.
    const action = actionForStep(plan.actions, row.stepIndex);
    return {
      stepIndex: row.stepIndex,
      kind: (row.kind === 'call' ? 'call' : row.kind === 'handoff' ? 'handoff' : 'message') as EnqueueKind,
      runAt: row.runAt,
      runKey,
      payload: {
        text: action?.text ?? null,
        templateName: action?.templateName ?? null,
        buttons: action?.buttons ?? null,
        compose: action?.compose ?? null,
        internal: action?.internal ?? null,
        trigger: triggerType,
        // What has to be true of the lead for THIS step to run. Recorded on the row, so the
        // decision is made when the step is due rather than when the flow fired.
        gates: action?.gates ?? null,
      },
    };
  });

  const { queued } = await enqueueFlowRun(supabase, input.userId, input.flowId, input.leadId, keyed, runKey);
  if (queued === 0) {
    // Not an error: this exact run already wrote its steps (a replayed webhook). Saying so keeps
    // the difference between "refused" and "already done" visible to whoever is testing.
    return {
      ok: true,
      queued: 0,
      firstRunAt: keyed[0]?.runAt.toISOString(),
      blockers: [],
      reason: 'already_queued',
      triggerType,
      runKey,
    };
  }
  return { ok: true, queued, firstRunAt: keyed[0]?.runAt.toISOString(), blockers: [], triggerType, runKey };
}
