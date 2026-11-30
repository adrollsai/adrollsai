/**
 * Proves the v3 engine's rules before a model ever sees them.
 *
 * Everything checked here is pure: path policy, command policy, redaction, shape classification and
 * the proof gate. No network, no E2B, no model call, no database. That is deliberate — the rules that
 * decide whether the agent can be trusted must be verifiable in a second, on every commit, by anyone.
 *
 * The last check is the one that matters most: the prompt budget. v2's prompt was 78,305 characters
 * and grew every time something went wrong, because adding a paragraph felt like fixing it. A hard
 * ceiling here means the next person has to delete something to add something.
 */
import { createVerbs, VERB_NAMES } from '../lib/agent/engine/verbs';
import { readFileSync } from 'node:fs';
import {
  CommandRefused,
  PathDenied,
  ReadLedger,
  assertCommandAllowed,
  redactSecrets,
  resolveDir,
  resolveRead,
  resolveWrite,
  WORKSPACE,
} from '../lib/agent/engine/workspace';
import { assessProof, claimsCompletion } from '../lib/agent/engine/proof';
import { RUNAWAY_STEP_CEILING, SHAPE_BUDGETS, classifyTask, deadlineNudge, describeTurn, midTurnNudge, wanderNudge } from '../lib/agent/engine/loop';
import { buildSystemPrompt } from '../lib/agent/engine/prompt';

let passed = 0;
let failed = 0;
const failures: string[] = [];

function check(name: string, fn: () => boolean | string): void {
  try {
    const res = fn();
    if (res === true) {
      passed++;
      console.log(`  ok    ${name}`);
    } else {
      failed++;
      failures.push(`${name}: ${res}`);
      console.log(`  FAIL  ${name} — ${res}`);
    }
  } catch (err: any) {
    failed++;
    failures.push(`${name}: threw ${err?.message}`);
    console.log(`  FAIL  ${name} — threw ${err?.message}`);
  }
}

function denies(name: string, fn: () => unknown): void {
  check(name, () => {
    try {
      fn();
      return 'expected a refusal, but it was allowed';
    } catch (err: any) {
      if (err instanceof PathDenied || err instanceof CommandRefused) return true;
      return `expected PathDenied/CommandRefused, got ${err?.name}: ${err?.message}`;
    }
  });
}

function allows(name: string, fn: () => unknown): void {
  check(name, () => {
    try {
      fn();
      return true;
    } catch (err: any) {
      return `expected allowed, got ${err?.name}: ${err?.message}`;
    }
  });
}

console.log('\n── the eight verbs ──');
check('exactly eight verbs are exposed', () => {
  const n = VERB_NAMES.length;
  return n === 8 ? true : `expected 8, got ${n} (${VERB_NAMES.join(', ')})`;
});
check('the verb list is the one in the design', () => {
  const want = ['read', 'search', 'write', 'edit', 'run', 'see', 'ask', 'todo'];
  const got = [...VERB_NAMES].sort();
  return JSON.stringify(got) === JSON.stringify([...want].sort()) ? true : `got ${got.join(',')}`;
});
check('createVerbs returns exactly those and nothing else', () => {
  const tools = createVerbs({
    executor: {
      readFile: async () => '',
      writeFile: async () => {},
      listDir: async () => [],
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    },
  });
  const keys = Object.keys(tools).sort();
  return JSON.stringify(keys) === JSON.stringify([...VERB_NAMES].sort()) ? true : `got ${keys.join(',')}`;
});

console.log('\n── the fence: reads ──');
allows('reads the repo', () => resolveRead('repo/lib/agent/tools/ads.ts'));
allows('reads the map', () => resolveRead('map/lib.md'));
allows('reads its own scratch', () => resolveRead('scratch/try.ts'));
denies('refuses path traversal', () => resolveRead('repo/../../../etc/passwd'));
denies('refuses an absolute path outside the workspace', () => resolveRead('/etc/shadow'));
denies('refuses .env', () => resolveRead('repo/.env.local'));
denies('refuses a nested .env', () => resolveRead('repo/apps/web/.env.production'));
denies('refuses /proc/self/environ', () => resolveRead('/proc/self/environ'));
denies('refuses a service-account key', () => resolveRead('repo/firebase-service-account.json'));
denies('refuses ssh keys', () => resolveRead('repo/.ssh/id_rsa'));
check('a relative read lands in scratch', () => {
  const r = resolveRead('notes.md');
  return r.abs === `${WORKSPACE.scratch}/notes.md` ? true : `got ${r.abs}`;
});

