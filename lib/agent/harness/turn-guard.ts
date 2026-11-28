/**
 * TURN GUARDS — the rules that stop a turn going rogue, enforced in code.
 *
 * WHY THIS IS NOT IN THE PROMPT
 * The instruction book already says "do not explore the table to work it out", "never cross-check one
 * number with a second reporting tool", "fix the column in ONE retry". Measured against production:
 * a session probed six tables with four wrong column guesses in a row, and another called
 * `build_ad_creative_prompt` five times. Prose persuades; a wrapper refuses. So the three failures
 * that cost the most are now structural:
 *
 *  1. TOOL RESULTS HAVE A BUDGET. One `call_tool` returned 57,678 characters (~14,400 tokens) and
 *     every later step of that turn re-sent it. Results are trimmed at the boundary with a marker
 *     that says what was cut and how to ask for less.
 *
 *  2. THE SAME CALL THREE TIMES IS REFUSED, with the first result handed back instead of running it
 *     again. Retrying an identical call is not research; it is a loop.
 *
 *  3. FRUITLESS PROBES ARE COUNTED. "is not a column", "is not a table", "arguments did not match"
 *     are the signature of an agent feeling around a schema. After the third, every subsequent
 *     result carries a blunt instruction to stop guessing and answer with what it has.
 *
 * Everything here is per-turn state created by the entry point, the same pattern as the turn
 * deadline and the usage meter.
 */

/** Results larger than this are trimmed before they enter the conversation. */
export const TOOL_RESULT_BUDGET_CHARS = 2_000;
/** Items kept from an oversized array before it is summarised. */
const KEEP_ARRAY_ITEMS = 3;
/** Identical (name + arguments) calls allowed in one turn before the fourth is refused. */
const SAME_CALL_LIMIT = 3;
/** Failed schema probes allowed before every later result is told to stop. */
const FRUITLESS_LIMIT = 3;

/** Errors that mean "you guessed a name that does not exist", not "the thing failed". */
const FRUITLESS_PATTERNS = [
  /is not a column/i,
  /is not a table/i,
  /arguments did not match/i,
  /no tool named/i,
  /nonexisting field/i,
  /unknown (column|field|table)/i,
  /not a column this tool can read/i,
  /nothing matched/i,
];

export function looksFruitless(output: unknown): boolean {
  if (!output || typeof output !== 'object') return false;
  let text = '';
  try {
    text = JSON.stringify(output).slice(0, 4_000);
  } catch {
    return false;
  }
  return FRUITLESS_PATTERNS.some((re) => re.test(text));
}

/** Stable key for "the same call": name plus its arguments, order-insensitively. */
export function callKey(name: string, args: unknown): string {
  const stable = (value: any, depth = 0): any => {
    if (depth > 4 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => stable(v, depth + 1));
    return Object.keys(value)
      .sort()
      .reduce((acc: Record<string, any>, k) => {
        acc[k] = stable(value[k], depth + 1);
        return acc;
      }, {});
  };
  try {
    return `${name}:${JSON.stringify(stable(args ?? {}))}`.slice(0, 500);
  } catch {
    return `${name}:?`;
  }
}

/**
 * Trim one tool result to a size the conversation can afford, and say what was trimmed.
 *
 * Shrinking is done structurally where possible (a big array becomes a short array plus a note)
 * because a truncated JSON string is unreadable to the model, whereas a shorter array is a fact.
 */
