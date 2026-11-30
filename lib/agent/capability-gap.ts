/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows are untyped here (stale generated types). */
/**
 * Capability-gap tracking.
 *
 * THE PROBLEM THIS SOLVES
 * ----------------------
 * Every failure the owner found was the same shape: the agent said "I can't do that", which is the
 * product admitting a gap — and nothing recorded it. So the gap was discovered by the customer,
 * reported by hand, and fixed one at a time. The owner's question was the right one: "how many such
 * cases would I keep telling you about?"
 *
 * WHAT THIS DOES
 * --------------
 * Every refusal the agent makes, and every capability error a tool raises, becomes a row in
 * `agent_events` with `event_type = 'CAPABILITY_GAP'`. That table already exists and already has the
 * columns needed (user_id, payload, created_at), so this needed no migration — and it means the same
 * gap asked for by five customers is five votes in one query instead of five support messages.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 * --------------------------------
 * It never throws and never changes the answer the user gets. Tracking a gap must not turn into a
 * new way for the agent to fail; the refusal is still returned exactly as before, and a logging
 * failure is swallowed.
 */

export const CAPABILITY_GAP_EVENT = 'CAPABILITY_GAP';

export type GapSurface =
  | 'flow'
  | 'whatsapp'
  | 'ads'
  | 'media'
  | 'crm'
  | 'call'
  | 'page'
  | 'unknown';

export interface CapabilityGap {
  userId: string;
  /** Which part of the product refused. */
  surface: GapSurface;
  /** The machine reason code, e.g. `unknown_trigger`, `needs_booking_trigger`, `empty_email`. */
  reason: string;
  /** What the user actually asked for, in their words where we have them. */
  ask: string;
  /** What the product said, verbatim — this is the sentence the owner should read. */
  refusal: string;
  /** Anything else worth having when triaging. */
  detail?: Record<string, unknown>;
}

/**
 * Record one gap. Best-effort by design.
 *
 * Returns the row id when it landed, or null — the caller ignores both. Nothing about the user's
 * request depends on this succeeding.
 */
export async function recordCapabilityGap(
  supabase: any,
  gap: CapabilityGap,
): Promise<string | null> {
  try {
    const { data, error } = await supabase
      .from('agent_events')
      .insert({
        user_id: gap.userId,
        event_type: CAPABILITY_GAP_EVENT,
        // Scheduled now so an ops board can sort by recency without joining created_at.
        scheduled_for: new Date().toISOString(),
        status: 'logged',
        payload: {
          surface: gap.surface,
          reason: gap.reason,
          ask: String(gap.ask || '').slice(0, 900),
          refusal: String(gap.refusal || '').slice(0, 900),
          ...(gap.detail || {}),
          recordedAt: new Date().toISOString(),
        },
      })
      .select('id')
      .maybeSingle();
    if (error) {
      console.warn('[capability-gap] could not record:', error.message);
      return null;
    }
    return (data as any)?.id ?? null;
  } catch (err: any) {
    console.warn('[capability-gap] could not record:', err?.message || err);
    return null;
  }
}

/**
 * Read the gaps back out.
 *
 * The log was write-only: every refusal became an `agent_events` row, and the only way to read them
 * was for a super admin to call `GET /api/agent/capability-gaps` and ask. Nothing on a schedule ever
 * looked, so "what are users failing at?" was answerable only if somebody remembered to ask — which
 * is the same failure this whole module exists to prevent, one level up.
 *
 * This is the reader the periodic report uses. It never throws: a monitoring read must not become a
 * new way for the report to fail.
 */
export async function readCapabilityGaps(
  supabase: any,
  userId: string,
  days = 14,
): Promise<Array<{ reason: string; surface: string; ask: string; createdAt: string }>> {
  try {
    const since = new Date(Date.now() - Math.max(1, days) * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabase
      .from('agent_events')
      .select('payload, created_at')
      .eq('user_id', userId)
      .eq('event_type', CAPABILITY_GAP_EVENT)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(500);
    if (error || !Array.isArray(data)) return [];
    return data.map((row: any) => ({
      reason: String(row?.payload?.reason ?? 'unknown'),
      surface: String(row?.payload?.surface ?? 'unknown'),
      ask: String(row?.payload?.ask ?? ''),
      createdAt: String(row?.created_at ?? row?.payload?.recordedAt ?? ''),
    }));
  } catch {
    return [];
  }
}

/**
 * The questions an ops board asks, answered in one place — so "what are users hitting?" is a query
 * rather than an archaeology exercise.
 */
export function summariseGaps(
  rows: Array<{ payload?: any; created_at?: string; user_id?: string }>,
): Array<{ reason: string; surface: string; count: number; lastSeen: string; example: string }> {
  const byKey = new Map<string, { reason: string; surface: string; count: number; lastSeen: string; example: string }>();
  for (const row of rows) {
    const payload = row?.payload || {};
    const reason = String(payload.reason || 'unknown');
    const surface = String(payload.surface || 'unknown');
    const key = `${surface}::${reason}`;
    const seen = String(row?.created_at || payload.recordedAt || '');
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
      if (seen > existing.lastSeen) existing.lastSeen = seen;
    } else {
      byKey.set(key, {
        reason,
        surface,
        count: 1,
        lastSeen: seen,
        example: String(payload.ask || '').slice(0, 160),
      });
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count);
}
