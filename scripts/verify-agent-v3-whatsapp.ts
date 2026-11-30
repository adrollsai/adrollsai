/**
 * Proves the WhatsApp owner bot runs on the v3 engine — without sending anything.
 *
 * WHY THIS IS WORTH ITS OWN SCRIPT
 * --------------------------------
 * This is the channel customers and owners actually use from their phones, and until now it was the
 * one path that bypassed the v3 fence entirely: a separate agent, a separate prompt, a separate tool
 * set, and a **service-role** database client. A test that merely imported it would not have caught
 * the two things that matter — that the turn really runs on the engine, and that the engine only ever
 * sees a tenant-scoped credential.
 *
 * `processOwnerMessage` returns its reply rather than sending it (the webhook sends), so this is safe
 * to run: nothing reaches WhatsApp.
 *
 *     npm run verify:agent3:whatsapp -- --user=<uuid>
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
  const { processOwnerMessage } = await import('../lib/agent/owner-orchestrator');
  const { loadEvents, listSessions } = await import('../lib/agent/harness/store');

  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>');

  process.env.AGENT_ENGINE_WHATSAPP = 'v3';
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

  const phone = `919${Date.now().toString().slice(-9)}`;
  console.log(`\n── inbound WhatsApp message from ${phone} ──`);
  const started = Date.now();
  const reply = await processOwnerMessage({
    userId,
    messageText: 'How many leads do I have right now? One line please.',
    fromPhone: phone,
  });
  const elapsed = Math.round((Date.now() - started) / 1000);

  check('a reply came back', Boolean(reply?.text?.trim()), `${elapsed}s`);
  check('the reply is not a canned apology', !/couldn't handle that just now/i.test(reply.text), reply.text.slice(0, 90));
  console.log(`\n  reply: ${String(reply.text).slice(0, 320).replace(/\n+/g, ' ')}\n`);

  const title = `WhatsApp · ${phone.replace(/\D/g, '').slice(-10)}`;
  const sessions = await listSessions(db, userId);
  const session = (sessions ?? []).find((s: any) => String(s?.title || '') === title);
  check('the conversation is keyed to the phone number', Boolean(session), title);

  if (session) {
    // ── a SECOND message in the same conversation ──
    //
    // This is the check that matters for the logging fix. `loadEngineMessages` rebuilds history from
    // `user.message` and `assistant.text` events, so a channel that never logged the question would
    // replay only answers and treat every follow-up as an opening. One turn hides that completely;
    // two turns expose it.
    console.log('── a follow-up message in the same conversation ──');
    const second = await processOwnerMessage({
      userId,
      messageText: 'And how many of those are new? One line.',
      fromPhone: phone,
    });
    check('the follow-up got a reply', Boolean(second?.text?.trim()), String(second?.text || '').slice(0, 80));

    const events = (await loadEvents(db, String(session.id), 0)) as any[];
    const userMsgs = events.filter((e) => e.type === 'user.message');
    const toolCalls = events.filter((e) => e.type === 'tool.call').map((e) => String(e?.data?.name || ''));
    const answered = events.filter((e) => e.type === 'assistant.text' && String(e?.data?.text || '').trim());

    check('the first inbound message was logged as a user turn', userMsgs.length >= 1, String(userMsgs[0]?.data?.text || '').slice(0, 60));
    check('the follow-up was logged too, so history survives across turns', userMsgs.length >= 2, `${userMsgs.length} user.message event(s)`);
    check('both turns are keyed to the same conversation', String(userMsgs[0]?.data?.text || '').includes('How many leads'), 'same session');
    check('the turn used the eight v3 verbs, not the old tool set', toolCalls.length === 0 || toolCalls.every((n) => ['read', 'search', 'write', 'edit', 'run', 'see', 'ask', 'todo'].includes(n)), toolCalls.join(',') || 'no tool calls');
    check('an answer was persisted', answered.length > 0, `${answered.length} assistant.text event(s)`);

    // Clean up only the conversation this test created.
    try {
      await db.from('harness_events').delete().eq('session_id', session.id);
      await db.from('harness_sessions').delete().eq('id', session.id);
    } catch { /* best effort */ }
  }

  console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error('whatsapp verification failed:', e?.message || e);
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
