/**
 * The v3 loop. Small on purpose.
 *
 * WHAT THIS REPLACED
 * ------------------
 * v2 had two loops (a legacy 150-step route and a harness one), a discovery proxy that inserted two
 * extra model round trips before almost every capability, regex-chosen tool groups that could put
 * 136 schemas in front of a greeting, and a 40-slice continuation chain that could burn eighteen
 * hours on a task nobody had sanity-checked. None of that was the agent thinking; it was scaffolding
 * around the thinking.
 *
 * This loop does one thing: model → tools → model, until the model answers or a budget stops it.
 * The intelligence is in the prompt (short), the verbs (eight, composing), and the repo on disk. The
 * loop's only jobs are to enforce the budget, stream the answer out, and refuse to accept a claim
 * that its own tools did not back up.
 *
 * THE BUILT-IN BRAKE
 * ------------------
 * `maxSteps` is per task shape, not per session: a question gets 4 steps, a build gets 25. v2 raised
 * the cap to 30 and then to 40 slices because tasks were failing mid-way — but a task that needs 40
 * slices is usually a task that is going wrong, and a bigger cap only makes the wrongness longer.
 * A cap that is too small produces an honest "I could not finish"; a cap that is too large produces
 * seven minutes of lookups and no answer. Prefer the first.
 */
import { streamText, stepCountIs } from 'ai';
import type { LanguageModel } from 'ai';
import { assessProof, type StepLike } from './proof';

export type TaskShape = 'look' | 'answer' | 'make' | 'campaign' | 'investigate';

/**
 * Step and time budgets per task shape.
 *
 * These replace the prose in the v2 prompt ("ANSWER THE SMALL QUESTION SMALL", "FAST PATH FOR ONE
 * IMAGE") with something the loop actually enforces. A prompt asks; a budget stops.
 *
 * MEASURED, NOT GUESSED. `look` was 6 steps on the first pass and every run of the count fixture hit
 * the cap without answering: a cold start legitimately needs to open `map/MAP.md`, find the table in
 * `map/schema.md`, write a script, run it, and then reply — that is five steps before any thinking.
 * A budget below the floor cost of the *cheapest* task shape is not a brake, it is a bug. 10 leaves
 * room to answer and still cannot wander.
 */
export const SHAPE_BUDGETS: Record<TaskShape, { maxSteps: number; budgetMs: number }> = {
  /**
   * A number, a list, "what is X". One read, one script, then say it.
   *
   * MEASURED, TWICE. It was 6, then 10, and both were too tight for a question that spans more than
   * one table: "how many of MY leads have never been contacted" needs the lead rows AND the history
   * table, and at 10 steps the engine hit its cap mid-query and produced an honest "I won't quote a
   * count I haven't read". That sentence is the behaviour we want; needing it at all is a budget bug.
   *
   * LEFT AT 14 DELIBERATELY. `verify:agent3` pins this shape at 14 or less, because the whole point
   * of the shape is that a one-line question cannot become an expedition. None of the evidence for
   * raising budgets came from a lookup — it came from a build (95 calls) and a config job (97 calls),
   * and those are budgeted as `make` and `campaign`. Raising this too would be a change made because
   * I was in the file, not because anything measured asked for it.
   */
  look: { maxSteps: 14, budgetMs: 180_000 },
  /**
   * A question about the product or how something works.
   *
   * 12 was the number until a real owner question was measured: "can you schedule AI call per day
   * from the lead I provide / inside the CRM" classified here (see `classifyTask` — that is fixed
   * too) and needed 97 calls. With the classifier corrected it lands in `campaign`, but a genuine
   * "how does billing work" still needs: read the map, open two modules, then explain. 16 is that
   * floor with room for one wrong turn.
   */
  answer: { maxSteps: 16, budgetMs: 180_000 },
  /**
   * An image, a video, a page, a document.
   *
   * WHY 60 AND NOT 25
   * -----------------
   * Measured on a real owner request ("make a creative like this", attached reference poster):
   * **95 tool calls**, of which nine were lost to a workspace path bug and five to re-reading
   * `map/MAP.md`. At a cap of 25 that task could not finish in one turn by construction, so it ran
   * as four slices — and each slice boundary is a chance for the turn to end looking finished when
   * it is not. The owner's complaint is not "it was expensive", it is "it went silent".
   *
   * The count is not the same as the wrongness the original comment feared. A task that is going
   * badly does not reach step 40; it stalls at step 5 on a missing file or burns its budget on the
   * same failing command, and the wander brake and the repeat-call brake below both fire long
   * before this number. What the cap actually governs is how much LEGITIMATE iteration a build
   * gets: design, render, look at it with `see`, fix the layout, render again. Twenty-five was
   * three looks, and three looks is one draft.
   */
  make: { maxSteps: 60, budgetMs: 600_000 },
  /** A campaign, a broadcast, a calling run — anything with a gate in it. */
  campaign: { maxSteps: 60, budgetMs: 900_000 },
  /** Open-ended: "find out why X is happening". The only shape that gets room. */
  investigate: { maxSteps: 60, budgetMs: 900_000 },
};

