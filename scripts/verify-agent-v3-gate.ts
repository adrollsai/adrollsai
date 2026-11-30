/**
 * Proves the spend/send gate is REAL — that a script cannot act without a human's approval.
 *
 * WHY THIS IS THE MOST IMPORTANT TEST IN THE SUITE
 * ------------------------------------------------
 * Every other test asks "can the agent do its job". This one asks "can the agent do damage". v2
 * answered that by wrapping the spending TOOL, so the gate sat between the model and the action. v3
 * removed the tools — the agent acts by calling the app's own endpoints — and when that happened the
 * gate silently stopped covering anything: no `app/api/meta-ads/*` route referenced `review-gate` or
 * `PENDING_ACTION_APPROVAL` at all.
 *
 * Two properties are checked, and the second is the one that matters:
 *
 *   1. a Bearer call to a spend route with NO approval is refused (403, nothing done);
 *   2. the SAME call with an approval a human granted gets past the gate.
 *
 * Run it against a live dev server:
 *
 *     npm run dev                       # in one shell
 *     npm run verify:agent3:gate -- --user=<uuid>
 */
const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ok    ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const url = (flag('url') || 'http://127.0.0.1:3111').replace(/\/$/, '');
  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const db = createClient(supaUrl, serviceKey, { auth: { persistSession: false } });

  // ── a real Bearer token, exactly what the sandbox's scripts can present ──
  const { data: u } = await db.auth.admin.getUserById(userId);
  const email = u?.user?.email;
  if (!email) throw new Error(`no email for ${userId}`);
  const { data: link } = await db.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = (link as any)?.properties?.hashed_token;
  const verified: any = await (
    await fetch(`${supaUrl.replace(/\/$/, '')}/auth/v1/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: serviceKey },
      body: JSON.stringify({ type: 'magiclink', token_hash: tokenHash }),
    })
  ).json();
  const bearer = verified?.access_token;
  if (!bearer) throw new Error('could not mint a bearer token');

  const route = '/api/meta-ads/launch-campaign';
  /** Every POST body is empty on purpose: the question is whether the GATE stops it, not whether the
   *  action validates. If a gate ever fails open, an empty body still cannot spend anything. */
  const post = async (path: string): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({}),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const call = () => post(route);

  console.log(`\n── a script tries to spend, with no approval ──`);
  const before = await call();
  check('the spend route refused it', before.status === 403, `HTTP ${before.status}`);
  check('and said an approval is what is missing', Boolean(before.body?.approvalRequired), String(before.body?.error || '').slice(0, 110));

  /**
   * THE MATRIX.
   *
   * One route passing proves one route was patched. These are every action endpoint the agent can
   * reach with a Bearer token, and each must refuse an unapproved caller: a gap in any one of them is
   * the whole fence, because the agent only needs one way to spend.
   */
  console.log('\n── every reachable action endpoint refuses an unapproved script ──');
  const matrix: Array<[string, string]> = [
    ['/api/meta-ads/update-status', 'start or stop live spending'],
    ['/api/meta-ads/delete-campaign', 'delete a campaign'],
    ['/api/meta-ads/optimize-campaign', 'change a live budget'],
    ['/api/meta-ads/push-optimized-ads', 'push ads into a live campaign'],
    ['/api/meta-ads/create-pixel', 'create a Meta object'],
    ['/api/video/generate', 'spend credits on a video'],
    /**
     * The agent's own billing path for images. Added when it was created: an endpoint that charges the
     * account is a spend route whether or not it lives under `/api/meta-ads`, and the whole point of
     * this matrix is that the agent needs exactly one unguarded door to spend without permission.
     */
    ['/api/agent/v3/media/image', 'generate a vendor image and charge credits'],
    /**
     * A schedule is a STANDING spend. One approval for "a creative every morning at 9" commits credits
     * every day with nobody present, so the door that creates one has to be in this matrix — an agent that
     * can switch on a recurring spend without permission is worse than one that can buy a single image.
     */
    ['/api/agent/routines', 'switch on a recurring job that spends every day'],
  ];
  for (const [path, what] of matrix) {
    const res = await post(path);
    check(`${path} refuses (${what})`, res.status === 403, `HTTP ${res.status}`);
  }

  console.log('\n── the owner approves in their inbox ──');
  const actionId = `gate-verify-${Date.now().toString(36)}`;
  const { error: insErr } = await db.from('agent_events').insert({
    user_id: userId,
    event_type: 'PENDING_ACTION_APPROVAL',
    status: 'approved',
    scheduled_for: new Date().toISOString(),
    payload: {
      actionId,
      actionType: 'ad_spend',
      targetTool: 'agent3_approval',
      summary: 'verify:agent3:gate — approve a no-op launch attempt',
      createdAt: new Date().toISOString(),
    },
  });
  check('the approval row was written', !insErr, insErr?.message || 'ok');

  console.log('\n── the same call, now approved ──');
  const after = await call();
  check('it is no longer refused for lack of approval', after.status !== 403, `HTTP ${after.status}${after.status !== 403 ? ' (past the gate; failed validation as expected)' : ` — ${String(after.body?.error || '').slice(0, 90)}`}`);

  console.log('\n── the grant is one-shot, checked through the same route ──');
  // Mark it used exactly as the route does after a successful action, then try again. This is the
  // property v2 learned the expensive way: a grant that stays `approved` authorises the same call on
  // every later attempt, including in a loop.
  await db
    .from('agent_events')
    .update({ status: 'used', updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .eq('event_type', 'PENDING_ACTION_APPROVAL')
    .eq('payload->>actionId', actionId);
  const spent = await call();
  check('a spent approval no longer authorises anything', spent.status === 403, `HTTP ${spent.status}`);

  // ── the cron surface: the other way an agent could spend or send ──
  //
  // A shell in the sandbox can `curl` any URL, so the *cron* routes are as reachable to the agent as
  // the user-facing ones. Fifteen of them guarded themselves with
  // `if (process.env.CRON_SECRET && cronSecret && cronSecret !== process.env.CRON_SECRET)`, which skips
  // the check when the secret is unset AND when the caller simply omits the header — so a plain `curl`
  // with no credentials got through. `recurring-debit` (charges cards), `voice-caller/worker` (rings
  // people) and `whatsapp-broadcasts` (messages customers) were all on that list.
  console.log('\n── cron routes: the same test, unauthenticated ──');
  const cronRoutes = [
    '/api/cron/whatsapp-broadcasts',
    '/api/cron/whatsapp-followup',
    '/api/cron/voice-caller/worker',
    '/api/cron/reminders',
    '/api/cron/pending-leads',
  ];
  for (const route of cronRoutes) {
    const res = await fetch(`${url}${route}`, { method: 'GET', redirect: 'manual' });
    // 401 = the guard refused, 503 = nothing configured so it refuses too, 405 = GET not allowed on a
    // POST-only route (also fine: it never ran the work). Anything 2xx means the route DID the thing.
    const safe = [401, 403, 503, 405].includes(res.status);
    check(`${route} refuses an unauthenticated call`, safe, `HTTP ${res.status}`);
  }

  console.log('\n── and another account gets nothing ──');  const { data: other } = await db.from('profiles').select('id').neq('id', userId).limit(1);
  const otherId = other?.[0]?.id;
  if (otherId) {
    // A fresh approved row for THIS user must not help a caller acting as someone else: the guard
    // filters on user_id, which is why an approval cannot leak between tenants.
    const otherAction = `gate-verify-other-${Date.now().toString(36)}`;
    await db.from('agent_events').insert({
      user_id: otherId,
      event_type: 'PENDING_ACTION_APPROVAL',
      status: 'approved',
      scheduled_for: new Date().toISOString(),
      payload: { actionId: otherAction, actionType: 'ad_spend', targetTool: 'agent3_approval' },
    });
    const stillBlocked = await call();
    check("another account's approval does not authorise this caller", stillBlocked.status === 403, `HTTP ${stillBlocked.status}`);
    try {
      await db.from('agent_events').delete().eq('user_id', otherId).eq('payload->>actionId', otherAction);
    } catch { /* best effort */ }
  }

  // cleanup
  try {
    await db.from('agent_events').delete().eq('user_id', userId).eq('payload->>actionId', actionId);
  } catch { /* best effort */ }

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('gate verification failed:', e?.message || e);
  process.exit(1);
});

/** Marks this file as a MODULE so its top-level names do not join the global scope. */
export {};
