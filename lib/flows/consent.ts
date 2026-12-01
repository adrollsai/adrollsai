import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * WHO SAID YES TO THIS AUTOMATION, AND MAY THIS MESSAGE GO OUT BY ITSELF?
 *
 * Three questions, all answered from stores the agent cannot write:
 *
 *   1. does the account still want automations to run at all  → `flow_settings.auto_send`
 *   2. did the OWNER approve THIS flow                          → `agent_events`, service-role-only
 *   3. is the template this step names actually approved        → Meta's own template list
 *
 * WHY CONSENT LIVES IN `agent_events` AND NOT ON THE FLOW
 * -------------------------------------------------------
 * The agent authors flows, so it can write the `automations` row — measured: it could rewrite that row
 * including any approval stamp put there. `agent_events` is now writable by the service role only
 * (migration 20261201000100), and the owner's decision route writes it with the service key after
 * authenticating the human. So a consent row there cannot be manufactured by the thing it constrains.
 *
 * The consent an automation needs is the same shape every other spend uses: an approval row with
 * `actionType` `create_routine` and `actionId` `flow:<flowId>`. It is deliberately NOT consumed — a
 * standing schedule is a standing yes — and it is cancelled by rejecting it, or by the kill switch.
 */

/** The actionId prefix that ties a consent row to one automation. */
export const FLOW_ACTION_PREFIX = 'flow:';

export function flowActionId(flowId: string): string {
  return `${FLOW_ACTION_PREFIX}${String(flowId).trim()}`;
}

export interface SequenceConsent {
  approved: boolean;
  /** Why not, in a sentence, for the delivery row and for the agent. */
  reason?: string;
  approvedAt?: string | null;
}

export async function sequenceApprovedByOwner(
  supabase: SupabaseClient,
  userId: string,
  flowId: string | null | undefined,
): Promise<SequenceConsent> {
  if (!flowId) return { approved: false, reason: 'this step is not attached to an automation, so nobody has approved it' };
  try {
    const { data, error } = await supabase
      .from('agent_events')
      .select('status, created_at, payload')
      .eq('user_id', userId)
      .eq('event_type', 'PENDING_ACTION_APPROVAL')
      .eq('payload->>actionId', flowActionId(flowId))
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) return { approved: false, reason: `could not read the approval for this automation: ${error.message}` };
    if (!data) {
      return {
        approved: false,
        reason:
          'this automation has not been approved by the owner yet, so each step waits for a person. ' +
          'Ask for approval once (kind "approval", action "create_routine", naming the automation) and its ' +
          'steps will run themselves.',
      };
    }
    const status = String((data as any).status || '').toLowerCase();
    if (status !== 'approved') {
      return { approved: false, reason: `the owner's decision on this automation is "${status}", so it does not run itself` };
    }
    return { approved: true, approvedAt: (data as any).created_at ?? null };
  } catch (err: any) {
    return { approved: false, reason: `could not read the approval for this automation: ${err?.message || err}` };
  }
}

/** The account-level switch. Absent row, or absent column, means the default: automations may run. */
export async function autoSendAllowedForAccount(supabase: SupabaseClient, userId: string): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from('flow_settings')
      .select('auto_send')
      .eq('user_id', userId)
      .maybeSingle();
    if (error) return true; // no settings row yet is the normal case, not a refusal
    return (data as any)?.auto_send !== false;
  } catch {
    return true;
  }
}

/** Cache the template list per account for a few minutes: it changes when Meta reviews something, not per step. */
const templateCache = new Map<string, { at: number; names: Set<string> }>();
const TEMPLATE_TTL_MS = 5 * 60_000;

export type TemplateState = 'approved' | 'not_approved' | 'unknown';

/**
 * Is this template name approved on the account's WABA?
 *
 * `unknown` covers both "not in the list" and "could not ask", and both are treated as NOT approved for
 * auto-send: a step that names a template nobody can verify waits for a person rather than failing in front
 * of a customer.
 */
export async function templateApprovalState(
  supabase: SupabaseClient,
  userId: string,
  templateName: string,
): Promise<TemplateState> {
  const name = String(templateName || '').trim();
  if (!name) return 'unknown';
  try {
    const cached = templateCache.get(userId);
    let names: Set<string>;
    if (cached && Date.now() - cached.at < TEMPLATE_TTL_MS) {
      names = cached.names;
    } else {
      const { listWhatsAppTemplates } = await import('@/lib/whatsapp/templates');
      const list = await listWhatsAppTemplates(supabase, userId);
      names = new Set(
        (list ?? [])
          .filter((t: any) => String(t?.status || '').toUpperCase() === 'APPROVED')
          .map((t: any) => String(t?.name || '').toLowerCase())
          .filter(Boolean),
      );
      templateCache.set(userId, { at: Date.now(), names });
    }
    return names.has(name.toLowerCase()) ? 'approved' : 'not_approved';
  } catch {
    return 'unknown';
  }
}