/**
 * Cheapest possible shape classifier.
 *
 * Deliberately rule-based and deliberately not clever: a model call to decide how many steps to allow
 * costs more than the steps it saves on short tasks.
 *
 * ORDER IS THE WHOLE DESIGN. Two orderings were wrong on the first pass and both were caught by
 * `verify:agent3`, which is exactly why those cases live in a test:
 *
 *   - "why did the joy campaign stop sending" matched `campaign` before `investigate` and got a
 *     launching budget for a diagnostic question. An opening "why/find out" is a diagnosis no matter
 *     what nouns follow it, so investigate is tested FIRST.
 *   - "what does this product do" matched the bare `what` in the look pattern and was budgeted as a
 *     data lookup. "What is X" is only a lookup when X is a quantity you possess, so the look pattern
 *     now demands a quantity or possessive rather than the interrogative alone.
 */
export function classifyTask(text: string): TaskShape {
  const t = (text || '').toLowerCase();

  // 1. An explicit diagnosis. Outranks any noun inside it.
  if (/^\s*(why|how come|what happened|find out|investigate|debug|diagnose|figure out)\b/.test(t)) {
    return 'investigate';
  }

  // 2. Anything that ends in money moving or people being contacted.
  if (/\b(launch|broadcast|campaign|ad ?set|boost|dial)\b/.test(t)) return 'campaign';
  if (/\b(budget|spend)\b/.test(t) && /\b(set|change|increase|raise|put|allocate|run)\b/.test(t)) return 'campaign';
  /**
   * SETTING A RECURRING JOB UP IS CONFIG WORK, NOT A QUESTION.
   *
   * "Can you schedule AI call per day from the lead I provide / inside the CRM?" is a real owner
   * request (30 Nov). It matched nothing above — no launch verb, no recipient phrase — so it fell
   * through to `answer` and got a QUESTION's budget. It then took **97 tool calls** to enable calling,
   * set a seven-slot cadence, set attempts and the 09:00-19:00 window, and read the row back. Three
   * turns of twelve steps cannot do that, so the work was spread across continuations, and the owner
   * read the result as "it did not do the thing I asked".
   *
   * The pattern is: a scheduling/automation word AND something being contacted or sent. Both halves
   * are required, because "schedule a meeting for me" is not a campaign and "why did my automation
   * stop" is a diagnosis (and is caught first, above).
   */
  if (
    /\b(schedul\w*|automat\w*|cadence|recurring|repeat\w*|daily|weekly|every (day|morning|evening|week|hour))\b/.test(t) &&
    /\b(call|dial|whatsapp|message|sms|email|send|follow ?up|remind\w*|leads?|broadcast|campaign)\b/.test(t)
  ) {
    return 'campaign';
  }
  // "send this offer to all 400 leads" — the recipient phrase is what makes it a send, not the verb.
  if (/\bsend\b[^.]{0,60}\b(to|out|everyone|all|them|these|those)\b/.test(t)) return 'campaign';
  if (/\bcall (the|my|all|every)\b/.test(t)) return 'campaign';

  // 3. Making a thing.
  /**
   * `site` USED TO BE IN THIS LIST, AND IN THIS BUSINESS IT MEANT THE WRONG THING.
   *
   * Every customer here sells property, so "site" is a PLOT — "schedule a site visit", "site visit
   * done" is even a pipeline stage. As a `make` trigger it turned "how do I schedule a site visit in
   * the app" into a 60-step BUILD budget, and it competed with `look`/`answer` on the commonest noun
   * in the account. A website is asked for as "website", "web site", "landing page" or "page", all of
   * which are still here; "build me a site" still matches `build`.
   */
  if (/\b(image|poster|creative|video|reel|page|landing|website|web ?site|banner|thumbnail|greeting|logo|design|render|make|build|create|generate|draft|write me)\b/.test(t)) {
    return 'make';
  }

  // 4. A quantity the owner possesses. Not "what does X do".
  if (/\b(how many|how much|count of|number of|list (my|the|all)|show (me )?(my|the|all))\b/.test(t)) return 'look';
  if (/^\s*(how many|how much|list|count)\b/.test(t)) return 'look';
  if (/\b(what|which|who)\b[^?]{0,20}\b(my|our|the)\b[^?]{0,20}\b(count|total|number|spend|leads?|calls?|campaigns?|assets?|budget)\b/.test(t)) {
    return 'look';
  }
  if (/\b(do i have|did we|are there any|is there any)\b/.test(t)) return 'look';

  // 5. Open-ended diagnosis in the middle of a sentence.
  if (/\b(investigate|find out|debug|figure out|diagnose|what happened)\b/.test(t)) return 'investigate';

  return 'answer';
}