/**
 * THE VIRTUAL ROOT, PINNED EXACTLY.
 *
 * `repo/...` used to resolve to `scratch/repo/...`, which does not exist. Every repo read would have
 * failed while still passing a permission check, and the agent would have reported that it could not
 * see the code. These assertions check the RESOLVED PATH, not just that no error was thrown — the
 * probe that "proved" reads were allowed only proved they were permitted, which is not the same
 * thing as being correct.
 */
const mappings: Array<[string, string]> = [
  ['repo/lib/agent/tools/ads.ts', '/home/user/repo/lib/agent/tools/ads.ts'],
  ['repo/tsconfig.json', '/home/user/repo/tsconfig.json'],
  ['map/lib.md', '/home/user/ws/map/lib.md'],
  ['skills/media.md', '/home/user/ws/skills/media.md'],
  ['scratch/try.ts', '/home/user/ws/scratch/try.ts'],
  ['out/poster.png', '/home/user/ws/out/poster.png'],
];
for (const [input, want] of mappings) {
  check(`${input} → ${want}`, () => {
    const got = resolveRead(input).abs;
    return got === want ? true : `got ${got}`;
  });
}
check('a bare name still lands in scratch', () => {
  const got = resolveRead('try.ts').abs;
  return got === '/home/user/ws/scratch/try.ts' ? true : `got ${got}`;
});

console.log('\n── the fence: writes ──');
allows('writes to scratch', () => resolveWrite('scratch/launch.ts'));
allows('writes to out', () => resolveWrite('out/poster.png'));
denies('refuses to write the repo', () => resolveWrite('repo/lib/agent/tools/ads.ts'));
denies('refuses to write the map', () => resolveWrite('map/lib.md'));
denies('refuses to write a .env', () => resolveWrite('scratch/.env'));
denies('refuses a traversal write', () => resolveWrite('scratch/../../repo/x.ts'));

/**
 * ONE TRUTH ABOUT WHERE A COMMAND RUNS.
 *
 * THE BUG THESE PIN DOWN, from a live owner session. The `run` verb decided its working directory
 * with a line of its own instead of the directory rules:
 *
 *     cwd === 'repo' ? WORKSPACE.repo : cwd ? resolveRead(cwd).abs : WORKSPACE.scratch
 *
 * Two faults in eleven words. The DEFAULT was `scratch/`, so `ls map/` and `grep map/recipes.md`
 * returned "No such file or directory" while the identical command with `cd /home/user/ws &&` in
 * front worked — and the prompt had been telling the model "cwd defaults to the workspace root" the
 * whole time. And `resolveRead` refuses the workspace root itself, so `cwd: "/home/user/ws"` was
 * answered with "Denied: /home/user/ws — outside the workspace", which is absurd on its face: the
 * root is where `tsconfig.json` and the `node_modules` symlink live, so it is the one directory
 * `npx tsx` must run from.
 *
 * The live gate (`npm run verify:agent3:paths`) executes this against a real sandbox. These are the
 * same assertions offline, so a regression is caught on every commit rather than on a real task.
 */
console.log('\n── the fence: working directories ──');
allows('runs from the workspace root by absolute path', () => resolveDir('/home/user/ws'));
allows('runs from "." (the root)', () => resolveDir('.'));
allows('runs from the repo', () => resolveDir('repo'));
allows('runs from scratch', () => resolveDir('scratch'));
allows('runs from out', () => resolveDir('out'));
allows('runs from the map', () => resolveDir('map'));
denies('refuses a cwd outside the workspace', () => resolveDir('/etc'));
denies('refuses a traversal cwd', () => resolveDir('scratch/../..'));
check('. and /home/user/ws are the same directory', () => {
  const dot = resolveDir('.').abs;
  const root = resolveDir('/home/user/ws').abs;
  return dot === root && root === WORKSPACE.root ? true : `got ${dot} vs ${root}`;
});
check('repo resolves to the checkout, not inside the workspace', () => {
  const got = resolveDir('repo').abs;
  return got === WORKSPACE.repo ? true : `got ${got}`;
});

