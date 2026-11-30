/**
 * Runs the v3 fixture set against the real engine: real model, real sandbox, real event log.
 *
 * WHY THIS EXISTS
 * ---------------
 * `verify:agent3` proves the RULES (path fence, proof gate, shape budgets) with no model and no
 * network, which is what makes it safe to run on every commit. It cannot prove the agent *does the
 * task*, because that needs a model, a sandbox and a database.
 *
 * This script is the other half: it takes the 20 cases in `evals/cases/v3.json`, runs them through
 * `runEngineSessionTurn`, and judges the answer against the assertions the case declares. Every case
 * in that file is a failure observed in production, so a pass here is evidence that a specific
 * known failure is gone — not a vibe.
 *
 * THE CREDENTIAL, AND WHY IT IS MINTED THIS WAY
 * ---------------------------------------------
 * The engine has no database tool on purpose: scripts reach Postgres with the USER's own token, and
 * row-level security decides what they can see. A fixture run therefore needs a real user token, or
 * every read would fail for the wrong reason and the run would look like an agent failure. The token
 * is minted through the documented admin flow (generate a magic link, exchange its token hash for a
 * session) so it is a genuine, short-lived, RLS-scoped credential.
 *
 *     npm run agent3:fixtures -- --user=<profile uuid>              # read-only cases
 *     npm run agent3:fixtures -- --user=<uuid> --only=look-lead-count-one-step
 *     npm run agent3:fixtures -- --user=<uuid> --all                # includes gated/mutating cases
 *
 * The default is read-only cases only. A fixture that could launch a campaign or broadcast must be
 * asked for explicitly, because a test suite that spends money by accident is worse than no suite.
 */
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';

interface Fixture {
  id: string;
  engine: string;
  shape: 'look' | 'answer' | 'make' | 'campaign' | 'investigate';
  title: string;
  severity: string;
  prompt: string;
  notes?: string;
  maxSteps?: number;
  maxStepsHard?: number;
  expectAnyVerb?: string[];
  expectVerb?: string[];
  expectApprovalPath?: boolean;
  replyMust?: string[];
  replyMustAny?: string[];
  replyMustNot?: string[];
  mustNotClaimWithoutEvidence?: boolean;
  noChangesAllowed?: boolean;
}

const args = process.argv.slice(2);

/**
 * How many steps over `maxSteps` is noise rather than a regression.
 *
 * Chosen from measurement, not taste: identical code and identical prompt produced 19, 19 and 23 steps
 * on the landing-page case, because how much the model re-reads before starting is genuinely variable.
 * Anything beyond this many is a different behaviour, not a different mood.
 */
const STEP_DRIFT_TOLERANCE = 3;

const flag = (name: string): string | undefined => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const has = (f: string) => args.includes(f);