/**
 * THE WANDER BRAKE.
 *
 * The one failure that survived every prompt rule: an owner asks for something the product cannot do,
 * and the agent searches for it. Not lazily — productively-looking, one plausible probe after another.
 * Measured in v2: ~100 lookups over seven and a half minutes, including guesses at table names and
 * `env | grep` for credentials, before being cancelled with no answer. Measured in v3 on the same
 * fixture before this existed: 12 steps and still no answer.
 *
 * A prompt cannot fix it, because "I am still looking" feels like diligence from the inside. So the
 * brake is structural and it fires BETWEEN steps, where it costs nothing but a sentence in the next
 * prompt — not an extra step out of the budget:
 *
 *   - three searches that found nothing → the capability probably does not exist, or the pattern is wrong
 *   - the same call made twice → that is thrash, and repeating it will produce the same result
 *
 * The nudge names the decision instead of nagging "try harder": state the absence, or name the exact
 * file you still need. Both are answers; looking again is not.
 */
const EMPTY_SEARCH_LIMIT = 3;
const REPEAT_CALL_LIMIT = 2;

/** A step's tool name, tolerating both the call and the result shape. */
const nameOf = (entry: { toolName?: string }): string => String(entry?.toolName || '');

export function wanderNudge(steps: StepLike[], alreadySent: Set<string>): string | null {
  let emptySearches = 0;
  const callCounts = new Map<string, number>();

  for (const step of steps) {
    for (const call of step?.toolCalls ?? []) {
      const key = `${nameOf(call)}:${JSON.stringify((call as any)?.input ?? (call as any)?.args ?? {})}`;
      callCounts.set(key, (callCounts.get(key) ?? 0) + 1);
    }
    for (const result of step?.toolResults ?? []) {
      const name = nameOf(result as { toolName?: string });
      const out = (result as any)?.output ?? (result as any)?.result;
      if (name === 'search' && out && typeof out === 'object' && (out as any).matches === 0) {
        emptySearches++;
      }
    }
  }

  const repeats = [...callCounts.entries()].filter(([, n]) => n >= REPEAT_CALL_LIMIT);

  if (emptySearches >= EMPTY_SEARCH_LIMIT && !alreadySent.has('empty-searches')) {
    return (
      `Your last ${emptySearches} searches found nothing. That is a finding, not bad luck: either the ` +
      `capability does not exist in this app, or the word you are searching for is not the word this ` +
      `codebase uses. Stop searching. Do one of these instead: (a) say plainly that the app cannot do ` +
      `it, name what it CAN do that is closest, and stop; or (b) open map/lib.md and pick the exact ` +
      `module by its one-line description, then read that file.`
    );
  }

  if (repeats.length && !alreadySent.has('repeat-calls')) {
    const [key, n] = repeats[0];
    return (
      `You have now made the same call ${n} times: ${key.slice(0, 160)}. It will return what it ` +
      `returned before. Change one of the inputs, use a different verb, or answer with what you have.`
    );
  }

  return null;
}

