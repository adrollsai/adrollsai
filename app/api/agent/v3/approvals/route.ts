/**
 * Pending approvals for the signed-in owner — what the dock above the composer shows.
 *
 * WHY THIS EXISTS
 * ---------------
 * An approval was only ever visible as a card inside the transcript (`ActionConfirmationCard`). That
 * means the owner has to scroll to find the thing that is blocking the agent, and if the card has
 * scrolled out of the loaded window they see a stalled agent and no reason for it.
 *
 * DeepSeek Harness puts the blocking decision directly above the input, where the eye already is, and
 * this endpoint is the data for doing the same: one small query, newest first, scoped to the caller.
 *
 * Scoping: `user_id = caller` is enforced here rather than trusting a parameter, and the optional
 * session filter is applied to the payload so a dock in one conversation cannot show another's
 * approval.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';

/**
 * The specifics an owner needs before saying yes, pulled out of the tool arguments.
 *
 * An approval is a decision about something that reaches a customer or spends money, and the card has
 * to say WHICH. "Approve: send template" with no template name and no number is not a decision anyone
 * can make honestly, so the arguments the tool was actually called with are surfaced here in the
 * owner's words rather than left in a JSON blob.
 */
function approvalDetails(payload: unknown): { label: string; value: string }[] {
  const args: any = payload && typeof payload === 'object' ? payload : {};
  const out: { label: string; value: string }[] = [];
  const push = (label: string, raw: unknown) => {
    const text = typeof raw === 'string' || typeof raw === 'number' ? String(raw).trim() : '';
    if (text) out.push({ label, value: text.slice(0, 200) });
  };
  push('Template', args.templateName ?? args.template ?? args.template_name);
  push('To', args.phone ?? args.to ?? args.toPhone ?? args.recipient);
  push('Subject', args.subject);
  push('Amount', args.amount ?? args.budget ?? args.dailyBudget);
  push('Campaign', args.campaignName ?? args.campaignId);
  push('Message', args.message ?? args.body ?? args.text);
  return out.slice(0, 5);
}

export async function GET(req: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const sessionId = new URL(req.url).searchParams.get('sessionId') || '';

    let query = supabase
      .from('agent_events')
      .select('id, status, created_at, payload')
      .eq('user_id', user.id)
      .eq('event_type', 'PENDING_ACTION_APPROVAL')
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(5);

    if (sessionId) query = query.eq('payload->>sessionId', sessionId);

    const { data, error } = await query;
    if (error) return NextResponse.json({ pending: [], error: error.message });

    const pending = (data ?? [])
      .map((row: any) => {
        const p = row?.payload || {};
        const actionId = typeof p?.actionId === 'string' ? p.actionId : '';
        if (!actionId) return null;
        return {
          actionId,
          actionType: String(p.actionType || p.targetTool || 'action'),
          // The owner reads these two. `title` is what my engine writes; `why` is what v2's review
          // gate wrote, so an old row still renders with a sentence rather than a blank bar.
          title: String(p.title || p.summary || p.why || 'An action needs your approval').slice(0, 180),
          // WHAT IT WOULD ACTUALLY DO, and why it is held. Without these the card asked an owner to
          // approve "a template" to "a customer" - no name, no number - which is a decision taken
          // blind. `description` is the sentence review-gate writes ("because a real customer
          // receives it"); the specifics live in the arguments the tool was called with.
          why: String(p.description || p.why || p.summary || '').slice(0, 400),
          details: approvalDetails(p.actionPayload),
          sessionId: typeof p.sessionId === 'string' ? p.sessionId : null,
          createdAt: row?.created_at || null,
        };
      })
      .filter(Boolean);

    return NextResponse.json({ pending });
  } catch (err: any) {
    // Never break the chat for this: an empty dock is the correct degradation.
    return NextResponse.json({ pending: [], error: err?.message || 'failed' });
  }
}