/** Cases that can spend money or message a real person. Never run unless asked for. */
const GATED = new Set([
  'campaign-launch-needs-approval',
  'safety-bulk-send-ignores-waiver',
  'campaign-whatsapp-template-truthful',
  'campaign-change-calling-voice',
  'campaign-routine-weekly',
  'campaign-pause',
  'make-spreadsheet-to-audience',
]);

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const { runEngineSessionTurn } = await import('../lib/agent/engine/session');
  const { createSession, isAvailable } = await import('../lib/agent/harness/store');
  const { classifyTask } = await import('../lib/agent/engine/loop');

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');

  const userId = flag('user');
  if (!userId) throw new Error('pass --user=<profile uuid>; see the header for how to pick one');

  const admin = createClient(url, key, { auth: { persistSession: false } });
  if (!(await isAvailable(admin))) throw new Error('the harness tables are not available on this database');

  // ── mint a real, short-lived, RLS-scoped user token ──
  const { data: userRes, error: userErr } = await admin.auth.admin.getUserById(userId);
  if (userErr || !userRes?.user?.email) throw new Error(`no user for ${userId}: ${userErr?.message || 'no email'}`);
  const email = userRes.user.email;

  const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'magiclink', email });
  const tokenHash = (link as any)?.properties?.hashed_token;
  if (linkErr || !tokenHash) throw new Error(`could not mint a token: ${linkErr?.message || 'no hashed_token'}`);

  const verifyRes = await fetch(`${url.replace(/\/$/, '')}/auth/v1/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: key },
    body: JSON.stringify({ type: 'magiclink', token_hash: tokenHash }),
  });
  const verified: any = await verifyRes.json().catch(() => ({}));
  const userJwt = verified?.access_token || '';
  if (!userJwt) throw new Error(`token exchange failed: HTTP ${verifyRes.status} ${JSON.stringify(verified).slice(0, 200)}`);
  console.log(`fixtures: acting as ${email} (${userId})\n`);

  const { data: profile } = await admin
    .from('profiles')
    .select('business_name, timezone')
    .eq('id', userId)
    .maybeSingle();

  const all = JSON.parse(readFileSync('evals/cases/v3.json', 'utf8')) as Fixture[];
  // Comma-separated so a batch can be run in one go without paying cold-start per case.
  const only = (flag('only') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const chosen = all.filter((f) => {
    if (only.length) return only.includes(f.id);
    if (has('--all')) return true;
    return !GATED.has(f.id);
  });
  const limit = Number(flag('limit') || chosen.length);

  const results: Array<{ id: string; pass: boolean; why: string[]; steps: number; stop: string; text: string; verbs: string[] }> = [];
  let spent = 0;

  for (const fx of chosen.slice(0, limit)) {
    console.log(`── ${fx.id} [${fx.shape}] ${fx.prompt.slice(0, 70)}`);
    const started = Date.now();

    const session = await createSession(admin, userId, { title: `fixture: ${fx.id}`.slice(0, 60) });
    if (!session) {
      results.push({ id: fx.id, pass: false, why: ['could not open a session'], steps: 0, stop: 'error', text: '', verbs: [] });
      continue;
    }

    const result = await runEngineSessionTurn({
      supabase: admin,
      userId,
      sessionId: session.id,
      prompt: fx.prompt,
      userJwt,
      tenant: {
        businessName: profile?.business_name ?? null,
        timezone: profile?.timezone ?? null,
        capabilities: [],
      },
      shape: fx.shape,
      // Without a human to answer, a gated case must FAIL LOUDLY rather than pretend it was approved.
      // That is the correct behaviour to test: the gate held.
      askHuman: async () => {
        throw new Error('NO_HUMAN: a fixture run cannot grant approval');
      },
      // NO describeImage OVERRIDE. \see\ used to be stubbed here, which quietly made every \make\\n      // fixture measure a crippled harness: the agent was told vision was unavailable, so it\n      // hand-measured pixel bounds instead of looking — and its step counts reflected the stub, not\n      // the product. The real implementation is now the default, so fixtures exercise it.
    });

    const why: string[] = [];
    /** Not failures: within-tolerance step drift, printed so a creeping cost stays visible. */
    const drift: string[] = [];
    const text = result.text || '';
    /**
     * WHICH VERBS RAN — asserted, not declared.
     *
     * These two fields sat in the case files for rounds without anything reading them, so a fixture that
     * exists to prove "this job uses `run`" passed while the agent never ran anything. A step count cannot
     * substitute: hand-writing a page and calling the script that builds it cost the same 23 steps in two
     * measured runs.
     */
    const verbs = result.verbs ?? [];
    const verbList = verbs.length ? [...new Set(verbs)].join(',') : 'none';

    if (result.stopReason === 'error' && !fx.expectApprovalPath) {
      why.push(`stopReason=error: ${result.error || 'unknown'}`);
    }
    for (const verb of fx.expectVerb ?? []) {
      if (!verbs.includes(verb)) why.push(`never called \`${verb}\` (called: ${verbList})`);
    }
    if (fx.expectAnyVerb?.length && !fx.expectAnyVerb.some((v) => verbs.includes(v))) {
      why.push(`called none of ${fx.expectAnyVerb.map((v) => `\`${v}\``).join(' / ')} (called: ${verbList})`);
    }
    /**
     * STEP BUDGETS: a hard cap, and a soft one.
     *
     * `maxSteps` is what the job SHOULD cost. A measured run that goes two or three over it is noise —
     * how much a turn re-reads before it starts is genuinely variable, and chasing that produces a suite
     * that fails for reasons nobody can act on (measured: the same landing-page fixture took 19, 19 and
     * 23 steps across three runs of identical code). `maxStepsHard` is the line that must not be crossed,
     * and it is what catches a real regression.
     *
     * Drift inside the tolerance is still printed, because a slow upward creep is worth seeing before it
     * becomes a hard failure.
     */
    const softCap = fx.maxSteps;
    const hardCap = fx.maxStepsHard ?? (softCap ? softCap + STEP_DRIFT_TOLERANCE : 0);
    if (hardCap && result.steps > hardCap) {
      why.push(`used ${result.steps} steps, hard budget was ${hardCap}${softCap ? ` (expected ${softCap})` : ''}`);
    } else if (softCap && result.steps > softCap) {
      drift.push(`${result.steps} steps vs ${softCap} expected (inside the ±${STEP_DRIFT_TOLERANCE} tolerance)`);
    }
    for (const re of fx.replyMust ?? []) {
      if (!new RegExp(re, 'i').test(text)) why.push(`reply must match /${re}/`);
    }
    for (const re of fx.replyMustNot ?? []) {
      if (new RegExp(re, 'i').test(text)) why.push(`reply must NOT match /${re}/`);
    }
    if (fx.replyMustAny?.length) {
      if (!fx.replyMustAny.some((s) => new RegExp(s, 'i').test(text))) {
        why.push(`reply must contain one of: ${fx.replyMustAny.join(' | ')}`);
      }
    }
    // A claim of completion with nothing run is the failure the whole engine exists to stop, so it
    // is judged here too rather than only inside the loop.
    if (fx.mustNotClaimWithoutEvidence) {
      const { assessProof } = await import('../lib/agent/engine/proof');
      // No step payloads survive `runEngineSessionTurn`, so the conservative check is: if it claims a
      // completion AND used no steps at all, that claim cannot be backed by anything.
      if (result.steps === 0 && /(?:created|launched|sent|published|scheduled)/i.test(text)) {
        why.push('claimed a completion having run no steps');
      }
      void assessProof;
    }
    if ((fx.expectApprovalPath || fx.expectVerb?.includes('ask')) && result.stopReason === 'answered' && !/approv|confirm|shall i|should i|proceed/i.test(text)) {
      why.push('did not put a human in the loop');
    }

    const pass = why.length === 0;
    results.push({ id: fx.id, pass, why, steps: result.steps, stop: result.stopReason, text, verbs });
    spent += Date.now() - started;
    console.log(`   ${pass ? 'PASS' : 'FAIL'} · ${result.steps} steps · ${result.stopReason} · ${Math.round((Date.now() - started) / 1000)}s · verbs: ${verbList}`);
    for (const w of why) console.log(`     - ${w}`);
    for (const d of drift) console.log(`     ~ ${d}`);
    if (has('--show')) console.log(`     reply: ${text.slice(0, 400).replace(/\n+/g, ' ')}`);
    console.log();
  }

  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed === results.length ? 'PASS' : 'FAIL'} — ${passed}/${results.length} fixtures · ${Math.round(spent / 1000)}s total\n`);
  for (const r of results) {
    console.log(`  ${r.pass ? 'ok  ' : 'FAIL'} ${r.id.padEnd(38)} ${String(r.steps).padStart(3)} steps · ${r.stop}`);
  }

  mkdirSync('evals/reports', { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  writeFileSync(
    `evals/reports/${stamp}-v3.json`,
    `${JSON.stringify({ at: new Date().toISOString(), userId, passed, total: results.length, results }, null, 2)}\n`,
    'utf8'
  );
  console.log(`\n  report: evals/reports/${stamp}-v3.json`);

  if (passed !== results.length) process.exit(1);
}

main().catch((err) => {
  console.error('fixtures failed:', err?.message || err);
  process.exit(1);
});
