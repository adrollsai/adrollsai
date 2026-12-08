/**
 * Composes the v3 engine into a turn the app can actually run.
 *
 * This file is the seam, and it is deliberately thin. Everything hard lives elsewhere:
 *
 *   workspace.ts  the fence            verbs.ts   the eight verbs
 *   prompt.ts     what the model reads  proof.ts   the honesty gate
 *   loop.ts       model → tools → model
 *   harness/      durability: runs, leases, checkpoints, the event log
 *
 * WHAT IS REUSED FROM v2, ON PURPOSE
 * ----------------------------------
 * `lib/agent/harness/` is the one part of the old agent that was built properly: an event log that
 * the chat UI already renders, a run queue with leases and cancellation, and an idempotency ledger
 * for side effects. Throwing it away with the tool surface would mean rewriting the transcript, the
 * cancel button and the resume path for no benefit. So the v3 loop is the brain and the harness is
 * the spine:
 *
 *   - `createClaimedRun`   one round trip to create a run and take its lease
 *   - `persistStep`        each finished step becomes `tool.call` / `tool.result` / `assistant.text`
 *   - `heartbeatRun`       a long render does not lose its lease
 *   - `isCancelRequested`  the Stop button works at every step boundary
 *   - `finishRun`          terminal status, so a dead turn is visibly dead rather than "running"
 *
 * The event log is the reason no UI rewrite is needed: v3 tools are different, the events are the
 * same shape.
 *
 * THE SCOPED CREDENTIAL
 * ---------------------
 * The sandbox gets the calling user's own Supabase JWT. Not a service-role key, not a signed
 * anything — their existing token, which expires on its own. Row-level security then answers to that
 * token, so a runaway script can only touch the rows that user could already see in the app. This is
 * the fence that matters; every path check in `workspace.ts` is defence in depth on top of it.
 *
 * The token is passed as a per-command environment variable, never written to a file, because a file
 * can be `cat`-ed into a chat message by an agent that was talked into it.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { createClaimedRun, findRunByIdempotencyKey, finishRun, getRun, heartbeatRun, isCancelRequested, saveCheckpoint } from '../harness/runs';
import { persistStep, maybeAutoTitle, persistTurnError } from '../harness/persist';
import { loadEvents } from '../harness/store';
import { appendEvent } from '../harness/store';
import { getAgentModel } from '../deepseek';
import { startUsageMeter, settleUsage, overTurnCeiling, TURN_CREDIT_CAP } from '../usage';
import { AGENT_MODEL } from '../models';
import { supabaseApprovalStore } from '../review-gate';
import { createVerbs } from './verbs';
import { buildSystemPrompt } from './prompt';
import { parseAttachmentMarkers } from './attachments';
import { classifyTask, describeTurn, runEngineTurn, type EngineTurnResult, type TaskShape } from './loop';
import { clearScratch, createE2BExecutor, ensureWorkspace, provisionWorkspace, stageAttachments } from './e2b-executor';
import { getSandboxCapabilities } from '../sandbox';
import { createSee } from './see';

export interface TenantFacts {
  businessName?: string | null;
  capabilities?: string[];
  timezone?: string | null;
  disclaimer?: string | null;
}

export interface EngineTurnInput {
  supabase: SupabaseClient;
  userId: string;
  sessionId: string;
  /** The new user message. */
  prompt: string;
  tenant: TenantFacts;
  /** The caller's Supabase access token, so the sandbox can reach their own rows and no others. */
  userJwt?: string | null;
  worker?: string;
  shape?: TaskShape;
  /**
   * Budget overrides. The durable worker sets these from its own slice configuration, because a
   * slice must fit inside the lease it was granted; interactive turns leave them to the task shape.
   */
  maxSteps?: number;
  budgetMs?: number;
  /**
   * Does this call own the run's terminal status?
   *
   * The route says yes. The durable worker says NO, because it finishes the run itself right after
   * this returns — and finishing twice would let a run that the worker marked `queued` be overwritten
   * as `completed`, silently dropping the rest of its work.
   */
  ownsRunFinish?: boolean;
  onTextDelta?: (text: string) => void;
  /** Streaming transport for `ask`. Without one, asking fails loudly instead of silently hanging. */
  askHuman?: (input: { question: string; options?: string[]; kind?: 'question' | 'approval' }) => Promise<string>;
  describeImage?: (input: { path: string; question: string }) => Promise<string>;
  /**
   * Override the cancellation check.
   *
   * Defaults to polling the run row, which is what every caller wants. A streaming route overrides it
   * when it has a better signal — a client that has gone away — so a closed tab stops costing tokens
   * at the next step boundary rather than at the end of the lease.
   */
  shouldCancel?: () => boolean | Promise<boolean>;
  /** Lease in seconds. A campaign turn can legitimately run 15 minutes. */
  leaseSeconds?: number;
  /**
   * Collapse a re-submit of the same request into the run that is already handling it.
   *
   * Optional: callers that already own run creation (the durable worker, the queued-run API)
   * leave it unset. The interactive chat route derives one from the session and the message —
   * see `turnDedupeKey`.
   */
  idempotencyKey?: string;
}