/**
 * The run verb itself — not just the path policy. The policy was correct and unused, which is the
 * failure mode a gate on the policy alone cannot see.
 */
async function checkRunDefaults(): Promise<void> {
  const seen: Array<{ command: string; cwd?: string }> = [];
  const verbs = createVerbs({
    executor: {
      readFile: async () => '',
      writeFile: async () => {},
      listDir: async () => [],
      run: async (command: string, opts?: { cwd?: string }) => {
        seen.push({ command, cwd: opts?.cwd });
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    },
  }) as any;
  const call = (args: { command: string; cwd?: string }) =>
    verbs.run.execute(args, { toolCallId: 'gate', messages: [] } as any);

  await call({ command: 'ls map/' });
  await call({ command: 'sed -n 1,5p repo/x.ts' });
  await call({ command: 'pwd', cwd: '/home/user/ws' });
  await call({ command: 'pwd', cwd: '.' });
  await call({ command: 'pwd', cwd: 'repo' });
  const refused = await call({ command: 'pwd', cwd: '/etc' });

  const cases: Array<[string, string | undefined]> = [
    ['a bare command runs at the workspace root', WORKSPACE.root],
    ['a bare command that names repo/ also runs at the root', WORKSPACE.root],
    ['cwd "/home/user/ws" is honoured, not refused', WORKSPACE.root],
    ['cwd "." is honoured', WORKSPACE.root],
    ['cwd "repo" goes to the checkout', WORKSPACE.repo],
  ];
  cases.forEach(([name, want], i) => {
    check(name, () => (seen[i]?.cwd === want ? true : `got ${seen[i]?.cwd}`));
  });
  check('cwd outside the workspace is refused rather than silently rewritten', () =>
    refused?.ok === false && refused?.error ? true : `got ${JSON.stringify(refused)}`
  );
}

// The verb test is async only because `run` is; nothing here touches a sandbox.
await checkRunDefaults();

console.log('\n── the fence: commands ──');
allows('allows a script run', () => assertCommandAllowed('npx tsx scratch/try.ts'));
allows('allows ffmpeg', () => assertCommandAllowed('ffmpeg -i in.mp4 -vf scale=1080:1920 out.mp4'));
allows('allows grep', () => assertCommandAllowed('grep -rn "lead" lib/agent | head -20'));
denies('refuses printenv', () => assertCommandAllowed('printenv'));
denies('refuses reading a .env', () => assertCommandAllowed('cat repo/.env.local'));
denies('refuses /proc environ', () => assertCommandAllowed('cat /proc/self/environ'));
denies('refuses ssh', () => assertCommandAllowed('ssh root@1.2.3.4'));
denies('refuses a fork bomb', () => assertCommandAllowed(':(){ :|:& };:'));

console.log('\n── redaction ──');
check('redacts an OpenAI-style key', () => {
  const out = redactSecrets('key: sk-abcdefghijklmnopqrstuvwxyz123456');
  return out.includes('[redacted]') && !out.includes('sk-abc') ? true : `got ${out}`;
});
check('redacts a JWT', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const out = redactSecrets(`Authorization: Bearer ${jwt}`);
  return out.includes('[redacted]') && !out.includes(jwt) ? true : `got ${out}`;
});
check('redacts a Supabase key', () => {
  const out = redactSecrets('supabase=sb_secret_abcdefghijklmnopqrstuvwx');
  return out.includes('[redacted]') ? true : `got ${out}`;
});
check('leaves ordinary prose alone', () => {
  const text = 'Your campaign 1203 has a budget of 500 rupees and 12 leads.';
  return redactSecrets(text) === text ? true : 'ordinary text was altered';
});

