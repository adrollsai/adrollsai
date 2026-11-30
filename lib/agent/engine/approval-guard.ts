/**
 * The approval guard for the app's own action endpoints.
 *
 * THE HOLE THIS CLOSES
 * --------------------
 * v2 gated spend and send by wrapping the *tool*: `applyReviewGate` refused a spending tool call,
 * staged an approval card, and re-ran the approved call verbatim. v3 has no tools to wrap — it acts by
 * calling the app's own HTTP endpoints — so that gate covered nothing. Measured directly: no
 * `app/api/meta-ads/*` route contained a single reference to `review-gate`, `findApproval` or
 * `PENDING_ACTION_APPROVAL`.
 *
 * A second finding made this concrete rather than theoretical: those routes authenticate from
 * **cookies only** (`createClient()` → `auth.getUser()`). The sandbox holds a Bearer token, so it gets
 * 401. The fence was therefore silent and total — the agent could READ everything through PostgREST and
 * could not ACT at all. Safe, but not a product: an agent that cannot launch, publish or send has half
 * the job missing.
 *
 * THE DESIGN
 * ----------
 * Two ways in, two very different bars:
 *
 *   COOKIE (a human in the browser)  → the human clicking Launch IS the approval. Unchanged.
 *   BEARER (a script, i.e. the agent) → requires a real, unconsumed approval row for the actionType.
 *
 * That distinction is observable and unforgeable in the direction that matters: the sandbox has no
 * browser cookie jar, so it can only ever present a Bearer token, and a Bearer token can only act with
 * an approval a human granted. Nothing about this relies on the model choosing to be good.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * What kind of action an approval authorises.
 *
 * `create_routine` is here because a schedule is a STANDING spend: one "yes" to "a creative every morning
 * at 9" is money committed every day, without the owner present. That is a bigger decision than one image,
 * so it gets its own name rather than riding on `create_asset`.
 */
export type ActionType =
  | 'ad_spend'
  | 'whatsapp_broadcast'
  | 'bulk_call'
  | 'create_asset'
  | 'create_routine'
  | 'delete_data'
  | 'custom';

export interface ActionAuth {
  userId: string;
  /** How the caller proved who they are. Decides whether an approval is required. */
  via: 'cookie' | 'bearer';
  /** Only known on the cookie path; used for audit strings, never for authorisation. */
  email?: string | null;
}

/** How long a grant stays usable. An approval is a decision about now, not a standing licence. */
const APPROVAL_MAX_AGE_MINUTES = 120;

/**
 * Resolve the caller, accepting a Browser session OR an agent Bearer token.
 *
 * Returns null when neither is present or the token is bad — the caller answers 401 exactly as before,
 * so a route that has not been migrated keeps its old behaviour rather than silently opening up.
 */
export async function resolveActionCaller(
  request: Request,
  supabaseAdmin: SupabaseClient
): Promise<ActionAuth | null> {
  // 1. A browser session, if the request carries one. Same client the routes already use.
  try {
    const { createClient } = await import('@/utils/supabase/server');
    const cookieSupabase = await createClient();
    const {
      data: { user },
    } = await cookieSupabase.auth.getUser();
    if (user) return { userId: user.id, via: 'cookie', email: user.email ?? null };
  } catch {
    /* no cookie context (e.g. a plain fetch) — fall through to the Bearer check */
  }

  // 2. An agent Bearer token. Verified with the ADMIN client, so the token must be a genuine,
  //    unexpired user token; it is not decoded by hand and no claim is trusted without verification.
  const header = request.headers.get('authorization') || '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!bearer) return null;

  try {
    const { data, error } = await supabaseAdmin.auth.getUser(bearer);
    if (error || !data?.user?.id) return null;
    return { userId: data.user.id, via: 'bearer', email: data.user.email ?? null };
  } catch {
    return null;
  }
}

export interface ApprovalCheck {
  ok: boolean;
  /** Present when ok: the row that authorised this call, so it can be spent afterwards. */
  actionId?: string;
  /** The message to return to the caller (and to the agent) when ok is false. */
  reason?: string;
}

/**
 * Does this caller have a live grant for this action?
 *
 * Reads the same `agent_events` rows the owner's approval inbox writes, so there is one source of
 * truth and no second place to forget to check.
 */
export async function findLiveApproval(
  supabaseAdmin: SupabaseClient,
  userId: string,
  actionType: ActionType
): Promise<ApprovalCheck> {
  const since = new Date(Date.now() - APPROVAL_MAX_AGE_MINUTES * 60_000).toISOString();
  try {
    const { data, error } = await supabaseAdmin
      .from('agent_events')
      .select('payload, created_at')
      .eq('user_id', userId)
      .eq('event_type', 'PENDING_ACTION_APPROVAL')
      .eq('status', 'approved')
      .eq('payload->>actionType', actionType)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1);
    if (error) return { ok: false, reason: `could not read approvals: ${error.message}` };
    const row = (data ?? [])[0];
    if (!row) {
      return {
        ok: false,
        reason:
          `This action (${actionType}) has not been approved. Nothing was done. ` +
          `Ask for approval first (ask with kind "approval" and action "${actionType}"), and it will ` +
          `appear in the owner's approval inbox.`,
      };
    }
    const actionId = typeof (row as any)?.payload?.actionId === 'string' ? (row as any).payload.actionId : undefined;
    return { ok: true, actionId };
  } catch (err: any) {
    return { ok: false, reason: `could not read approvals: ${err?.message || err}` };
  }
}

/**
 * The gate. Call it after resolving the caller and before doing anything that costs money or reaches a
 * customer.
 *
 * A cookie caller passes without an approval row, because the human is present and the click is the
 * consent. A Bearer caller must have one.
 */
export async function requireApprovalFor(
  supabaseAdmin: SupabaseClient,
  caller: ActionAuth,
  actionType: ActionType
): Promise<ApprovalCheck> {
  if (caller.via === 'cookie') return { ok: true };
  return findLiveApproval(supabaseAdmin, caller.userId, actionType);
}

/**
 * Spend the grant.
 *
 * An approval is a decision about ONE action; leaving it `approved` would let the same grant authorise
 * the same call on every later attempt, including in a loop. v2 learned this the expensive way.
 */
export async function consumeApproval(
  supabaseAdmin: SupabaseClient,
  userId: string,
  actionId: string | undefined
): Promise<void> {
  if (!actionId) return;
  try {
    await supabaseAdmin
      .from('agent_events')
      .update({ status: 'used', updated_at: new Date().toISOString() })
      .eq('user_id', userId)
      .eq('event_type', 'PENDING_ACTION_APPROVAL')
      .eq('payload->>actionId', actionId);
  } catch {
    /* losing the mark is better than failing a spend that already happened */
  }
}