export function budgetToolResult(name: string, output: unknown, limit = TOOL_RESULT_BUDGET_CHARS): unknown {
  if (output === undefined || output === null) return output;

  let serialised = '';
  try {
    serialised = JSON.stringify(output);
  } catch {
    return output;
  }
  if (serialised.length <= limit) return output;

  const note = (kept: number, total: number) =>
    `showing ${kept} of ${total}; narrow the query (a filter, a date range, a smaller limit) rather than asking for everything`;

  if (typeof output === 'object') {
    const clone: any = Array.isArray(output) ? [...output] : { ...(output as Record<string, any>) };

    // Trim the biggest array wherever it lives (one level deep, which is where listings live).
    let trimmedAny = false;
    const trimArray = (holder: any, key: string) => {
      const value = holder[key];
      if (!Array.isArray(value) || value.length <= KEEP_ARRAY_ITEMS) return;
      const total = value.length;
      holder[key] = value.slice(0, KEEP_ARRAY_ITEMS);
      holder[`${key}_truncated`] = note(KEEP_ARRAY_ITEMS, total);
      trimmedAny = true;
    };

    if (Array.isArray(clone)) {
      const total = clone.length;
      const short = clone.slice(0, KEEP_ARRAY_ITEMS);
      short.push({ _truncated: note(KEEP_ARRAY_ITEMS, total) } as any);
      return { tool: name, rows: short };
    }

    for (const key of Object.keys(clone)) trimArray(clone, key);
    for (const key of Object.keys(clone)) {
      const inner = clone[key];
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        for (const innerKey of Object.keys(inner)) trimArray(inner, innerKey);
      }
    }

    if (trimmedAny && JSON.stringify(clone).length <= limit * 2) return clone;

    // Still too big: keep the shape, drop the payload.
    const keys = Object.keys(clone).slice(0, 24);
    const skeleton: Record<string, unknown> = {};
    for (const k of keys) {
      const v = clone[k];
      skeleton[k] =
        typeof v === 'string' && v.length > 160 ? `${v.slice(0, 160)}…` : v;
    }
    skeleton._truncated = `this result was ${serialised.length} characters, over the ${limit}-character budget; ` +
      'only the first fields are shown. Ask for a narrower query or a smaller limit to see the rest.';
    return skeleton;
  }

  return {
    tool: name,
    _truncated: `this result was ${serialised.length} characters, over the ${limit}-character budget`,
    preview: String(output).slice(0, limit),
  };
}

export interface GuardRefusal {
  blocked: true;
  error: string;
  hint: string;
  previousResult?: unknown;
}

export interface TurnGuardState {
  /** How many times each identical call has been made this turn. */
  counts: Map<string, number>;
  /** The first result of each identical call, so a repeat can be answered instead of rerun. */
  firstResults: Map<string, unknown>;
  fruitless: number;
}

export function createTurnGuardState(): TurnGuardState {
  return { counts: new Map(), firstResults: new Map(), fruitless: 0 };
}

/**
 * Decide whether this call may run, and how its result should be shaped.
 *
 * `before` returns a refusal instead of executing when the call is a proven loop.
 * `after` records the outcome, trims it, and appends the stop-guessing warning when earned.
 */
export function createTurnGuard(state: TurnGuardState = createTurnGuardState()) {
  return {
    /** Returns null when the call may proceed, or a refusal payload when it may not. */
    before(name: string, args: unknown): GuardRefusal | null {
      const key = callKey(name, args);
      const seen = state.counts.get(key) ?? 0;
      if (seen >= SAME_CALL_LIMIT) {
        const previous = state.firstResults.get(key);
        console.warn(`[turn-guard] refused a repeat of ${name} (${seen + 1}th identical call)`);
        return {
          blocked: true,
          error: `You have already called ${name} with these exact arguments ${seen} times this turn. It will not be run again.`,
          hint:
            'The result is in this conversation. Use it, narrow the arguments, or answer with what you have — ' +
            'repeating an identical call cannot produce a different answer.',
          ...(previous !== undefined ? { previousResult: previous } : {}),
        };
      }
      state.counts.set(key, seen + 1);
      return null;
    },

    /** Shape a result for the conversation, and record what it taught us. */
    after(name: string, args: unknown, output: unknown): unknown {
      const key = callKey(name, args);
      if (!state.firstResults.has(key)) state.firstResults.set(key, output);

      if (looksFruitless(output)) {
        state.fruitless += 1;
      }

      const budgeted = budgetToolResult(name, output);

      if (state.fruitless >= FRUITLESS_LIMIT) {
        const warning =
          `STOP GUESSING. ${state.fruitless} calls this turn failed because a name, column or argument did ` +
          'not exist. Do not probe another one. Answer the owner now with what you have, and name exactly ' +
          'what you could not read.';
        if (budgeted && typeof budgeted === 'object' && !Array.isArray(budgeted)) {
          return { ...(budgeted as Record<string, unknown>), _guard: warning };
        }
        return { result: budgeted, _guard: warning };
      }

      return budgeted;
    },

    state,
  };
}