console.log('\n── task shapes (the budget that replaces the prose rules) ──');
const shapeCases: Array<[string, string]> = [
  ['How many leads do I have right now?', 'look'],
  ['how many calls today', 'look'],
  ['make a diwali greeting image for the brand', 'make'],
  ['build me a landing page for the new project', 'make'],
  ['launch a campaign for GNR Homes at 500 a day', 'campaign'],
  ['send this offer to all 400 leads', 'campaign'],
  // The real owner request that was budgeted as a QUESTION and needed 97 tool calls: enabling AI
  // calling, a cadence and a calling window. Configuring a recurring job is campaign work.
  ['can you schedule AI call per day from the lead I provide / inside the CRM?', 'campaign'],
  ['set up a whatsapp follow-up every morning at 9', 'campaign'],
  ['automate a call back for every new lead', 'campaign'],
  // ...but a scheduling word alone must not make something a campaign, or every meeting becomes one.
  ['schedule a meeting with the Sharma family tomorrow', 'answer'],
  ['how do I schedule a site visit in the app', 'answer'],
  ['why did the joy campaign stop sending', 'investigate'],
  ['investigate why the daily automation stopped', 'investigate'],
  ['what does this product do', 'answer'],
];
for (const [prompt, want] of shapeCases) {
  check(`"${prompt.slice(0, 44)}" → ${want}`, () => {
    const got = classifyTask(prompt);
    return got === want ? true : `got ${got}`;
  });
}
/**
 * THE SHAPE IS NOT A CAP ANY MORE — and these assertions say so.
 *
 * The old ones pinned `look.maxSteps <= 14` and `make.maxSteps >= 60`, i.e. they were arguing about
 * the size of the counter. The counter was the bug: a poster job that needs ~90 calls was cut at 25 by
 * arithmetic, ran as four slices, and left the owner with silence at the end of each. A measurement
 * cannot tell "nearly finished" from "no such thing", so both ended the same way.
 *
 * What must be true now:
 *   1. the shape carries an EXPECTED cost (measured, used for pacing and logs), not a ceiling;
 *   2. exactly one hard ceiling exists, and it is far above any real job — so it can only mean "this
 *      run looped", which is a different event from "the work needed more room";
 *   3. the caller's cap (the durable worker's slice limit) does not silently undercut it again.
 */
check('the shape describes an expected cost, not a ceiling', () => {
  const b = SHAPE_BUDGETS.make as unknown as Record<string, unknown>;
  if ('maxSteps' in b) return 'a shape still carries maxSteps — that is the counter this removes';
  return typeof b.expectedSteps === 'number' && b.expectedSteps > 0 ? true : `expectedSteps is ${b.expectedSteps}`;
});
check('the runaway ceiling is far above any real job', () => {
  const biggestReal = Math.max(...Object.values(SHAPE_BUDGETS).map((b) => b.expectedSteps));
  // The largest measured real job was 97 calls. The ceiling must be well clear of that.
  return RUNAWAY_STEP_CEILING >= 200 && RUNAWAY_STEP_CEILING > biggestReal * 2
    ? true
    : `ceiling ${RUNAWAY_STEP_CEILING} vs biggest expected ${biggestReal}`;
});
check('the worker slice cap does not silently undercut the runaway ceiling', () => {
  /**
   * `runEngineTurn` takes `Math.min(callerCap, maxStepsPerSessionCap)`, and the durable worker's slice
   * limit IS the caller cap. It sat at 30 while shapes asked for 60, which made the shape numbers
   * decorative. A worker cap below the ceiling would bring the counter straight back.
   */
  const src = readFileSync('app/api/cron/harness-runner/route.ts', 'utf8');
  const m = src.match(/DEFAULT_SLICE_MAX_STEPS\s*=\s*envInt\([^,]+,\s*(\d+)\)/);
  if (!m) return 'could not read DEFAULT_SLICE_MAX_STEPS from the worker route';
  const cap = Number(m[1]);
  return cap >= RUNAWAY_STEP_CEILING
    ? true
    : `the worker caps a slice at ${cap} steps while the engine ceiling is ${RUNAWAY_STEP_CEILING}`;
});
check('time is still a real brake, because a turn holds a lease', () => {
  const worst = Math.max(...Object.values(SHAPE_BUDGETS).map((b) => b.budgetMs));
  return worst <= 900_000 ? true : `longest time budget is ${worst}ms`;
});

console.log('\n── the proof gate ──');
const ran = (ok: boolean) => ({
  toolCalls: [{ toolName: 'run' }],
  toolResults: [{ toolName: 'run', output: { ok, exitCode: ok ? 0 : 1 } }],
});