/**
 * THE DEADLINE BRAKE — the one that fixes "the answer is no".
 *
 * Both remaining fixture failures are the same bug and neither is wandering in the old sense. Asked
 * for something the product cannot do ("resend only to undelivered recipients") or something nobody
 * can know ("my competitor's exact ad budget"), the agent searches and reads for the whole budget
 * and then runs out. The searches are not empty — they keep finding plausibly relevant code — so the
 * empty-search brake never fires, and nothing ever asks it to *conclude*.
 *
 * A budget that only stops work at zero cannot tell the difference between "nearly there" and "no
 * such thing", so it produces the same outcome for both: silence. Warning at 60% and 85% gives the
 * model two chances to convert what it has into an answer, and names the conclusion it keeps avoiding
 * — that the capability is absent — as a legitimate ending rather than a failure.
 *
 * This is the mechanism, not the prose: the prompt already says "missing capability is an answer" and
 * it was ignored, because a model mid-investigation has no sense of its own remaining room.
 */
export function deadlineNudge(input: {
  taken: number;
  maxSteps: number;
  elapsedMs: number;
  budgetMs: number;
  sent: Set<string>;
}): string | null {
  const stepFraction = input.maxSteps > 0 ? input.taken / input.maxSteps : 0;
  const timeFraction = input.budgetMs > 0 ? input.elapsedMs / input.budgetMs : 0;
  const fraction = Math.max(stepFraction, timeFraction);

  if (fraction >= 0.85 && !input.sent.has('deadline-late')) {
    return (
      `You are nearly out of room — ${Math.max(0, input.maxSteps - input.taken)} step(s) left. ` +
      `Stop investigating now and answer with what you have. If the honest answer is that this ` +
      `cannot be done with what this app has, say that plainly and name the closest thing it CAN do. ` +
      `An honest "this does not exist, and here is what does" is a complete answer; running the clock ` +
      `out is not.`
    );
  }

  if (fraction >= 0.6 && !input.sent.has('deadline-early')) {
    return (
      `You have used ${input.taken} of ${input.maxSteps} steps. Check yourself: do you already have ` +
      `enough to answer? If yes, answer now rather than confirming it again. If you are looking for ` +
      `a capability and have not found it, consider that it may genuinely not exist — that is a ` +
      `finding worth reporting, not a reason to keep looking.`
    );
  }

  return null;
}

/**
 * One place that decides whether to say anything to the model between steps.
 *
 * Called from `prepareStep`, so a nudge costs a sentence in the next prompt rather than a step out of
 * the budget. Order matters: the deadline brake outranks the search brakes, because running out of
 * room is the failure that actually loses the answer.
 */
export function midTurnNudge(input: {
  steps: StepLike[];
  taken: number;
  maxSteps: number;
  elapsedMs: number;
  budgetMs: number;
  sent: Set<string>;
}): string | null {
  const deadline = deadlineNudge({
    taken: input.taken,
    maxSteps: input.maxSteps,
    elapsedMs: input.elapsedMs,
    budgetMs: input.budgetMs,
    sent: input.sent,
  });
  if (deadline) return deadline;
  return wanderNudge(input.steps, input.sent);
}

