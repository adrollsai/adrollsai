/**
 * Proves the out-of-band approval loop against the real database — no model involved.
 *
 * WHY THIS IS SEPARATE FROM `verify:agent3`
 * -----------------------------------------
 * That suite is deliberately offline: no network, no database, no model, so it can run on every
 * commit in a second. This is the opposite — it needs a real Supabase, a real session and real rows,
 * because the thing being proved is a ROUND TRIP through storage:
 *
 *     the agent asks  →  a pending row lands in the owner's inbox
 *                     →  the owner approves (the existing UI/WhatsApp path does exactly this)
 *                     →  the NEXT TURN tells the agent it may proceed
 *
 * It also exists because the two fixtures that should exercise this both refused for *better*
 * reasons — one found the ad account unready, the other found no offer in the message. A model that
 * correctly declines to ask is good behaviour that proves nothing about the plumbing, so the plumbing
 * is tested directly.
 *
 *     node --env-file=.env.local .tmp-agent3-approvals.mjs --user=<uuid>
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
  const { supabaseApprovalStore } = await import('../lib/agent/review-gate');
  const { createSession } = await import('../lib/agent/harness/store');
  const { grantedApprovals } = await import('../lib/agent/engine/session');
  const { buildSystemPrompt } = await import('../lib/agent/engine/prompt');

  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

  const session = await createSession(db, userId, { title: 'verify:agent3 approvals' });
  if (!session) throw new Error('could not open a session');
  const sessionId = session.id;
  console.log(`\nsession ${sessionId.slice(0, 8)} for ${userId.slice(0, 8)}\n`);

  const marker = `agent3-verify-${Date.now().toString(36)}`;
  const summary = `${marker}: launch "Diwali" at Rs500/day on the test ad account`;

  console.log('── the agent asks ──');
  const store = supabaseApprovalStore(db, userId, sessionId);
  const recorded = await store.recordPending?.({
    actionType: 'ad_spend',
    tool: 'agent3_approval',
    toolInput: { summary, question: 'Launch the Diwali campaign at Rs500/day?' },
    title: summary.slice(0, 120),
    why: summary,
  });
  check('a pending approval row was created', Boolean(recorded?.actionId), recorded?.actionId || 'none');
  const actionId = recorded?.actionId || '';

  const { data: afterAsk } = await db
    .from('agent_events')
    .select('id, status, payload')
    .eq('user_id', userId)
    .eq('event_type', 'PENDING_ACTION_APPROVAL')
    .eq('payload->>actionId', actionId)
    .maybeSingle();
  check('it is stored as pending', afterAsk?.status === 'pending', `status=${afterAsk?.status}`);
  check('it is stamped with the session, so the grant can find its way back', (afterAsk?.payload as any)?.sessionId === sessionId, 'sessionId matches');

  // Before approval, the next turn must NOT see it.
  const before = await grantedApprovals(db, userId, sessionId);
  check('an unapproved action is not offered to the agent', !before.some((a) => a.includes(marker)), `${before.length} approved`);

  console.log('\n── the owner approves (same row the UI and WhatsApp path write) ──');
  const { error: approveErr } = await db
    .from('agent_events')
    .update({ status: 'approved', updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .eq('event_type', 'PENDING_ACTION_APPROVAL')
    .eq('payload->>actionId', actionId);
  check('the approval was written', !approveErr, approveErr?.message || 'ok');

  console.log('\n── the next turn is told ──');
  const after = await grantedApprovals(db, userId, sessionId);
  check('the granted action is offered to the agent', after.some((a) => a.includes(marker)), `${after.length} approved`);
  const prompt = buildSystemPrompt({ approvedActions: after });
  check('the prompt announces it under APPROVED', /## APPROVED/.test(prompt) && prompt.includes(marker), 'rendered');
  check('the prompt says an approval is spent once used', /ONE action/i.test(prompt), 'one-shot warning present');

  const otherSession = await createSession(db, userId, { title: 'verify:agent3 approvals isolation' });
  const leaked = await grantedApprovals(db, userId, otherSession!.id);
  check(
    'a grant does NOT leak into another conversation',
    !leaked.some((a) => a.includes(marker)),
    `${leaked.length} in the other session`
  );

  console.log('\n── cleanup ──');
  const { error: cleanErr } = await db
    .from('agent_events')
    .delete()
    .eq('user_id', userId)
    .eq('event_type', 'PENDING_ACTION_APPROVAL')
    .eq('payload->>actionId', actionId);
  check('the test row was removed', !cleanErr, cleanErr?.message || 'ok');
  if (otherSession) await db.from('harness_sessions').delete().eq('id', otherSession.id);
  await db.from('harness_sessions').delete().eq('id', sessionId);

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('approval verification failed:', e?.message || e);
  process.exit(1);
});

/** Marks this file as a MODULE.
 *
 * Without an import/export at top level TypeScript treats a .ts file as a GLOBAL script, so its
 * rgs, lag, check, passed and ailed land in the global scope and collide with the same
 * names in every other standalone script in this folder. esbuild bundles each file alone and never
 * noticed, which is exactly why the project-wide typecheck — the one with the 8 GB heap — is the
 * only place this shows up.
 */
export {};
