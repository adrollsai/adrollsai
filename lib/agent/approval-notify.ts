/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and provider payloads are untyped here. */
/**
 * How a pending approval reaches its owner.
 *
 * THE POLICY, AND WHY IT IS A MODULE RATHER THAN A HABIT
 * -----------------------------------------------------
 * An approval is a decision about money or about something that reaches a customer. It must be made
 * somewhere the owner can SEE what they are approving — the work itself, the drafts, the earlier
 * attempts, the history of what the agent already made. WhatsApp cannot show any of that: it is a
 * chat box with yes/no buttons, so an approval answered there is a decision made blind.
 *
 * What actually happened when approvals were offered on WhatsApp: four quick replies walked down
 * four different approvals, two of them started chargeable agent runs, and the owner discovered
 * which item their words had hit only from the confirmation. That is not a hypothetical; it is the
 * reason this file exists.
 *
 * So:
 *   - APPROVALS ARE NEVER SENT OR ANSWERED OVER WHATSAPP. Not the prompt, not the confirmation.
 *   - They go out by EMAIL and IN-APP PUSH, and both point at the CHAT, where the owner can read the
 *     history behind the request before deciding.
 *   - There is no "approve" verb anywhere in this module. It notifies; it never decides.
 *
 * The chat is the decision surface. The notification is a doorbell that opens the room.
 */

export interface PendingApproval {
  /** What the owner is being asked to approve, in their own language. */
  title: string;
  /** Why it cannot run without them. */
  description?: string | null;
  /** The id the approval is spent against, when the caller has one. */
  actionId?: string | null;
  actionType?: string | null;
  /** The conversation the work belongs to, so the link can open at the right place. */
  sessionId?: string | null;
}

/** Where "go and decide" points: the agent chat, pre-selected to the conversation when we know it. */
export function approvalDeepLink(sessionId?: string | null): string {
  const id = String(sessionId ?? '').trim();
  // The session id is ours, but it lands in a URL: never interpolate it unescaped.
  return id ? `/dashboard/agent?session=${encodeURIComponent(id)}` : '/dashboard/agent';
}

/**
 * The email, built as data so the gate can prove its wording without sending anything.
 *
 * It says what is waiting, why it stopped, and that the answer lives in the chat — because an owner
 * reading this on their phone needs to know that replying to the email does nothing.
 */
export function approvalEmail(
  approval: PendingApproval,
  options: { businessName?: string | null } = {},
): { subject: string; html: string; text: string } {
  const business = String(options.businessName ?? '').trim();
  const title = String(approval.title ?? 'An action needs your approval').trim();
  const why = String(approval.description ?? '').trim() || 'it cannot run until you approve it.';
  const link = approvalDeepLink(approval.sessionId);

  const text = [
    `${business ? `${business}: ` : ''}${title}`,
    '',
    `Why it stopped: ${why}`,
    '',
    `Open the chat to see exactly what the agent has made so far, then approve or change it there:`,
    link,
    '',
    'This is not answered by replying to this email, and there is nothing to approve from WhatsApp.',
  ].join('\n');

  const html = `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;line-height:1.55;color:#111;max-width:560px">
      <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280">
        ${business ? escapeHtml(business) + ' &middot; ' : ''}Waiting for you
      </p>
      <h2 style="margin:0 0 12px;font-size:19px">${escapeHtml(title)}</h2>
      <p style="margin:0 0 14px;color:#374151">${escapeHtml(why)}</p>
      <p style="margin:0 0 18px">
        <a href="${escapeHtml(link)}"
           style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:11px 18px;border-radius:10px;font-weight:600">
          Open the chat and decide
        </a>
      </p>
      <p style="margin:0;font-size:13px;color:#6b7280">
        Open it to see the drafts and the history behind this before you approve or change anything.
        Replying to this email does not approve it, and it cannot be approved from WhatsApp.
      </p>
    </div>`.trim();

  return { subject: `Waiting for you: ${title}`, html, text };
}

/** The push, likewise as data. */
export function approvalPush(approval: PendingApproval): { title: string; body: string; url: string } {
  const title = String(approval.title ?? 'An action needs your approval').trim();
  return {
    title: 'Waiting for your approval',
    body: title,
    url: approvalDeepLink(approval.sessionId),
  };
}

/**
 * Send it: in-app push and email. Nothing else, and never a failure that reaches the caller.
 *
 * Both channels are best-effort. A notification that cannot be delivered must not fail the tool call
 * that staged the approval — the approval is already recorded and the app will show it.
 */
export async function notifyPendingApproval(
  supabase: any,
  input: { userId: string; approval: PendingApproval; businessName?: string | null },
): Promise<{ pushed: boolean; emailed: boolean; link: string }> {
  const link = approvalDeepLink(input.approval.sessionId);
  let pushed = false;
  let emailed = false;

  const push = approvalPush(input.approval);
  try {
    const { sendPushNotification } = await import('@/utils/notification-helper');
    await sendPushNotification(input.userId, push.title, push.body, push.url, 'approval');
    pushed = true;
  } catch (err: any) {
    console.warn('[approval-notify] push not delivered:', err?.message || err);
  }

  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('id, email, notification_email, business_info')
      .eq('id', input.userId)
      .maybeSingle();
    const { resolveNotificationRecipients, sendGenericEmail } = await import('@/utils/email-helper');
    const recipients = resolveNotificationRecipients((profile as any) ?? {});
    const to = String(recipients.toEmail || recipients.notificationEmail || recipients.registeredEmail || '').trim();
    if (to) {
      const mail = approvalEmail(input.approval, { businessName: input.businessName });
      const sent = await sendGenericEmail(to, mail.subject, mail.html, undefined, mail.text);
      emailed = Boolean(sent && (sent as any).success !== false);
    }
  } catch (err: any) {
    console.warn('[approval-notify] email not delivered:', err?.message || err);
  }

  return { pushed, emailed, link };
}

function escapeHtml(value: string): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
