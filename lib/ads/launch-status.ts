/**
 * LAUNCH STATUS — the one place that decides whether what we create is armed.
 *
 * WHY THIS EXISTS
 * ---------------
 * Measured 2 Dec 2026, from the agent's own run log: asked to build a four-campaign funnel
 * "every campaign, ad set and ad created paused", the agent could not, and stopped. Not
 * because the intent was unsupported — `utils/campaign-processor.ts` has honoured an
 * explicit `status: 'PAUSED'` at all three levels for a while — but because the launch
 * route's job payload is an allow-list that never carried the caller's status through. So
 * everything it could reach launched ACTIVE, and "paused" was unreachable from the only
 * door the agent is allowed to knock on.
 *
 * Worse, `/api/meta-ads/launch-remarketing` hardcoded `status: 'ACTIVE'` at all three
 * levels, so a retargeting launch could never be staged at all.
 *
 * WHY A RESOLVER AND NOT A BOOLEAN
 * --------------------------------
 * "Paused" arrives from a UI checkbox, a saved plan, a curl body or an agent tool call, and
 * each spells it differently. Silently defaulting an unrecognised value to ACTIVE is how a
 * funnel that was meant to be staged goes live: a typo becomes a spend. So an unrecognised
 * value is REFUSED here, loudly, and the default is explicit rather than incidental.
 */

export type LaunchStatus = 'ACTIVE' | 'PAUSED';

export interface LaunchStatusResolution {
  status: LaunchStatus;
  /** True when the caller actually said something about it. */
  stated: boolean;
  /** Set when the caller said something we could not honour — the request must fail. */
  rejection?: string;
}

const TRUTHY = new Set(['true', '1', 'yes', 'y', 'on']);
const FALSY = new Set(['false', '0', 'no', 'n', 'off']);

/** Read a status out of any of the shapes a caller may use. */
export function resolveLaunchStatus(input: unknown, fallback: LaunchStatus = 'ACTIVE'): LaunchStatusResolution {
  if (input === null || input === undefined) return { status: fallback, stated: false };

  // A bare boolean or "true"/"false" — `startPaused: true`, `paused: "false"`.
  if (typeof input === 'boolean') {
    return { status: input ? 'PAUSED' : 'ACTIVE', stated: true };
  }
  if (typeof input === 'string') {
    const value = input.trim().toLowerCase();
    if (value === '') return { status: fallback, stated: false };
    if (value === 'paused') return { status: 'PAUSED', stated: true };
    if (value === 'active' || value === 'live') return { status: 'ACTIVE', stated: true };
    if (TRUTHY.has(value)) return { status: 'PAUSED', stated: true };
    if (FALSY.has(value)) return { status: 'ACTIVE', stated: true };
    return {
      status: fallback,
      stated: false,
      rejection: `Launch status ${JSON.stringify(input)} is not one this app understands. Use "PAUSED" or "ACTIVE". Nothing was created.`,
    };
  }

  if (typeof input === 'object') {
    const record = input as Record<string, unknown>;
    for (const key of ['status', 'startStatus', 'start_status']) {
      if (typeof record[key] === 'string' && record[key]) {
        return resolveLaunchStatus(record[key], fallback);
      }
    }
    for (const key of ['startPaused', 'paused', 'start_paused']) {
      if (record[key] !== undefined) return resolveLaunchStatus(record[key], fallback);
    }
    return { status: fallback, stated: false };
  }

  return {
    status: fallback,
    stated: false,
    rejection: `Launch status ${JSON.stringify(input)} is not a shape this app understands. Nothing was created.`,
  };
}

/**
 * Resolve from a request body, looking at both a nested `launch` object and the top level.
 *
 * Order matters: an explicit `status`/`startPaused` anywhere beats the default, so a caller
 * that says "paused" is never silently launched live.
 */
export function resolveLaunchStatusFromBody(body: unknown, fallback: LaunchStatus = 'ACTIVE'): LaunchStatusResolution {
  if (!body || typeof body !== 'object') return { status: fallback, stated: false };
  const record = body as Record<string, unknown>;

  const candidates: unknown[] = [];
  const nested = record.launch ?? record.launchOptions ?? record.options;
  if (nested && typeof nested === 'object') candidates.push(nested);
  candidates.push(record);

  for (const candidate of candidates) {
    const resolution = resolveLaunchStatus(candidate, fallback);
    if (resolution.rejection) return resolution;
    if (resolution.stated) return resolution;
  }
  return { status: fallback, stated: false };
}

/** True when this resolution is safe to act on. */
export function isLaunchStatusUsable(resolution: LaunchStatusResolution): boolean {
  return !resolution.rejection;
}