check('a completion claim with no evidence is rejected', () => {
  const v = assessProof({ text: "I've launched your campaign — it is now live.", steps: [] });
  return v.needsProof === true ? true : 'it accepted an unproven claim';
});
check('a completion claim with no evidence gets an actionable nudge', () => {
  const v = assessProof({ text: 'Done. The campaign is live.', steps: [] });
  return v.nudge && /nothing you ran|prove it/i.test(v.nudge) ? true : `nudge was: ${v.nudge}`;
});
check('a completion claim backed by a successful run is accepted', () => {
  const v = assessProof({ text: 'Created campaign 1203 and confirmed it is ACTIVE.', steps: [ran(true)] });
  return v.needsProof === false ? true : 'it rejected a proven claim';
});
check('a completion claim after a FAILED run is rejected', () => {
  const v = assessProof({ text: 'Fixed it — the campaign is live now.', steps: [ran(false)] });
  return v.needsProof === true ? true : 'it accepted "I fixed it" straight after a non-zero exit';
});
check('an honest negative is never gated', () => {
  const v = assessProof({
    text: 'I could not do that: the app has no way to re-send to only the undelivered recipients. It can resend to the whole audience.',
    steps: [],
  });
  return v.needsProof === false ? true : 'it gated an honest failure, which pushes the model to invent success';
});
check('a plain question answer is not treated as a claim', () => {
  const v = assessProof({ text: 'You have 132 leads, 41 of them contacted in the last week.', steps: [] });
  return v.needsProof === false ? true : 'a read-only answer was gated';
});
check('"done" on its own is a claim', () => claimsCompletion('Done') === true ? true : 'missed a bare "done"');

console.log('\n── the wander brake ──');
const emptySearchSteps = [1, 2, 3].map(() => ({
  toolCalls: [{ toolName: 'search', input: { pattern: Math.random() } }],
  toolResults: [{ toolName: 'search', output: { ok: true, matches: 0 } }],
}));

check('three empty searches trigger the brake', () => {
  const nudge = wanderNudge(emptySearchSteps, new Set());
  return nudge && /found nothing/i.test(nudge) ? true : `got ${nudge}`;
});
check('the brake tells it to state the absence, not try harder', () => {
  const nudge = wanderNudge(emptySearchSteps, new Set()) || '';
  return /say plainly that the app cannot do it|Stop searching/i.test(nudge) ? true : nudge;
});
check('two empty searches do NOT trigger it', () => {
  const nudge = wanderNudge(emptySearchSteps.slice(0, 2), new Set());
  return nudge === null ? true : `fired early: ${nudge}`;
});
check('an already-sent nudge does not repeat', () => {
  const nudge = wanderNudge(emptySearchSteps, new Set(['empty-searches']));
  return nudge === null ? true : `repeated: ${nudge}`;
});
check('the same call twice triggers the repeat brake', () => {
  const steps = [
    { toolCalls: [{ toolName: 'run', input: { command: 'ls' } }], toolResults: [] },
    { toolCalls: [{ toolName: 'run', input: { command: 'ls' } }], toolResults: [] },
  ];
  const nudge = wanderNudge(steps, new Set());
  return nudge && /same call 2 times/i.test(nudge) ? true : `got ${nudge}`;
});
check('a productive run does not trigger the brake', () => {
  const steps = [
    { toolCalls: [{ toolName: 'search', input: { pattern: 'leads' } }], toolResults: [{ toolName: 'search', output: { matches: 14 } }] },
    { toolCalls: [{ toolName: 'read', input: { path: 'a' } }], toolResults: [{ toolName: 'read', output: { ok: true } }] },
    { toolCalls: [{ toolName: 'run', input: { command: 'npx tsx scratch/x.ts' } }], toolResults: [{ toolName: 'run', output: { ok: true } }] },
  ];
  return wanderNudge(steps, new Set()) === null ? true : 'fired on a healthy run';
});

console.log('\n── the deadline brake (time-driven, since steps are no longer a cap) ──');
check('nothing is said at the start of a turn', () => {
  const n = deadlineNudge({ taken: 1, expectedSteps: 14, elapsedMs: 1000, budgetMs: 100_000, sent: new Set() });
  return n === null ? true : `fired too early: ${n}`;
});
check('60% of the TIME budget triggers a checkpoint nudge', () => {
  const n = deadlineNudge({ taken: 6, expectedSteps: 14, elapsedMs: 61_000, budgetMs: 100_000, sent: new Set() });
  return n && /Check yourself/.test(n) ? true : `got ${n}`;
});
check('85% of the time budget tells it to answer or state the absence', () => {
  const n = deadlineNudge({ taken: 9, expectedSteps: 14, elapsedMs: 86_000, budgetMs: 100_000, sent: new Set() });
  return n && /nearly out of time/i.test(n) && /does not exist|cannot be done/i.test(n) ? true : `got ${n}`;
});
/**
 * THE ASSERTION THAT PINNED THE OLD BEHAVIOUR, INVERTED ON PURPOSE.
 *
 * It used to read "a fast turn is warned on steps even when time is short of the mark" — i.e. it
 * required that burning steps alone forced a wrap-up. That is exactly the counter that killed the
 * poster job, and its removal is the point of this change. A turn that has used a lot of steps and
 * little time must NOT be told to stop: it is working.
 */
