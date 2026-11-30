/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows are untyped here (stale generated types). */
/**
 * "What are our users asking the agent for that it cannot do?"
 *
 * Reads the CAPABILITY_GAP rows that `lib/agent/capability-gap.ts` writes whenever the agent refuses
 * a request or a tool hits a capability error, and returns them grouped by reason with counts — so
 * the answer is a ranked list, not a search through chat logs.
 *
 *   GET /api/agent/capability-gaps?days=14
 *
 * Access: the caller sees gaps recorded against their own account. A platform admin can pass
 * `?all=1` to see every account's gaps, which is the view that answers "what is the product missing
 * for everybody" rather than "what did one customer hit".
 */

import { NextResponse } from 'next/server';
import { requireUser, serviceAdmin } from '@/utils/route-auth';
import { CAPABILITY_GAP_EVENT, summariseGaps } from '@/lib/agent/capability-gap';

export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const caller = await requireUser(req);
  if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const admin = serviceAdmin();
  const url = new URL(req.url);
  const wantsAll = url.searchParams.get('all') === '1';
  const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days') || 14)));

  let isPlatformAdmin = false;
  if (wantsAll) {
    try {
      const { data } = await admin.from('profiles').select('role, email').eq('id', caller.id).maybeSingle();
      const role = String((data as any)?.role || '').toLowerCase();
      const email = String((data as any)?.email || caller.email || '').toLowerCase();
      isPlatformAdmin = role === 'super_admin' || email === 'rchopra489@gmail.com';
    } catch {
      isPlatformAdmin = false;
    }
    if (!isPlatformAdmin) {
      return NextResponse.json(
        { error: "Only a Super Admin can read every account gaps view. Drop ?all=1 for your own." },
        { status: 403 },
      );
    }
  }

  const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

  let query = admin
    .from('agent_events')
    .select('id, user_id, payload, created_at, status')
    .eq('event_type', CAPABILITY_GAP_EVENT)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(2000);
  if (!wantsAll) query = query.eq('user_id', caller.id);

  const { data, error } = await query;
  if (error) {
    return NextResponse.json({ error: `could not read capability gaps: ${error.message}` }, { status: 500 });
  }

  const rows = (data ?? []) as any[];
  const summary = summariseGaps(rows);

  // Per-account counts, so a platform admin can see whether one tenant is hitting everything.
  const perAccount = new Map<string, number>();
  for (const row of rows) {
    const key = String(row.user_id || 'unknown');
    perAccount.set(key, (perAccount.get(key) || 0) + 1);
  }

  return NextResponse.json({
    success: true,
    windowDays: days,
    scope: wantsAll ? 'all-accounts' : 'own-account',
    total: rows.length,
    /** Ranked by how often it happened. This is the fix-it list. */
    byReason: summary,
    byAccount: [...perAccount.entries()]
      .map(([userId, count]) => ({ userId, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 25),
    latest: rows.slice(0, 20).map((row) => ({
      at: row.created_at,
      surface: row.payload?.surface ?? null,
      reason: row.payload?.reason ?? null,
      ask: row.payload?.ask ?? null,
      refusal: row.payload?.refusal ?? null,
    })),
    hint:
      rows.length === 0
        ? 'No gaps recorded in this window. Every agent refusal writes one, so an empty list means nothing was refused.'
        : 'Fix the top reason first: it is the largest share of what users are actually asking for.',
  });
}
