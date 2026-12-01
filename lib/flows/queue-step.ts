import type { SupabaseClient } from '@supabase/supabase-js';
import { applyInternalAction } from './internal';
import { autoSendAllowedForAccount, sequenceApprovedByOwner, templateApprovalState } from './consent';
import { resolveNotificationRecipients, sendGenericEmail } from '@/utils/email-helper';
import { SCHEDULES, SETTINGS } from './store';
import type { ScheduledStep } from './scheduling';

/**
 * One due step, turned into work.
 *
 * This lived inline in the cron route, which meant the only way to prove the queue worked was to
 * wait for a clock tick in production — and the only way to discover it was broken was for a
 * customer not to receive something. It is a function now so the probe (and any test) can run the
 * exact same code the cron runs.
 *
 * Two outcomes, and the difference is the whole safety story:
 *   - an internal step (handoff, tag, note) is APPLIED here: it touches the CRM, never a customer;
 *   - anything that would reach a customer is QUEUED as a complete approval row — real lead, real
 *     number, real text — and waits for a human. Nothing is sent from this file.
 */
export interface QueueOutcome {
  kind: 'queued_for_approval' | 'applied_internally';
  detail: string;
  /** Which scheduled row this came from, for reporting. */
  stepId: string;
}

/**
 * Write the WhatsApp reply an `aiAgentNode` asked for.
 *
 * Uses the app's own DeepSeek helper, the same one the inbound WhatsApp runner uses for this node, so
 * the scheduled path and the live path produce the same voice. A failure is thrown, not swallowed: a
 * step that cannot be written must fail loudly rather than send an empty message.
 */
async function draftReply(instruction: string, leadName: string | null): Promise<string> {
  const { callDeepSeekWithUsage } = await import('@/utils/external-apis');
  const generated = await callDeepSeekWithUsage(
    `Lead: ${leadName || 'a customer'}\n\nWhat to do: ${instruction}`,
    {
      system:
        'You are the WhatsApp assistant for this business. Reply in 1-3 short sentences, warm and human, ' +
        'no markdown, no emoji unless the instruction asks for one. Never invent a price, an offer or a date.',
    },
  );
  const body = String((generated as any)?.text ?? (generated as any) ?? '').trim();
  if (!body) throw new Error('the AI reply step produced no text');
  return body;
}