/**
 * The idempotency key for an interactive turn: same session, same text, same short window ⇒
 * same run.
 *
 * The bucket is deliberate. Without one, the unique index would block the owner from ever
 * asking the same question twice — and "what did I spend this week" on Monday and again on
 * Friday is two perfectly good questions. Ten minutes is long enough to catch a double-click,
 * a retried fetch or two open tabs, and short enough that a re-ask after reading the answer
 * is a fresh turn.
 */
export function turnDedupeKey(sessionId: string, prompt: string, now = Date.now()): string {
  const bucket = Math.floor(now / (10 * 60_000));
  const text = String(prompt || '').trim().replace(/\s+/g, ' ').slice(0, 2_000);
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return `turn_${bucket}_${(hash >>> 0).toString(36)}_${String(sessionId).slice(0, 8)}`.slice(0, 120);
}

const DEFAULT_WORKER = 'engine-v3';

/**
 * How much conversation the model carries.
 *
 * Text only — user messages and assistant replies. Tool calls and their payloads are deliberately
 * NOT replayed: the audit measured single tool results of up to 57 KB being re-sent on every later
 * step, and a rebuilt transcript of ten of them is how the old model window was being blown. What a
 * turn needs from history is what was said and what was concluded; anything else it can re-derive
 * from the repo, which is cheaper and always current.
 */
const HISTORY_LIMIT = 24;

export async function loadEngineMessages(
  supabase: SupabaseClient,
  sessionId: string
): Promise<Array<{ role: 'user' | 'assistant'; content: string }>> {
  // `loadEvents` takes a sequence cursor (`afterSeq`), not an options bag, and it pages internally —
  // a truncated log is a resumed turn that has forgotten what it already did.
  const events = await loadEvents(supabase, sessionId, 0).catch(() => [] as any[]);
  const messages: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const ev of events as any[]) {
    const text = String(ev?.data?.text ?? '').trim();
    if (!text) continue;
    if (ev.type === 'user.message') messages.push({ role: 'user', content: text });
    else if (ev.type === 'assistant.text') messages.push({ role: 'assistant', content: text });
  }
  // Consecutive assistant rows (one per step of one turn) are one reply, not several. Merging them
  // keeps the history readable to the model and stops a single verbose turn from eating the window.
  const merged: typeof messages = [];
  for (const m of messages) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content = `${last.content}\n\n${m.content}`;
    else merged.push({ ...m });
  }
  return merged.slice(-HISTORY_LIMIT);
}

/** The environment every sandbox command runs with. Never written to disk. */
function scopedEnv(input: {
  supabaseUrl?: string;
  anonKey?: string;
  appUrl?: string;
  userJwt?: string | null;
  userId: string;
}): Record<string, string> {
  const env: Record<string, string> = { NOBOGENT_SCOPE: 'tenant', NOBOGENT_USER_ID: input.userId };
  if (input.supabaseUrl) {
    env.SUPABASE_URL = input.supabaseUrl;
    env.NEXT_PUBLIC_SUPABASE_URL = input.supabaseUrl;
  }
  /**
   * PostgREST wants the ANON key in `apikey` and the user's token in `Authorization`. Passing the JWT
   * as `apikey` returned HTTP 401 in the first fixture run, which the agent then had to debug from a
   * script error — six steps spent on a header we could have documented. The anon key is public by
   * design (it ships in the browser bundle), so putting it here grants nothing.
   */
  if (input.anonKey) {
    env.SUPABASE_ANON_KEY = input.anonKey;
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY = input.anonKey;
  }
  // The user's own token. RLS is the boundary; this is the credential that makes it apply.
  if (input.userJwt) env.SUPABASE_USER_JWT = input.userJwt;
  /**
   * The app's own public URL.
   *
   * The sandbox deliberately holds NO vendor keys — no image, video or messaging credentials — so a
   * script cannot generate media or send a message directly, and cannot leak a key it does not have.
   * Anything that needs one has to go through the app's own endpoints with the user's token, which
   * means the app's gates, credit checks and review policy still apply. Without this variable the
   * agent has no idea those endpoints exist and concludes it cannot make an image at all.
   */
  if (input.appUrl) {
    env.NOBOGENT_APP_URL = input.appUrl;
    env.NEXT_PUBLIC_APP_URL = input.appUrl;
  }
  return env;
}

