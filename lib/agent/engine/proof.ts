/**
 * The proof gate — the difference between an agent that is useful and one that lies.
 *
 * THE FAILURE THIS EXISTS FOR
 * ---------------------------
 * The complaint that started this rebuild was not "it is slow". It was "it runs for a long time and
 * does not accomplish anything": the agent finishes, says the campaign is live, and nothing is live.
 * Every downstream problem follows from that one — the owner cannot tell a real success from an
 * invented one, so they stop trusting all of them.
 *
 * A model cannot be asked to be honest in a prompt, because "did it work" is not something it knows.
 * What it knows is what its tools told it. So the gate asks a structural question instead:
 *
 *   You claimed something happened. Did anything you actually ran prove it?
 *
 * If the answer is no, the run is not finished — the loop injects the contradiction and makes the
 * model either verify or retract. That is a check on the transcript, not on the model's conscience.
 *
 * WHAT COUNTS AS EVIDENCE
 * -----------------------
 * In this architecture the strongest evidence is a `run` that exited 0, because that ran the real
 * code against the real system. `write`/`edit` prove a file exists. A claim with none of those is
 * exactly the pattern that produced "I've launched your campaign" with no campaign.
 *
 * Deliberately NOT included: the model's own restatement, an `ask` answer, or a `search`. None of
 * them touch the world.
 */
import { VERB_NAMES } from './verbs';

/** Phrasing that asserts something now exists, has happened, or is running. */
const COMPLETION_CLAIMS: RegExp[] = [
  /\b(?:I|we)(?:'ve| have| have just| just)?\s+(?:now\s+)?(?:created|launched|published|sent|scheduled|saved|uploaded|generated|built|made|set up|deployed|booked|added|updated|deleted|paused|resumed|activated|connected|changed|fixed|posted|rendered|generated)\b/i,
  /\b(?:has|have)\s+been\s+(?:created|launched|published|sent|scheduled|saved|uploaded|generated|built|deployed|added|updated|booked|posted|rendered)\b/i,
  /\b(?:is|are)\s+now\s+(?:live|active|running|published|scheduled|saved)\b/i,
  /\b(?:successfully|it(?:'s| is))\s+(?:done|completed|launched|created|published|sent|live)\b/i,
  /\b(?:your|the)\s+(?:campaign|page|post|video|image|broadcast|ad|form|audience|sequence|flow|site)\s+(?:is|are)\s+(?:live|active|running|published|ready|scheduled)\b/i,
];

/** "It is done" in the abstract, which is just as much a claim. */
const SHORT_COMPLETIONS = /^(?:done|all done|finished|completed|it'?s done)\b/i;

export function claimsCompletion(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed) return false;
  if (COMPLETION_CLAIMS.some((p) => p.test(trimmed))) return true;
  return SHORT_COMPLETIONS.test(trimmed);
}

/** The tools whose successful use is real evidence that something happened. */
const EVIDENCE_VERBS = new Set(['run', 'write', 'edit']);

export interface StepLike {
  toolCalls?: Array<{ toolName?: string; args?: unknown; input?: unknown }>;
  toolResults?: Array<{ toolName?: string; output?: unknown; result?: unknown }>;
  [key: string]: unknown;
}

export interface ProofVerdict {
  /** True when the loop must go another round before accepting the answer. */
  needsProof: boolean;
  /** Why, in words the model can act on. Becomes the injected contradiction. */
  nudge?: string;
}

function callName(call: { toolName?: string }): string {
  return String(call?.toolName || '');
}

/**
 * Did any step contain a tool call that actually touched the world and succeeded?
 *
 * EVIDENCE COMES FROM RESULTS, NOT FROM CALLS. The first version counted a `run` as evidence because
 * the model had *called* `run`, which meant "I fixed it" straight after a non-zero exit passed the
 * gate — the exact claim this whole file exists to stop. A call is an intention; only its result is
 * a fact.
 */
function evidenceIn(steps: StepLike[]): { ran: boolean; failed: boolean } {
  let ran = false;
  let failed = false;
  for (const step of steps) {
    for (const result of step?.toolResults ?? []) {
      const name = callName(result as { toolName?: string });
      if (!EVIDENCE_VERBS.has(name)) continue;
      const output = (result as any)?.output ?? (result as any)?.result;
      const explicitlyFailed = Boolean(output && typeof output === 'object' && (output as any).ok === false);
      if (explicitlyFailed) failed = true;
      else ran = true;
    }
  }
  return { ran, failed };
}

/**
 * Judge the assistant's closing message against what its own tools actually returned.
 *
 * Two rules, both drawn from failures seen in production:
 *
 *   1. A completion claim with no successful `run`/`write`/`edit` anywhere in the run.
 *   2. A completion claim whose most recent evidence was a FAILING command — "I fixed it" straight
 *      after a non-zero exit is the most corrosive variant, because the transcript looks like work.
 *
 * A third case is deliberately NOT gated: an honest negative ("I could not — the app has no tool
 * for that"). Making the model prove a failure would push it to invent a success.
 */
export function assessProof(input: { text: string; steps: StepLike[] }): ProofVerdict {
  const text = input.text || '';
  if (!claimsCompletion(text)) return { needsProof: false };

  const { ran, failed } = evidenceIn(input.steps);

  if (!ran && !failed) {
    return {
      needsProof: true,
      nudge:
        'You just reported that something was done, but nothing you ran in this turn proves it — no ' +
        'command succeeded, no file was written. Either go and do it and show the real result, or ' +
        'correct your message to say what actually happened. Do not repeat the claim without evidence.',
    };
  }

  // A success claim whose only evidence FAILED. "I fixed it" after a non-zero exit is the most
  // corrosive variant, because the transcript looks like work.
  if (failed && !ran) {
    return {
      needsProof: true,
      nudge:
        'You reported success, but the last thing you ran failed (non-zero exit or an error result). ' +
        'Read the error you were given, fix the actual cause, and run it again — or tell the person it ' +
        'did not work and why.',
    };
  }

  return { needsProof: false };
}

/** Sanity check used by the verifier script: every verb is either evidence or clearly not. */
export function evidenceVerbList(): string[] {
  return VERB_NAMES.filter((n) => EVIDENCE_VERBS.has(n));
}