check('burning steps with time still on the clock does NOT trigger a wrap-up', () => {
  const n = deadlineNudge({ taken: 90, expectedSteps: 14, elapsedMs: 10_000, budgetMs: 900_000, sent: new Set() });
  return n === null ? true : `it told a working turn to stop: ${n}`;
});
check('but it does say where it is, once time is half gone', () => {
  const n = deadlineNudge({ taken: 90, expectedSteps: 14, elapsedMs: 600_000, budgetMs: 900_000, sent: new Set() });
  return n && /used 90 steps/.test(n) ? true : `got ${n}`;
});
check('a time-bound turn is warned on elapsed time', () => {
  const n = deadlineNudge({ taken: 1, expectedSteps: 30, elapsedMs: 950, budgetMs: 1000, sent: new Set() });
  return n && /nearly out of time/i.test(n) ? true : `got ${n}`;
});
check('each deadline nudge fires only once', () => {
  const sent = new Set(['deadline-late', 'deadline-early']);
  return deadlineNudge({ taken: 10, expectedSteps: 10, elapsedMs: 1000, budgetMs: 1000, sent }) === null
    ? true
    : 'repeated';
});
check('the deadline brake outranks the search brakes', () => {
  const sent = new Set<string>();
  const n = midTurnNudge({
    steps: emptySearchSteps,
    taken: 9,
    expectedSteps: 10,
    elapsedMs: 900,
    budgetMs: 1000,
    sent,
  });
  return n && /nearly out of time/i.test(n) ? true : `got ${n}`;
});

console.log('\n── read-before-write ──');
check('the ledger starts empty', () => {
  const l = new ReadLedger();
  return l.hasRead('/x') === false ? true : 'ledger started non-empty';
});
check('reads and writes are remembered', () => {
  const l = new ReadLedger();
  l.markRead('/a');
  l.markWritten('/b');
  return l.hasRead('/a') && l.hasRead('/b') && !l.hasRead('/c') ? true : 'ledger is not tracking correctly';
});

console.log('\n── the prompt budget ──');
const prompt = buildSystemPrompt({ businessName: 'GNR Homes', capabilities: ['Meta ads connected'] });
const promptTokens = Math.ceil(prompt.length / 4);
check(`prompt is under 3,000 tokens (is ${promptTokens})`, () => {
  return promptTokens <= 3000 ? true : `${promptTokens} tokens — v2 was ~19,500. Delete something before adding.`;
});
check('the prompt names all four workspace roots', () => {
  const missing = ['repo/', 'scratch/', 'out/', 'map/', 'skills/'].filter((m) => !prompt.includes(m));
  return missing.length === 0 ? true : `missing ${missing.join(', ')}`;
});
check('the prompt carries the proof rule', () =>
  /read the state back|Do not report success you have not seen/i.test(prompt) ? true : 'no proof rule in the prompt');
check('the prompt carries the three-strikes rule', () =>
  /three times/i.test(prompt) ? true : 'no anti-thrash rule in the prompt');