/**
 * The approvals this session has been granted, as short human-readable lines.
 *
 * This is the other half of out-of-band approval: the ask happens in one turn and the grant arrives
 * between turns, so the agent has to be TOLD on the next turn that it now has permission. Without
 * this it would ask, be told "pending", and then ask again forever — the v2 failure mode of a loop
 * of duplicate approval cards.
 *
 * Reads the same `agent_events` rows the approval inbox and the WhatsApp notifier already use, so no
 * new storage and no new UI. An approval is listed only for the session that requested it; a grant
 * from another conversation must not authorise this one.
 */
export async function grantedApprovals(
  supabase: SupabaseClient,
  userId: string,
  sessionId: string
): Promise<string[]> {
  try {
    const { data } = await supabase
      .from('agent_events')
      .select('payload, created_at')
      .eq('event_type', 'PENDING_ACTION_APPROVAL')
      .eq('status', 'approved')
      .eq('payload->>sessionId', sessionId)
      .order('created_at', { ascending: false })
      .limit(10);
    return (data ?? [])
      .map((row: any) => {
        const p = row?.payload || {};
        const summary = String(p.summary || p.title || p.actionPayload?.summary || '').trim();
        const type = String(p.actionType || p.targetTool || 'action');
        return summary ? `${type}: ${summary.slice(0, 220)}` : '';
      })
      .filter(Boolean);
  } catch {
    // Never block a turn on the approval read: a missing list means it asks again, which is safe.
    return [];
  }
}

/**
 * Run one turn and return its result.
 *
 * Failure is reported honestly at every level, because a turn that looks like it is still thinking
 * when it has in fact died is the most expensive kind of bug in this product: the owner waits, then
 * trusts whatever the transcript ends with.
 */
export async function runEngineSessionTurn(input: EngineTurnInput): Promise<EngineTurnResult & { runId?: string }> {
  const {
    supabase,
    userId,
    sessionId,
    prompt,
    worker = DEFAULT_WORKER,
  } = input;

  /**
   * ONE SUBMIT, ONE TURN — the double-submit guard.
   *
   * `createClaimedRun` has always been able to take an `idempotency_key` (unique per session),
   * and nothing on the interactive path ever passed one, so the same question asked twice was
   * two runs, two agentic loops and two charges. It was measurable: on one account, 25 of 144
   * prompts were repeats of text already sent minutes earlier — the same report question three
   * times in eighteen minutes.
   *
   * The key is derived here rather than trusted from the client so a retried fetch, a
   * double-click or two tabs all collapse to one run.
   */
  const key = input.idempotencyKey ?? null;
  let claimed = await createClaimedRun(supabase, {
    sessionId,
    userId,
    goal: prompt.slice(0, 2000),
    worker,
    leaseSeconds: input.leaseSeconds ?? 900,
    priority: 0,
    ...(key ? { idempotencyKey: key } : {}),
  });

  /**
   * A KEY THAT COLLIDES WITH A FINISHED RUN MUST NOT REFUSE THE QUESTION.
   *
   * The unique index dedupes on (session, key) forever, but the owner's intent is only
   * "don't charge me twice for one click". If the earlier run is already over, re-asking is a
   * legitimate new request — so drop the key and run it properly. Only a run that is STILL
   * alive short-circuits, which is the case where a second turn would genuinely spend the
   * same money twice.
   */
  if (!claimed.ok && key) {
    const prior = await findRunByIdempotencyKey(supabase, sessionId, key).catch(() => null);
    if (prior) {
      if (prior.status === 'queued' || prior.status === 'running') {
        return {
          text: '',
          steps: 0,
          stopReason: 'error',
          proofRetries: 0,
          runId: String(prior.id),
          error:
            'That exact question is already running in this conversation, so I did not start a second ' +
            'one. Its answer will appear here as it finishes. Ask something narrower if you want a ' +
            'different cut of it now.',
        };
      }
      claimed = await createClaimedRun(supabase, {
        sessionId,
        userId,
        goal: prompt.slice(0, 2000),
        worker,
        leaseSeconds: input.leaseSeconds ?? 900,
        priority: 0,
      });
    }
  }

  if (!claimed.ok) {
    return {
      text: '',
      steps: 0,
      stopReason: 'error',
      proofRetries: 0,
      error:
        claimed.reason === 'not_owned'
          ? 'That session does not belong to this account.'
          : `Could not start a run: ${claimed.detail || 'unknown error'}`,
    };
  }

  /**
   * Delegate to the shared body.
   *
   * The split exists so the DURABLE WORKER can run the same turn on a run it has already claimed.
   * Without it, every scheduled run — routines, the daily briefing, a queued continuation — would
   * still be drained by v2's `executeRunSlice`, which means "rebuilt for all users" would be false
   * for the automated half of the product. That half is where Nobogent actually does work while
   * nobody is watching.
   */
  return runEngineOnClaimedRun({
    ...input,
    worker,
    run: claimed.run as any,
  });
}