export async function queueDueStep(
  supabase: SupabaseClient,
  input: { userId: string; step: ScheduledStep }
): Promise<QueueOutcome> {
  const { userId, step } = input;

  const { data: row } = await supabase
    .from(SCHEDULES)
    .select('payload, run_key, flow_id, lead_id')
    .eq('id', step.id)
    .maybeSingle();
  const payload: any = (row as any)?.payload ?? {};
  const runKey = String((row as any)?.run_key ?? step.runKey ?? 'once');

  if (step.kind === 'handoff') {
    const outcome = await applyInternalAction(supabase, {
      userId,
      leadId: step.leadId,
      flowId: step.flowId,
      internal: payload.internal ?? { kind: 'note', value: 'A human needs to take this conversation over.' },
    });
    if (!outcome.ok) throw new Error(outcome.detail);
    return { kind: 'applied_internally', detail: outcome.detail, stepId: step.id };
  }

  /**
   * EMAIL IS AN INTERNAL NOTIFICATION, NOT A CUSTOMER MESSAGE.
   *
   * This used to fall through to the queue below, which hard-codes
   * `channel: step.kind === 'call' ? 'call' : 'whatsapp'` — so an "email the rep" step was quietly
   * queued as a WhatsApp **to the lead's phone**. The notification never reached the rep and the
   * lead got a message nobody wrote.
   *
   * Email goes to the business's own team, so it is sent here and now rather than queued for
   * approval: the approval gate exists to protect customers from the agent, and this message never
   * reaches one. `payload.to` may name a specific address; anything else resolves to the account's
   * notification inbox (owner first, then the registered email).
   */
  if (step.kind === 'email') {
    const explicitTo = String(payload.to ?? payload.email ?? '').trim();
    let to = explicitTo;
    if (!to || !to.includes('@')) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('id, email, notification_email, business_info')
        .eq('id', userId)
        .maybeSingle();
      const recipients = resolveNotificationRecipients(profile as any);
      to = String(recipients.toEmail || recipients.notificationEmail || recipients.registeredEmail || '').trim();
    }
    if (!to) throw new Error('no notification email is configured for this account, so the email step cannot be sent');

    const subject = String(payload.subject ?? 'New qualified lead').slice(0, 180);
    const text = String(payload.text ?? '').trim() || 'A lead needs your attention.';
    const sent = await sendGenericEmail(to, subject, text.replace(/\n/g, '<br/>'), undefined, text);
    if (!sent || (sent as any).success === false) {
      throw new Error(`could not send the email notification: ${(sent as any)?.error || 'unknown error'}`);
    }
    return {
      kind: 'applied_internally',
      detail: `emailed ${to} — "${subject}"`,
      stepId: step.id,
    };
  }

  const { data: lead } = await supabase
    .from('leads')
    .select('id, name, phone')
    .eq('id', step.leadId)
    .maybeSingle();
  const phone = String((lead as any)?.phone ?? '').replace(/[^\d+]/g, '');
  if (!phone) throw new Error(`no phone number on lead ${step.leadId}; cannot queue the step`);

  let text = String(payload.text ?? '').trim();
  const templateName = payload.templateName ? String(payload.templateName) : null;
  /**
   * AN "AI REPLY" STEP HAS NO TEXT UNTIL THE MODEL WRITES IT.
   *
   * The text is drafted HERE, when the step is queued, not when the flow was planned — so the row that
   * goes out (auto-sent, or waiting for approval) carries the exact words that will be sent. That is
   * the same rule the review gate applies to every other gated action: nobody approves a paragraph
   * they have not read.
   */
  if (step.kind === 'message' && !text && !templateName && payload.compose?.prompt) {
    text = await draftReply(String(payload.compose.prompt), (lead as any)?.name ?? null);
  }
  if (step.kind === 'message' && !text && !templateName) {
    throw new Error(`step ${step.stepIndex} has no message text or template in its payload`);
  }

  /**
   * DOES THIS PARTICULAR AUTOMATION RUN ITSELF? (owner's policy, 1 Dec)
   *
   * The account switch alone was not consent: `flow_settings.auto_send` is one flag for everything, so a
   * flow the owner had never seen would send too, and the flag lived in a column that did not exist — the
   * read threw, the catch treated "unreadable" as "send", and every flow auto-sent. The owner's decision is
   * per SEQUENCE: one "yes" to this automation authorises its steps; nothing else does.
   *
   * So auto-send now needs BOTH:
   *   1. this account still wants automations to run (`flow_settings.auto_send !== false`), and
   *   2. an owner approval recorded for THIS flow id, in `agent_events` — the one table the agent's own
   *      token cannot write (see migration 20261201000100), which is why consent lives there and not on
   *      the automation row the agent authors.
   *
   * And a third rule that is not a preference but Meta's: a step that names a template may only run itself
   * when that template is APPROVED. An unapproved name is refused at send time, in front of a customer —
   * exactly the failure the agent reported honestly when it built the Diwali sequence.
   */
  const accountAllows = await autoSendAllowedForAccount(supabase, userId);
  const consent = await sequenceApprovedByOwner(supabase, userId, step.flowId);
  let autoSend = accountAllows && consent.approved;
  let holdReason = consent.reason;
  if (autoSend && templateName) {
    const template = await templateApprovalState(supabase, userId, templateName);
    if (template !== 'approved') {
      autoSend = false;
      holdReason = `the template "${templateName}" is ${template === 'unknown' ? 'not in the library' : template}, so this step waits for a person`;
    }
  }

  /**
   * Only a message or a call is allowed to reach a customer from here. Anything else (`dm_reply`,
   * or a kind added later) must be handled above; letting it fall through would send a real person a
   * WhatsApp nobody wrote — which is exactly what happened to email steps.
   */
  if (step.kind !== 'message' && step.kind !== 'call') {
    throw new Error(`step kind "${step.kind}" reached the customer queue; handle it before this point`);
  }

  const { error: qErr } = await supabase.from('agent_pending_deliveries').insert({
    user_id: userId,
    lead_id: step.leadId,
    channel: step.kind === 'call' ? 'call' : 'whatsapp',
    to_phone: phone,
    body: step.kind === 'call' ? text || 'Flow follow-up call' : text,
    template_name: templateName,
    flow_id: step.flowId,
    flow_step_index: step.stepIndex,
    trigger: payload.trigger ?? null,
    run_key: runKey,
    // Approved by the owner's consent for THIS flow when both rules above hold. The per-minute
    // /api/cron/flows worker picks these up and sends them through the same guarded dispatcher, so
    // auto-send is not a second, unguarded send path.
    status: autoSend ? 'approved' : 'pending_approval',
    ...(autoSend ? { approved_at: new Date().toISOString(), decided_at: new Date().toISOString() } : {}),
    ...(autoSend ? {} : { error_message: holdReason ? String(holdReason).slice(0, 300) : null }),
  });
  if (qErr) {
    // A queue write that fails must fail the step, not be swallowed: a step marked "done" whose
    // approval row never existed is a message that silently never happens.
    throw new Error(`could not queue step ${step.id}: ${qErr.message}`);
  }

  return {
    kind: 'queued_for_approval',
    detail: autoSend
      ? `queued ${step.kind} for ${(lead as any)?.name || phone} — the automation is approved, so it sends itself`
      : `queued ${step.kind} for ${(lead as any)?.name || phone} — waiting for approval (${holdReason || 'no standing approval'})`,
    stepId: step.id,
  };
}