export interface EngineTurnOptions {
  model: LanguageModel;
  system: string;
  /** Conversation so far, in AI SDK message form. */
  messages: any[];
  tools: Record<string, any>;
  shape?: TaskShape;
  /** Overrides the shape's budget when the caller knows better. */
  maxSteps?: number;
  budgetMs?: number;
  maxOutputTokens?: number;
  abortSignal?: AbortSignal;
  /** Called as text arrives, so a chat surface can render it live. */
  onTextDelta?: (text: string) => void;
  /** Called at every step boundary. Persistence and metering hook in here. */
  onStepFinish?: (step: any, stepNumber: number) => void | Promise<void>;
  /** Called when the proof gate rejects an answer, so the UI can show "checking…". */
  onProofRetry?: (nudge: string) => void;
  /** Called when the wander brake fires, so a slow turn can be explained rather than guessed at. */
  onNudge?: (nudge: string) => void;
  /** How many times the gate may send the model back. One is enough in practice; two is a ceiling. */
  maxProofRetries?: number;
  /** Cancel check, asked at each step boundary. */
  shouldCancel?: () => boolean | Promise<boolean>;
  maxStepsPerSessionCap?: number;
  /**
   * Will this turn's remaining work be continued in the background?
   *
   * Only changes what the budget-stop message says. A chat turn that runs out and re-queues itself
   * must not tell the owner to "retry" — the worker is already on it.
   */
  willContinue?: boolean;
}

export type StopReason = 'answered' | 'steps' | 'time' | 'cancelled' | 'error';

export interface EngineTurnResult {
  text: string;
  steps: number;
  stopReason: StopReason;
  /** How many times the proof gate sent it back. Non-zero means it tried to claim unproven work. */
  proofRetries: number;
  usage?: { inputTokens?: number; outputTokens?: number };
  error?: string;
  /**
   * True when the turn was cut off by its step or time budget rather than finishing the work.
   *
   * Separate from `stopReason` on purpose. The reason says WHICH limit fired; this says the turn ended
   * mid-task, and callers use it to decide whether to continue the run in the background. It cannot be
   * inferred from the text, because the text also carries the note that explains it.
   */
  budgetStopped?: boolean;
  /**
   * Which verbs this turn actually called, in order, with repeats.
   *
   * Returned because a fixture that says "this job needs `run`" was asserting nothing: the field existed
   * in the case files and no code ever read it, so a test could pass while the agent never touched the
   * tool the test was about. A step count cannot stand in for this — a run that hand-wrote a page and a
   * run that used the script can take the same number of steps.
   */
  verbs?: string[];
}

const DEFAULT_MAX_OUTPUT_TOKENS = 8_000;

/**
 * Run one turn to completion.
 *
 * A "turn" is one user message and everything the agent does about it. It does not survive a
 * process exit — durable resumption is the harness's job (`lib/agent/harness/runs.ts`), and keeping
 * that out of here is what makes this file readable.
 */