/**
 * Run one turn against a run that is ALREADY claimed and leased.
 *
 * Used by the interactive route (which claims a fresh run) and by the durable worker (which claims a
 * queued one). Everything about the turn — the fence check, the verbs, the prompt, the proof gate,
 * the finish status — is identical in both, which is the point: a scheduled turn and a typed one
 * must not behave differently, or the automation quietly becomes a different agent.
 */
/**
 * What to tell the agent when its workspace is not fully equipped.
 *
 * The failure this prevents is specific and was seen in production: `npm ci` failed on the sandbox's node
 * version, provisioning treated it as fatal, and the owner got a wall of npm warnings instead of an answer
 * about their Meta campaigns. Dependencies are now non-fatal, and this line is the other half of that fix —
 * a turn that cannot import the app's modules should work around it and SAY SO, not discover it halfway
 * through and report a module error as if the task were impossible.
 */
function workspaceNote(deps?: string): string | null {
  if (!deps || deps === 'full') return null;
  const state =
    deps === 'partial'
      ? 'were installed without the optional packages'
      : 'could not be installed at all (the sandbox\'s Node version rejected some of them)';
  return (
    `NOTE ON THIS WORKSPACE: the app's dependencies ${state}. Everything else works — reading the repo, ` +
    `querying data over PostgREST with the token in your environment, the shell, and any script with no ` +
    `imports. What will NOT work is \`import '@/lib/…'\` or anything else that needs \`node_modules\`. If a ` +
    `task needs that, do the part you can and say plainly which part you could not run and why. Never ` +
    `report a dependency problem as a failure of the owner's request.`
  );
}

