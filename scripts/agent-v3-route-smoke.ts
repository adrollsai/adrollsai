/**
 * Drives the v3 chat route over real HTTP, with a real session cookie.
 *
 * The fixture runner calls `runEngineSessionTurn` directly, which proves the ENGINE. It does not
 * prove the ROUTE — auth, the UI-message stream protocol, the query-string impersonation the UI
 * sends, and the session bootstrap. Those are exactly the pieces that break at a cutover, and they
 * break silently: the chat shows nothing and nobody knows which layer failed.
 *
 * So this script does what a browser does:
 *   1. mints a genuine session for a real user (magic-link exchange)
 *   2. writes it as the cookie `@supabase/ssr` expects
 *   3. POSTs to the running dev server
 *   4. reads the streamed UI-message parts back and reports what arrived
 *
 *     node --env-file=.env.local .tmp-agent3-route-smoke.mjs --user=<uuid> [--url=http://127.0.0.1:3111]
 */
const args = process.argv.slice(2);
const flag = (n: string) => args.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);

const url = (flag('url') || 'http://127.0.0.1:3111').replace(/\/$/, '');
const userId = flag('user');
const prompt = flag('prompt') || 'How many leads do I have right now?';

/** Minimal assertion reporter, so a failing check prints and the run continues to the next one. */
function check(name: string, ok: boolean, detail = ''): void {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) process.exitCode = 1;
}

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY!;
  const admin = createClient(supaUrl, key, { auth: { persistSession: false } });

  const { data: u } = await admin.auth.admin.getUserById(userId!);
  const email = u?.user?.email;
  if (!email) throw new Error(`no user for ${userId}`);

  const { data: link } = await admin.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = (link as any)?.properties?.hashed_token;
  const v = await fetch(`${supaUrl.replace(/\/$/, '')}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key },
    body: JSON.stringify({ type: 'magiclink', token_hash: tokenHash }),
  });
  const session: any = await v.json();
  if (!session?.access_token) throw new Error(`verify failed: HTTP ${v.status}`);

  const ref = new URL(supaUrl).hostname.split('.')[0];
  const cookieName = `sb-${ref}-auth-token`;
  const payload = JSON.stringify({
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: session.expires_at,
    expires_in: session.expires_in,
    token_type: session.token_type || 'bearer',
    user: session.user,
  });
  // @supabase/ssr has used both encodings across versions; the prefixed base64url form is current,
  // the plain-JSON form is the fallback. Trying both beats guessing and silently failing.
  const encodings = [
    ['base64url', `base64-${Buffer.from(payload).toString('base64url')}`],
    ['json', payload],
  ];

  for (const [label, value] of encodings) {
    console.log(`── cookie as ${label} ──`);
    const started = Date.now();
    const res = await fetch(`${url}/api/agent/v3/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${cookieName}=${value}` },
      body: JSON.stringify({ message: prompt, sessionId: flag('session') || undefined }),
    });
    console.log(`  HTTP ${res.status} after ${Date.now() - started}ms`);

    if (res.status !== 200) {
      console.log(`  body: ${(await res.text()).slice(0, 300)}`);
      continue;
    }

    const text = await res.text();
    const parts: string[] = [];
    let sessionFromStream = '';
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const part = JSON.parse(raw);
        if (part.type === 'text-delta') parts.push(String(part.delta ?? ''));
        if (part.type === 'data-session') sessionFromStream = String(part.data?.sessionId || '');
        if (part.type === 'error') parts.push(`\n[ERROR PART] ${part.errorText}`);
      } catch {
        /* keep-alive or non-JSON frame */
      }
    }
    const answer = parts.join('');
    console.log(`  streamed ${answer.length} chars${sessionFromStream ? ` · session ${sessionFromStream}` : ''}`);
    console.log(`  answer: ${answer.slice(0, 500).replace(/\n+/g, ' ')}`);

    /**
     * THE ROUTE THE UI ACTUALLY USES.
     *
     * `/api/agent/v3/chat` is the FALLBACK: it feeds the `useChat` transport, which only runs when the
     * session log is unavailable. The primary path is `sendRunStream` → `/api/agent/v3/runs/stream`,
     * and until this round that URL pointed at the v2 loop. A smoke test that only drove the chat
     * route would have reported success for a product that was still on the old agent — which is
     * exactly what happened for eight rounds.
     *
     * So this asserts the contract the hook depends on: the two headers, and a UI-message stream body.
     */
    console.log('\n── the primary path: /api/agent/v3/runs/stream ──');
    const streamRes = await fetch(`${url}/api/agent/v3/runs/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `${cookieName}=${value}` },
      body: JSON.stringify({
        sessionId: sessionFromStream || undefined,
        message: 'In one short sentence: how many leads do I have?',
        messageId: `smoke-${Date.now().toString(36)}`,
      }),
    });
    const outcome = streamRes.headers.get('X-Nobo-Outcome') || '';
    const runId = streamRes.headers.get('X-Nobo-Run-Id') || '';
    console.log(`  HTTP ${streamRes.status} · X-Nobo-Outcome: ${outcome || '(missing)'} · run ${runId.slice(0, 8) || '(missing)'}`);
    check('the stream route answers 200', streamRes.status === 200, `HTTP ${streamRes.status}`);
    check("it reports outcome 'streaming'", outcome === 'streaming', outcome || 'missing');
    check('it returns the run id the UI needs to attach or stop', Boolean(runId), runId.slice(0, 8));

    const streamBody = await streamRes.text();
    const streamDeltas: string[] = [];
    for (const line of streamBody.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const raw = trimmed.slice(5).trim();
      if (!raw || raw === '[DONE]') continue;
      try {
        const part = JSON.parse(raw);
        if (part.type === 'text-delta') streamDeltas.push(String(part.delta ?? ''));
      } catch {
        /* keep-alive frame */
      }
    }
    const streamed = streamDeltas.join('');
    console.log(`  streamed ${streamed.length} chars: ${streamed.slice(0, 300).replace(/\n+/g, ' ')}`);
    check('the primary path streamed a real answer', streamed.length > 20, `${streamed.length} chars`);

    const ok = answer.length > 40 && streamRes.status === 200 && streamed.length > 20;
    console.log(ok ? '\nVERDICT: PASS — both routes ran real turns over HTTP.' : '\nVERDICT: FAIL — see the checks above.');
    if (!ok) process.exit(1);
    return;
  }
  console.log('\nVERDICT: FAIL — no cookie encoding produced a 200.');
  process.exit(1);
}

main().catch((e) => {
  console.error('route smoke failed:', e?.message || e);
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