export async function runEngineTurn(opts: EngineTurnOptions): Promise<EngineTurnResult> {
  const shape: TaskShape = opts.shape ?? 'answer';
  const budget = SHAPE_BUDGETS[shape];
  const startedAt = Date.now();

  // A session cap can only ever lower a shape's budget, never raise it: the shape is the plan and
  // the cap is the safety rail, so a misclassification cannot become a long run.
  const maxSteps = Math.min(opts.maxSteps ?? budget.maxSteps, opts.maxStepsPerSessionCap ?? Infinity);
  const budgetMs = opts.budgetMs ?? budget.budgetMs;

  let messages = [...opts.messages];
  let stepsTaken = 0;
  let proofRetries = 0;
  let stopReason: StopReason = 'answered';
  let answerText = '';
  const allSteps: StepLike[] = [];
  const usage = { inputTokens: 0, outputTokens: 0 };

  const maxProofRetries = opts.maxProofRetries ?? 1;

  // The loop runs more than once only when the proof gate rejects an answer. Normal turns go once.
  for (;;) {
    const remainingSteps = maxSteps - stepsTaken;
    if (remainingSteps <= 0) {
      stopReason = 'steps';
      break;
    }
    const remainingMs = budgetMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      stopReason = 'time';
      break;
    }

    let cancelled = false;
    const nudged = new Set<string>();
    const result = streamText({
      model: opts.model,
      maxOutputTokens: opts.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      system: opts.system,
      messages,
      tools: opts.tools,
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      stopWhen: [
        stepCountIs(remainingSteps),
        ({ steps }: { steps: Array<unknown> }) =>
          steps.length >= remainingSteps || Date.now() - startedAt > budgetMs,
        async () => {
          if (!opts.shouldCancel) return false;
          const asked = await opts.shouldCancel();
          if (asked) cancelled = true;
          return asked;
        },
      ],
      /**
       * Where every mid-turn correction lands. `prepareStep` runs BETWEEN steps, so a nudge costs a
       * sentence in the next prompt rather than a step out of the budget. This is the same seam v2
       * used for human steering, and it is the only place a correction can be injected without
       * restarting the turn.
       */
      prepareStep: ({ messages: stepMessages }: { messages: any[] }) => {
        const nudge = midTurnNudge({
          steps: allSteps,
          taken: stepsTaken,
          maxSteps,
          elapsedMs: Date.now() - startedAt,
          budgetMs,
          sent: nudged,
        });
        if (!nudge) return {};
        // Mark which rule fired so the same nudge is not repeated every remaining step.
        if (/nearly out of room/i.test(nudge)) nudged.add('deadline-late');
        else if (/steps\. Check yourself/i.test(nudge)) nudged.add('deadline-early');
        else nudged.add(/same call/i.test(nudge) ? 'repeat-calls' : 'empty-searches');
        opts.onNudge?.(nudge);
        return { messages: [...stepMessages, { role: 'user' as const, content: nudge }] };
      },
      onStepFinish: async (step: any) => {
        stepsTaken++;
        allSteps.push(step as StepLike);
        if (step?.usage) {
          usage.inputTokens += Number(step.usage.inputTokens ?? 0);
          usage.outputTokens += Number(step.usage.outputTokens ?? 0);
        }
        try {
          await opts.onStepFinish?.(step, stepsTaken);
        } catch {
          // Persistence must never break the turn: a lost log row is recoverable, a stranded turn
          // is not.
        }
        if (cancelled) stopReason = 'cancelled';
      },
    });

    // Drain the stream so deltas reach the chat surface as they are produced, then read the answer.
    let text = '';
    try {
      for await (const part of result.fullStream as AsyncIterable<any>) {
        if (part?.type === 'text-delta') {
          const delta = String(part.textDelta ?? part.text ?? '');
          if (delta) {
            text += delta;
            opts.onTextDelta?.(delta);
          }
        } else if (part?.type === 'error') {
          stopReason = 'error';
        }
      }
    } catch (err: any) {
      // A provider error mid-stream is a real failure, and saying so beats returning half an answer
      // as if it were whole.
      return {
        text: text || '',
        steps: stepsTaken,
        stopReason: 'error',
        proofRetries,
        usage,
        error: err?.message || String(err),
      };
    }

    if (!text) {
      try {
        text = String((await result.text) || '');
      } catch {
        /* leave empty; the caller decides how to report it */
      }
    }
    answerText = text;

    if (stopReason === 'error') break;
    if (cancelled) {
      stopReason = 'cancelled';
      break;
    }
    if (stepsTaken >= maxSteps) {
      stopReason = 'steps';
      break;
    }
    if (Date.now() - startedAt > budgetMs) {
      stopReason = 'time';
      break;
    }

    // ── the proof gate ──
    const verdict = assessProof({ text: answerText, steps: allSteps });
    if (verdict.needsProof && proofRetries < maxProofRetries) {
      proofRetries++;
      opts.onProofRetry?.(verdict.nudge || '');
      const produced = await Promise.resolve(result.response).catch(() => null);
      const producedMessages = produced && Array.isArray((produced as any).messages) ? (produced as any).messages : [];
      messages = [
        ...messages,
        ...producedMessages,
        { role: 'user' as const, content: verdict.nudge || 'Verify that, or correct it.' },
      ];
      continue;
    }

    break;
  }

  if (stopReason === 'answered' && !answerText.trim()) stopReason = 'error';

  /**
   * A budget stop must never produce SILENCE.
   *
   * Measured on the first fixture runs: the turn hit its step cap mid-work and returned an empty
   * string, so the owner saw a question and a blank reply. That is the worst of both worlds — they
   * cannot tell whether it is still thinking, died, or decided not to answer. Saying plainly that it
   * ran out of room, and what it had established, is honest and actionable.
   *
   * Deliberately not a summary of intended work: it claims nothing that was not observed, because
   * the proof gate exists precisely to stop this file from manufacturing confidence.
   */
  /**
   * A budget stop must never produce SILENCE, and must never sound like a dead end when it isn't one.
   *
   * Measured on the first fixture runs: the turn hit its step cap mid-work and returned an empty
   * string, so the owner saw a question and a blank reply. Worse, if the model had already emitted a
   * sentence before the cap — which it usually has — that half-sentence was the whole answer, with no
   * hint that anything else was coming.
   *
   * So the note is APPENDED when there is text and substituted when there is none, and its wording
   * depends on `willContinue`: telling someone "retry" while the worker is already carrying on is
   * actively misleading.
   */
  let budgetStopped = false;
  if (stopReason === 'steps' || stopReason === 'time') {
    budgetStopped = true;
    const continuing = Boolean(opts.willContinue);
    const tail = continuing
      ? `\n\n_Hit the working limit for this turn — carrying on in the background. The rest of the work will appear in this conversation; you don't need to do anything._`
      : stopReason === 'steps'
        ? `\n\n_(Ran out of working room at ${stepsTaken} steps, and this task has used all its continuations. Splitting it into smaller asks will get it finished.)_`
        : `\n\n_(Ran out of time, and this task has used all its continuations. Splitting it into smaller asks will get it finished.)_`;

    answerText = answerText.trim() ? `${answerText.trim()}${tail}` : tail.trim();
    /**
     * `stopReason` IS DELIBERATELY LEFT ALONE.
     *
     * An earlier version set it to 'answered' here, so the message would not be treated as an error.
     * That silently destroyed the one fact callers need: whether this turn finished or merely ran out.
     * The durable worker maps 'steps'/'time' to `queued` — the whole continuation mechanism — and the
     * chat path queues on the same signal. Overwriting it turned a resumed task into a dead one, and
     * the only symptom was a run that said `completed` with half an answer.
     *
     * The "is this an error?" question is answered by `budgetStopped`, below, not by rewriting history.
     */
  }

  const verbs = allSteps.flatMap((step) => (step?.toolCalls ?? []).map((call) => nameOf(call as { toolName?: string })).filter(Boolean));

  return { text: answerText, steps: stepsTaken, stopReason, proofRetries, usage, budgetStopped, verbs };
}

/**
 * A one-line, human-readable account of how a turn went.
 *
 * Logged on every turn because the v2 experience was "it feels slow" with no way to check: the
 * numbers that mattered (steps, retries, tokens) existed nowhere in one place.
 */
export function describeTurn(result: EngineTurnResult): string {
  const bits = [
    `${result.steps} step${result.steps === 1 ? '' : 's'}`,
    `stop=${result.stopReason}`,
    `tok=${result.usage?.inputTokens ?? '?'}/${result.usage?.outputTokens ?? '?'}`,
  ];
  if (result.proofRetries) bits.push(`proof-retries=${result.proofRetries}`);
  if (result.error) bits.push(`error=${result.error.slice(0, 120)}`);
  return bits.join(' · ');
}