export async function runEngineOnClaimedRun(
  input: EngineTurnInput & { run: { id: string; session_id?: string } }
): Promise<EngineTurnResult & { runId?: string }> {
  const {
    supabase,
    userId,
    prompt,
    tenant,
    worker = DEFAULT_WORKER,
  } = input;

  const run = input.run;
  const runId = String(run.id);
  // The worker does not carry a prompt separately: it carries a RUN, whose session and goal are on
  // the row. Falling back keeps the two callers identical in behaviour.
  const sessionId = input.sessionId || String(run.session_id || '');
  if (!sessionId) {
    return { text: '', steps: 0, stopReason: 'error', proofRetries: 0, error: 'Run has no session.', runId };
  }
  /** One run, one scope: ids stay unique per turn and a retry of the same run cannot duplicate. */
  const scope = `${runId.slice(0, 8)}_`;

  try {
    await maybeAutoTitle(supabase, userId, sessionId, prompt).catch(() => null);

    /**
     * The workspace is checked BEFORE the model is asked anything — and provisioned if it is missing.
     *
     * A turn against an unprovisioned sandbox cannot succeed, and letting it try costs the entire
     * step budget on probing for a repo that is not there — measured on the first fixture run, which
     * used six steps to discover an empty box and then honestly said so.
     *
     * The provisioning half exists because **sandboxes expire**. Measured: the fixture sandbox timed
     * out mid-session, a fresh one came up empty, and the next turn failed with a message telling an
     * operator to run a CLI command. That is the right behaviour for a developer and a disaster in
     * production, where nobody is watching. So the engine now heals itself: a missing sentinel means
     * "provision", not "fail".
     */
    let workspace = await ensureWorkspace(userId);
    if (!workspace.ready) {
      await appendEvent(supabase, sessionId, 'run.status', {
        status: 'running',
        note: 'Setting up the workspace for this account (first run, expired sandbox, or an updated build).',
      }).catch(() => null);
      console.log(`[engine-v3] provisioning the workspace for ${userId.slice(0, 8)}…`);
      const provisioned = await provisionWorkspace(userId, {
        onStage: (stage) => console.log(`[engine-v3]   ${stage}`),
      });
      if (provisioned.ok) {
        workspace = await ensureWorkspace(userId);
      } else {
        workspace = { ready: false, detail: provisioned.detail };
      }
    }
    if (!workspace.ready) {
      await persistTurnError(supabase, sessionId, workspace.detail).catch(() => null);
      await finishRun(supabase, runId, worker, { status: 'failed', error: workspace.detail.slice(0, 500) }).catch(() => null);
      return {
        text: '',
        steps: 0,
        stopReason: 'error',
        proofRetries: 0,
        error: workspace.detail,
        runId,
      };
    }

    const history = await loadEngineMessages(supabase, sessionId);
    // The route saves the user message to the log before calling this, so it arrives twice: once in
    // the history and once as `prompt`. Sending it twice makes the model answer a question it was
    // asked twice, which it resolves by summarising instead of doing.
    const lastIsPrompt = messagesEndsWithPrompt(history, prompt);
    const messages = lastIsPrompt ? history.slice(0, -1) : history;

    /**
     * MAKE SURE THE TURN IS IN THE LOG — for every caller, not just the route.
     *
     * The route appended the user message itself; the WhatsApp path and the durable worker did not.
     * That was invisible for a single turn and fatal across two: `loadEngineMessages` rebuilds the
     * conversation from `user.message` and `assistant.text` events, so a channel that never logged
     * the question would replay only the answers — an owner's second message would arrive with no
     * record of the first, and the agent would answer a follow-up as if it were the opening.
     *
     * Doing it here means no caller can forget, and the duplicate check above keeps it a no-op for
     * the route that already does it.
     */
    if (!lastIsPrompt) {
      await appendEvent(supabase, sessionId, 'user.message', {
        id: `u-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        text: prompt,
      }).catch(() => null);
    }

    const shape = input.shape ?? classifyTask(prompt);

    /**
     * Approvals are written through the SAME store v2's review gate uses, so a request staged by the
     * v3 engine lands in the owner's existing approval inbox and pings the same WhatsApp notifier.
     * `sessionId` is stamped on the row, which is what lets the grant find its way back to this
     * conversation on a later turn.
     */
    const approvals = supabaseApprovalStore(supabase, userId, sessionId);
    const requestApproval = async (req: { actionType: string; summary: string; question: string }) => {
      const stamped = await approvals.recordPending?.({
        actionType: req.actionType as any,
        tool: 'agent3_approval',
        // A stable, human-meaningful payload: what the owner is approving, in words they wrote.
        toolInput: { summary: req.summary, question: req.question },
        title: req.summary.slice(0, 120),
        why: req.summary.slice(0, 400),
      });
      if (!stamped?.actionId) {
        return { ok: false, error: 'Could not record the approval request.' };
      }
      return { ok: true, approvalId: stamped.actionId };
    };

    const executor = createE2BExecutor(userId, {
      env: scopedEnv({
        supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL,
        anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
        appUrl: process.env.NEXT_PUBLIC_APP_URL,
        userJwt: input.userJwt,
        userId,
      }),
    });

    const verbs = createVerbs({
      executor,
      askHuman: input.askHuman,
      // `see` must work in production or the proof-on-write claim is hollow for anything visual. It was
      // never injected by any caller — chat route, run stream or fixtures — so it now defaults to a real
      // implementation (upload to R2, ask the vision model) instead of answering "not wired".
      describeImage: input.describeImage ?? createSee(userId),
      requestApproval,
      defaultRunTimeoutMs: 300_000,
    });

    const model = await getAgentModel({ preferReasoning: false, hasVision: true });

    /**
     * Read the continuation budget BEFORE the turn, so the closing message can be honest about
     * whether the work will carry on. One extra read, and it is what stops the agent telling someone
     * to "retry" while the background worker is already continuing.
     */
    const runRow = await getRun(supabase, runId, userId).catch(() => null);
    const continuationsAtStart = Number(runRow?.continuations ?? 0);
    const continuationCeiling = Number(runRow?.max_continuations ?? 5);
    const willContinue = input.ownsRunFinish !== false && continuationsAtStart < continuationCeiling;

    /**
     * A FRESH RUN STARTS ON A CLEAN DESK — but only when the desk is actually being used.
     *
     * `scratch/` survives between turns, and a measured poster run burned ten of its twenty-five steps
     * inspecting its own leftovers from a previous task: an old `brand.ts`, an old `svg/` folder, and an
     * old PNG it asked the vision model to describe. None of that was the task; all of it looked like
     * progress.
     *
     * Only on the FIRST slice — a continuation may need the script the previous slice wrote.
     *
     * WHY IT IS NOW CONDITIONAL. `clearScratch` runs a shell command, and a shell command needs a live
     * sandbox: `getOrCreateSandbox` then boots an E2B VM and provisions it (ffmpeg, node, a browser,
     * a multi-minute first run), and compute starts billing. That was happening for EVERY new run,
     * including the ones that only read the database — "how many leads came in yesterday", "what did I
     * spend this week". Those turns never touch a file, so the sandbox was pure cost and latency.
     *
     * A turn only needs the desk when it is carrying the owner's files (which have to be staged into
     * it) or when a sandbox for this account is already alive and therefore worth tidying. Otherwise
     * the tools that do need one (`code_runner`, media, renders) provision it themselves at the moment
     * they are called, which is the lazy behaviour we want.
     */
    const carriesFiles = parseAttachmentMarkers(prompt).length > 0;
    const deskAlreadyLive = Boolean(getSandboxCapabilities(userId));
    if (continuationsAtStart === 0 && (carriesFiles || deskAlreadyLive)) {
      await clearScratch(userId);
    }

    /**
     * STAGE THE OWNER'S FILES — AFTER `clearScratch`, NEVER BEFORE.
     *
     * The first version of this sat above the clearScratch block, so the engine downloaded the attachment
     * and then wiped the directory it had just written to. The measured symptom was subtle and therefore
     * dangerous: the prompt said "this file is on disk", the agent found nothing there, fetched the URL
     * itself as a fallback, and answered correctly — so the feature looked like it worked while the staging
     * did nothing at all. Anything that writes into `scratch/` has to happen after the reset.
     */
    const attachedFiles = parseAttachmentMarkers(prompt);
    const staged = attachedFiles.length ? await stageAttachments(userId, attachedFiles) : [];

    const system = buildSystemPrompt({
      businessName: tenant.businessName,
      capabilities: tenant.capabilities,
      disclaimer: [tenant.disclaimer, workspaceNote(workspace.deps)].filter(Boolean).join('\n\n') || null,
      timezone: tenant.timezone,
      attachments: staged.length ? staged : undefined,
      // A grant made between turns has to be announced, or the agent asks again forever.
      approvedActions: await grantedApprovals(supabase, userId, sessionId),
    });

    /**
     * START METERING.
     *
     * The v3 engine shipped without this, which meant every token, every sandbox second and every
     * media generation it consumed was given away free — the meter existed and v2 used it, and the
     * rewrite simply never called it. Charging nothing is not a neutral omission: it hides the real
     * cost of a turn from the business and from us.
     *
     * `startUsageMeter()` sets the per-turn meter; sandbox time is picked up automatically because
     * `executeInE2BSandbox` charges through `meterOf()`, and tokens are added per step below.
     */
    const meter = startUsageMeter();

    let stepsDone = 0;
    /**
     * Set when this turn has spent past its ceiling. `shouldCancel` then stops the loop at
     * the next step boundary, so the work already done is kept and nothing more is bought.
     */
    let overCeiling = false;
    const result = await runEngineTurn({
      model,
      system,
      messages: [...messages, { role: 'user', content: prompt }],
      tools: verbs as unknown as Record<string, any>,
      shape,
      willContinue,
      // The worker's slice budget wins when it set one: a slice must not outlive the lease it holds.
      ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
      ...(input.budgetMs ? { budgetMs: input.budgetMs } : {}),
      abortSignal: undefined,
      onTextDelta: input.onTextDelta,
      onStepFinish: async (step) => {
        stepsDone++;
        // Every step's tokens are billed. Without this a turn costs the business nothing and costs us
        // everything, which is both a revenue hole and a lie in the UI about what a task takes.
        try {
          meter?.addModelUsage(AGENT_MODEL, (step as any)?.usage);
        } catch {
          /* metering must never break a step */
        }
        // The credit ceiling is checked HERE, between steps: the money for this step is
        // already spent and already metered, and stopping now is what prevents a looping
        // turn from turning one question into thirty credits.
        if (!overCeiling && overTurnCeiling(meter)) {
          overCeiling = true;
          console.warn(
            `[engine-v3] turn ceiling reached (${TURN_CREDIT_CAP} credits) at step ${stepsDone} — stopping`
          );
          await appendEvent(supabase, sessionId, 'assistant.text', {
            id: `ceiling-${Date.now().toString(36)}`,
            text:
              `I've stopped here: this task has used its ${TURN_CREDIT_CAP}-credit limit. ` +
              `What I found is above. To go further, ask for a narrower piece of it — ` +
              `for example one day, one campaign, or one person instead of everything at once.`,
          }).catch(() => null);
        }
        // The log write is the ONLY durable record of the step. Never allowed to break the turn.
        await persistStep(supabase, sessionId, step, scope, { narrationAsReasoning: true });
        // A long task outlives its lease if nothing renews it, and then a second worker can steal a
        // run that is still doing work.
        if (stepsDone % 3 === 0) await heartbeatRun(supabase, runId, worker).catch(() => null);
        const last = (step?.toolCalls ?? []).map((t: any) => t?.toolName).filter(Boolean);
        if (last.length) console.log(`[engine-v3] step ${stepsDone} tools=[${last.join(', ')}]`);
      },
      // A caller with a better signal wins (a streaming route knows when the client has gone away);
      // otherwise poll the run row, which covers a Stop click from any surface — and the ceiling,
      // which is ours to enforce.
      shouldCancel: async () => {
        if (overCeiling) return true;
        if (input.shouldCancel) return await input.shouldCancel();
        return isCancelRequested(supabase, runId).catch(() => false);
      },
      onProofRetry: (nudge) => console.warn(`[engine-v3] proof gate sent the turn back: ${nudge.slice(0, 120)}`),
    });

    // A checkpoint of the text history, so a resumed run continues a conversation rather than
    // restarting it.
    await saveCheckpoint(supabase, runId, [...messages, { role: 'user', content: prompt }], 1).catch(() => null);

    console.log(`[engine-v3] ${runId.slice(0, 8)} ${shape} · ${describeTurn(result)}`);

    /**
     * SETTLE THE BILL.
     *
     * Best-effort and last: a billing failure must never lose a turn that already did the work. The
     * log line carries the token counts and the rupee cost, so "how much did that task cost?" has an
     * answer in the logs even when the charge itself fails.
     *
     * NOTHING IS CHARGED FOR A TURN THAT FAILED. The tokens were genuinely spent, but from the
     * owner's side an error is not a delivered task, and 9% of this account's real runs ended
     * `failed`/`dead`/`cancelled` — including three where OUR model provider was out of credit
     * ("Platform AI provider out of credit (not the customer's balance)"). Charging for that is
     * charging the customer for our outage. A `cancelled` turn stays billable: the owner got what
     * they asked to stop, and we paid for it.
     */
    let settled: { charged: number; costInr: number } | null = null;
    if (result.stopReason === 'error') {
      console.warn(
        `[engine-v3] ${runId.slice(0, 8)} turn errored — not billed ` +
          `(metered ₹${(meter?.totalInr() ?? 0).toFixed(4)} of provider cost we absorb)`
      );
    } else {
      settled = await settleUsage(userId, meter, `agent-v3 ${shape}`).catch((err: any) => {
        console.warn(`[engine-v3] usage settle failed: ${err?.message || err}`);
        return null;
      });
    }
    if (settled && settled.costInr > 0) {
      console.log(
        `[engine-v3] ${runId.slice(0, 8)} billed ₹${settled.costInr.toFixed(3)} = ${settled.charged} credits`
      );
    }

    /**
     * The terminal status, unless the caller owns it.
     *
     * The durable worker finishes the run itself so it can carry backoff, attempt counting and
     * `queued` continuations. If we finished here too, a run it marked `queued` (more work to do)
     * would be overwritten as `completed`, and the rest of its work would vanish silently.
     */
    const ownsFinish = input.ownsRunFinish !== false;
    if (result.stopReason === 'error') {
      await persistTurnError(supabase, sessionId, result.error || 'The turn failed before it could answer.').catch(() => null);
      if (ownsFinish) await finishRun(supabase, runId, worker, { status: 'failed', error: (result.error || 'turn failed').slice(0, 500) }).catch(() => null);
    } else if (result.stopReason === 'cancelled') {
      if (ownsFinish) await finishRun(supabase, runId, worker, { status: 'cancelled' }).catch(() => null);
    } else if (result.stopReason === 'steps' || result.stopReason === 'time') {
      /**
       * RAN OUT OF WORKING ROOM ON A CHAT TURN: HAND IT TO THE WORKER, DO NOT END IT.
       *
       * This used to finish as `completed`, which meant a long task asked from the chat simply died
       * — the exact complaint "why can't large jobs run?". The machinery to continue already existed
       * (the durable queue, the cron worker, `harness_reap_runs`); the chat path just never used it.
       *
       * `queued` puts the run back in the queue, so the background worker picks it up and carries on
       * in further bounded slices. The owner can close the tab, switch device, or go home: each
       * completed step is already in the log, so the answer keeps growing in the conversation.
       *
       * `max_continuations` bounds it. Without a ceiling, a task that can never finish would be
       * re-queued forever and bill the owner for a loop — the same failure v2 hit after 40 slices
       * of ~28 minutes.
       */
      const current = await getRun(supabase, runId, userId).catch(() => null);
      const continuations = Number(current?.continuations ?? 0);
      const maxContinuations = Number(current?.max_continuations ?? 5);
      const canContinue = continuations < maxContinuations;
      if (ownsFinish) {
        await finishRun(supabase, runId, worker, canContinue
          ? { status: 'queued', bumpContinuation: true }
          : { status: 'completed' }).catch(() => null);
      }
      if (canContinue) {
        console.log(`[engine-v3] ${runId.slice(0, 8)} queued for continuation ${continuations + 1}/${maxContinuations}`);
      } else {
        // Say why it stopped for good, rather than leaving a run that looks like it is still working.
        await appendEvent(supabase, sessionId, 'assistant.text', {
          id: `cont-limit-${Date.now().toString(36)}`,
          text:
            `I've used my continuation limit for this task (${maxContinuations} rounds), so I'm stopping here ` +
            `rather than looping. What I completed is above. To go further, split the task and ask for the next part.`,
        }).catch(() => null);
      }
    } else {
      if (ownsFinish) await finishRun(supabase, runId, worker, { status: 'completed' }).catch(() => null);
    }

    return { ...result, runId };
  } catch (err: any) {
    const message = err?.message || String(err);
    await persistTurnError(supabase, sessionId, message).catch(() => null);
    if (input.ownsRunFinish !== false) {
      await finishRun(supabase, runId, worker, { status: 'failed', error: message.slice(0, 500) }).catch(() => null);
    }
    return { text: '', steps: 0, stopReason: 'error', proofRetries: 0, error: message, runId };
  }
}

/**
 * Does the loaded history already end with this prompt?
 *
 * The route saves the user message to the log before calling this, so it comes back in the history
 * AND arrives as `prompt`. Sending it twice makes the model answer a question it was asked twice,
 * which it resolves by summarising instead of doing. Compares on the first 200 characters because a
 * very long message may be stored trimmed.
 */
function messagesEndsWithPrompt(
  history: Array<{ role: string; content: string }>,
  prompt: string
): boolean {
  const last = history[history.length - 1];
  if (!last || last.role !== 'user') return false;
  const a = last.content.trim().slice(0, 200);
  const b = prompt.trim().slice(0, 200);
  return a === b;
}
