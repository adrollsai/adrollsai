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
  /**
   * True when the request carried BOTH a Bearer token and the browser's own Supabase session
   * cookie for the same user. Recorded so a refusal can say what it saw.
   */
  browserSessionPresent?: boolean;
}

/**
 * Does this request carry the browser's own Supabase session cookie, for this user?
 *
 * WHY THIS EXISTS — THE BUG IT FIXES (reported 2 Dec 2026)
 * --------------------------------------------------------
 * The dashboard's Creation tab used `authFetch`, which attaches
 * `Authorization: Bearer <session access token>` to every call. So a human clicking
 * "Approve Voiceover & Generate" arrived as `via: 'bearer'` and the video generator refused them
 * with *"This action (create_asset) has not been approved"* — the owner being asked to approve
 * their own button press, with no way to do it. Every gated surface the UI reaches through that
 * helper had the same defect.
 *
 * The reason the bearer is present at all is that the same helper serves the native client, which
 * has no cookie jar. The reason it is fatal here is the rule added on 2 Dec: "the presence of a
 * token decides first… Only a request carrying no token at all can be a session." That rule is
 * right about a token on its own, and wrong about a token that arrives WITH the cookie jar.
 *
 * `utils/supabase/server.ts` states the invariant this restores: *"With no Bearer header — every
 * browser request — this behaves exactly as before. That is the important property: the web app
 * cannot be affected by this change."* The web app then went and sent one.
 *
 * HOW THE TWO ARE TOLD APART
 * A browser sends `sb-<projectRef>-auth-token` alongside the token, because the client is
 * `createBrowserClient` (utils/supabase/client.ts) and @supabase/ssr keeps the session in cookies.
 * The agent sandbox holds a minted token and no cookie jar (`mintScopedToken` uses the magic-link
 * flow precisely so its token is indistinguishable from a real login — so the token can never be
 * the discriminator). The cookie is therefore the only honest signal available, and it is checked
 * here against the token's own user id rather than merely for its presence: a cookie that does not
 * decode to the same user as the token, or that cannot be decoded at all, is NOT treated as a
 * browser session.
 *
 * RESIDUAL RISK, STATED PLAINLY: this is a raised bar, not a cryptographic proof. Code that
 * already holds the user's token could hand-craft a matching `sb-…-auth-token` cookie blob. The
 * durable fix is a separate identity for the agent (its own user row / token audience) so a token
 * is self-describing; that is a schema change, not a header check, and it is not in this diff.
 */