console.log('\n── output budgets (the bloat that made v2 expensive) ──');
await(async () => {
  /**
   * Measured failure this guards: one `search` returned 1,514,911 characters (~379k tokens) because
   * the cap limited the MATCH COUNT, not the SIZE of a match. Every later step of that turn re-sent
   * all of it. These assertions put a hard byte ceiling on every verb that can return text.
   */
  const HUGE = 'x'.repeat(1_500_000);
  const fake = createVerbs({
    executor: {
      readFile: async () => `${HUGE}\nshort line`,
      writeFile: async () => {},
      listDir: async () => [],
      run: async () => ({ exitCode: 0, stdout: HUGE, stderr: '' }),
    },
  });

  const runOut: any = await (fake.run as any).execute({ command: 'echo big' });
  check(`run output is capped (${runOut.output.length} chars)`, () =>
    runOut.output.length <= 14_000 ? true : `returned ${runOut.output.length} chars`
  );

  const searchOut: any = await (fake.search as any).execute({ pattern: 'x' });
  check(`search results are capped (${String(searchOut.results).length} chars)`, () =>
    String(searchOut.results).length <= 14_000 ? true : `returned ${String(searchOut.results).length}`
  );

  const readOut: any = await (fake.read as any).execute({ path: 'scratch/big.ts' });
  check(`read content is capped (${String(readOut.content).length} chars)`, () =>
    String(readOut.content).length <= 14_500 ? true : `returned ${String(readOut.content).length}`
  );
  check('a capped result says what to do next', () =>
    /\[next:/.test(String(readOut.content)) ? true : 'no next: hint on a truncated read'
  );
})();

console.log('\n── approvals (out of band) ──');
await(async () => {
  const calls: Array<{ actionType: string; summary: string }> = [];
  let askedHuman = 0;
  const verbs = createVerbs({
    executor: {
      readFile: async () => '',
      writeFile: async () => {},
      listDir: async () => [],
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    },
    askHuman: async () => {
      askedHuman++;
      return 'yes';
    },
    requestApproval: async (req) => {
      calls.push({ actionType: req.actionType, summary: req.summary });
      return { ok: true, approvalId: 'appr-1' };
    },
  });

  const res: any = await (verbs.ask as any).execute({
    question: 'Launch the Diwali campaign at 500/day?',
    kind: 'approval',
    action: 'ad_spend',
    summary: 'Launch "Diwali" at Rs500/day on the GNR ad account',
  });

  check('an approval request is recorded, not granted', () =>
    res?.ok === true && res?.status === 'pending' ? true : `got ${JSON.stringify(res)?.slice(0, 160)}`
  );
  check('the recorded action carries its type and summary', () =>
    calls.length === 1 && calls[0].actionType === 'ad_spend' && /Diwali/.test(calls[0].summary)
      ? true
      : `recorded ${JSON.stringify(calls)}`
  );
  check('an approval does NOT block on a human answer', () =>
    askedHuman === 0 ? true : `askedHuman was called ${askedHuman} time(s) — it would hang the turn`
  );
  check('the model is told to stop, not to act', () =>
    /NOT yet granted/i.test(String(res?.answer)) && /stop/i.test(String(res?.answer))
      ? true
      : String(res?.answer)
  );

  const noDep = createVerbs({
    executor: {
      readFile: async () => '',
      writeFile: async () => {},
      listDir: async () => [],
      run: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    },
  });
  const denied: any = await (noDep.ask as any).execute({ question: 'spend?', kind: 'approval' });
  check('an approval with no store fails loudly rather than silently proceeding', () =>
    denied?.ok === false && /cannot be authorised/i.test(String(denied?.error)) ? true : JSON.stringify(denied)
  );

  const asked: any = await (verbs.ask as any).execute({ question: 'which photo?', options: ['a', 'b'] });
  check('a plain question still goes to the human', () =>
    asked?.ok === true && askedHuman === 1 ? true : `askedHuman=${askedHuman}`
  );

  const withApprovals = buildSystemPrompt({ approvedActions: ['ad_spend: launch Diwali at 500/day'] });
  check('a grant made between turns is announced in the next prompt', () =>
    /APPROVED/.test(withApprovals) && /launch Diwali/.test(withApprovals) ? true : 'not announced'
  );
  check('an approval is described as spent once used', () =>
    /ONE action/i.test(withApprovals) ? true : 'no one-shot warning'
  );
  check('no APPROVED section when there is nothing approved', () =>
    !/## APPROVED/.test(buildSystemPrompt({})) ? true : 'rendered an empty section'
  );
})();

console.log('\n── turn reporting ──');
check('describeTurn reports steps, stop reason and retries', () => {
  const line = describeTurn({
    text: 'ok',
    steps: 4,
    stopReason: 'answered',
    proofRetries: 1,
    usage: { inputTokens: 100, outputTokens: 50 },
  });
  return /4 steps/.test(line) && /answered/.test(line) && /proof-retries=1/.test(line) ? true : line;
});

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
if (failed) {
  for (const f of failures) console.log(`  ${f}`);
  process.exit(1);
}