export function hasBrowserSessionCookie(cookieHeader: string | null | undefined, userId: string): boolean {
  const raw = String(cookieHeader || '');
  if (!raw || !userId) return false;

  // @supabase/ssr stores the session under `sb-<ref>-auth-token`, chunked as `…-auth-token.0`, `.1`.
  const matches = raw.match(/(?:^|;\s*)sb-[A-Za-z0-9_-]+-auth-token(?:\.\d+)?=([^;]*)/g);
  if (!matches || matches.length === 0) return false;

  for (const pair of matches) {
    const value = decodeURIComponent(pair.slice(pair.indexOf('=') + 1)).trim();
    if (!value) continue;

    // Format is `base64-<base64url(JSON session)>`. Anything else is not a session we understand,
    // and an unparseable cookie must fail closed rather than be assumed to be a browser.
    if (!value.startsWith('base64-')) continue;
    try {
      const json = Buffer.from(value.slice('base64-'.length), 'base64url').toString('utf8');
      // A chunked cookie holds a fragment, not whole JSON — only a complete blob can be trusted.
      const parsed = JSON.parse(json);
      const sessionUser = parsed?.user?.id || parsed?.user_id || null;
      if (sessionUser && String(sessionUser) === String(userId)) return true;
    } catch {
      /* a partial chunk or a rotated format: not evidence of a browser session */
    }
  }
  return false;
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
  /**
   * THE CREDENTIAL IS THE SIGNAL, NOT THE CLIENT'S ANSWER.
   *
   * This used to ask the cookie client first. That was correct while `utils/supabase/server.ts`
   * ignored an Authorization header — a cookieless caller simply got no user and fell through.
   * That file now answers `auth.getUser()` from an incoming Bearer token (the fix that stops the
   * native app 401ing on 97 routes), which is right for READS and silently fatal for SPEND:
   * every token caller started arriving here as `via: 'cookie'`, and `requireApprovalFor` waves
   * cookie callers through because "the human clicked Launch".
   *
   * Measured 2 Dec on a local server: `POST /api/meta-ads/launch-campaign` with a Bearer token
   * and no approval row got past the gate and failed later on creative validation. The spend
   * gate had become a no-op while still looking present in the code.
   *
   * So the presence of a token decides first. A token is not a human at a browser, whatever
   * client happens to accept it. Only a request carrying no token at all can be a session, and
   * the token is verified with the admin client so a forged or expired one yields null (401)
   * exactly as before.
   */
  const header = request.headers.get('authorization') || '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';

  if (bearer) {
    try {
      const { data, error } = await supabaseAdmin.auth.getUser(bearer);
      if (error || !data?.user?.id) return null;
      const userId = data.user.id;

      /**
       * APPROVALS ARE FOR THE AGENT. A HUMAN AT A BROWSER IS NEVER ASKED.
       *
       * The bearer above may be the browser's own session token, because the dashboard's fetch
       * helper attaches one for the native client's sake. If the same request also carries the
       * browser's Supabase session cookie for this user, a human is present and `via` is 'cookie'
       * — which `requireApprovalFor` waves straight through. Without that cookie the caller is a
       * script, and only a script needs an approval row.
       */
      const browserSessionPresent = hasBrowserSessionCookie(request.headers.get('cookie'), userId);
      return {
        userId,
        via: browserSessionPresent ? 'cookie' : 'bearer',
        email: data.user.email ?? null,
        browserSessionPresent,
      };
    } catch {
      return null;
    }
  }

  // No token: a browser session. Same client the routes already use.
  try {
    const { createClient } = await import('@/utils/supabase/server');
    const cookieSupabase = await createClient();
    const {
      data: { user },
    } = await cookieSupabase.auth.getUser();
    if (user) return { userId: user.id, via: 'cookie', email: user.email ?? null, browserSessionPresent: true };
  } catch {
    /* no cookie context — anonymous */
  }

  return null;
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
  // A human in the UI is the approval. Only the agent — a token with no browser behind it — has
  // to ask.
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

/**
 * THE HOLE THIS CLOSES, STATED PLAINLY.
 *
 * Everything above gates an HTTP route. But the agent does not only use HTTP: the prompt tells it to
 * IMPORT the app's own modules and call them, and an imported module runs OUTSIDE the request pipeline,
 * where every route-level gate evaporates. Measured: of 304 route handlers, 11 call the approval guard.
 * A sandbox script calling `createAudienceBroadcast` or `launchCampaignAsAgent` directly therefore
 * bypassed the whole mechanism, not by finding a flaw in it but by walking around it.
 *
 * THE SIGNAL IS THE CREDENTIAL WE ALREADY CHOSE NOT TO GIVE IT.
 *
 * The sandbox holds the tenant's scoped token and NOT `SUPABASE_SERVICE_ROLE_KEY` — that is the fence
 * the whole engine is built on. So the service key is also the honest answer to "is this code part of
 * the app, or is it a script the model wrote?". Inside a route, a cron, or any of our own server code,
 * the key is present. In a sandbox script it is not, and cannot be.
 *
 *   service key present   → we ARE the app. Route-level gates apply exactly as they did before.
 *   service key absent    → this is a script. A spend or a send needs a human's approval row, or it
 *                           throws.
 *
 * Deliberate consequence: the import path is NOT the way to spend money. The error says so and names the
 * route to use instead. That is the right shape — a script cannot present a human's consent, and we
 * should not pretend otherwise by letting it through when the approvals table happens to be readable.
 */
export class ApprovalRequired extends Error {
  constructor(
    readonly actionType: ActionType,
    message: string,
  ) {
    super(message);
    this.name = 'ApprovalRequired';
  }
}

/** Is this code part of the app, or a script running with only a tenant token? */
export function runningInsideTheApp(): boolean {
  return Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/**
 * Call this immediately before anything that spends money or reaches a real customer.
 *
 * `what` is a short human phrase ("send a broadcast to 412 leads") — it goes into the refusal so the
 * agent can tell the owner what it wanted to do and what it needs.
 */
export async function guardAgentSpend(input: {
  supabaseAdmin: SupabaseClient;
  userId: string;
  actionType: ActionType;
  what: string;
}): Promise<void> {
  if (runningInsideTheApp()) return;

  const check = await findLiveApproval(input.supabaseAdmin, input.userId, input.actionType);
  if (!check.ok) {
    throw new ApprovalRequired(
      input.actionType,
      `Refused: ${input.what} needs the owner's approval and there is not a live one for ` +
        `${input.actionType}. Nothing was done, and nothing was charged. ` +
        `Ask for it first (the ask verb with an approval for "${input.actionType}"), then use the app's ` +
        `own endpoint for the action rather than calling this module directly — a script cannot carry a ` +
        `human's consent.`,
    );
  }
  await consumeApproval(input.supabaseAdmin, input.userId, check.actionId);
}
