import type { SupabaseClient } from '@supabase/supabase-js';

/**
 * THE FAST LANE: answers that do not need the workshop.
 *
 * THE MEASURED PROBLEM
 * --------------------
 * "What business am I looking at, and how many leads do I have?" took **12 tool calls and 92 seconds**, because
 * the engine boots a per-user sandbox — a copy of the whole app with its dependencies — before it can say a
 * word. That question needs two table reads. It was paying ninety seconds for the privilege of a shell it
 * never used.
 *
 * Asked "how is my last broadcast doing", the same: a minute of provisioning to run one SQL-shaped query.
 *
 * WHAT THIS IS
 * ------------
 * A deliberately tiny set of doors. Each one recognises a request it can answer from the database, answers it
 * in one or two queries, and returns text. No sandbox, no model call, no tool loop. If a request does not
 * match a door exactly, this returns null and the full engine runs as before — so the ceiling (an agent that
 * can do something nobody anticipated) is untouched, and only the floor gets faster.
 *
 * The doors are matched on the SHAPE of the question, and the business/limit words are deliberately narrow:
 * a "how many" that also says "create", "launch", "send" or "make" is work, not a question, and goes to the
 * engine.
 */

export interface FastAnswer {
  /** Which door answered, for the server log. */
  door: 'account-snapshot' | 'broadcast-why';
  text: string;
}

const WORK_WORDS =
  /\b(create|launch|send|make|build|write|draft|design|generate|call|dial|pause|resume|start|stop|schedule|set ?up|add|delete|remove|update|change|raise|increase|reduce|import|export)\b/i;

const SNAPSHOT_SHAPE =
  /\b(how many|how much|what business|which business|who am i|my account|account overview|snapshot|full picture|pipeline|leads do i have|leads have i|status of my|what do i have|breakdown)\b/i;

const BROADCAST_WHY_SHAPE =
  /\bwhy\b[\s\S]{0,40}\b(broadcast|campaign|message|messages|send|sends|fail|failed|failures?)\b|\b(broadcast|campaign)\b[\s\S]{0,30}\b(fail|failed|failures?)\b/i;

export function classifyFastLane(prompt: string): FastAnswer['door'] | null {
  const text = String(prompt || '').trim();
  if (text.length < 8 || text.length > 400) return null;
  // A question that also asks for work is work: the engine decides, not this.
  if (WORK_WORDS.test(text)) return null;
  if (BROADCAST_WHY_SHAPE.test(text)) return 'broadcast-why';
  if (SNAPSHOT_SHAPE.test(text)) return 'account-snapshot';
  return null;
}

const money = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `₹${Math.round(Number(n)).toLocaleString('en-IN')}`;

async function count(supabase: SupabaseClient, table: string, userId: string, apply?: (q: any) => any) {
  let query = supabase.from(table).select('id', { count: 'exact', head: true }).eq('user_id', userId);
  if (apply) query = apply(query);
  const { count: value } = await query;
  return value ?? 0;
}

/** Business, catalogue, pipeline and delivery in one answer — the "where do I stand" question. */
async function accountSnapshot(supabase: SupabaseClient, userId: string): Promise<string> {
  const [{ data: profile }, { data: properties }, { data: stageRows }, { data: broadcasts }, { data: calls }] = await Promise.all([
    supabase.from('profiles').select('business_name, industry, address, credits, calling_credits').eq('id', userId).maybeSingle(),
    supabase.from('properties').select('title, price, status').eq('user_id', userId).limit(200),
    supabase.from('leads').select('pipeline_stage').eq('user_id', userId).limit(5000),
    supabase
      .from('whatsapp_broadcasts')
      .select('title, status, total_recipients, sent_count, failed_count, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(3),
    supabase.from('call_logs').select('status').eq('user_id', userId).limit(5000),
  ]);

  const stages: Record<string, number> = {};
  for (const row of (stageRows ?? []) as any[]) {
    const key = String(row.pipeline_stage || 'New');
    stages[key] = (stages[key] ?? 0) + 1;
  }
  const total = (stageRows ?? []).length;
  const catalogue = (properties ?? []) as any[];
  /**
   * Brochure prices are written "₹82 L" and "₹1.24 Cr", so reading the digits alone turned ₹1.05 Cr into "₹1"
   * and the answer read "₹1 to ₹82". Convert the unit for comparison, then print back the same shorthand.
   */
  const toRupees = (raw: unknown): number => {
    const text = String(raw ?? '').toLowerCase().replace(/,/g, '');
    const value = Number((text.match(/[\d.]+/) || [''])[0]);
    if (!Number.isFinite(value) || value <= 0) return 0;
    if (/\bcr\b|crore/.test(text)) return value * 10000000;
    if (/\bl\b|lakh|lac/.test(text)) return value * 100000;
    if (/\bk\b|thousand/.test(text)) return value * 1000;
    return value;
  };
  const inShorthand = (rupees: number): string => {
    if (rupees >= 10000000) return '₹' + Number((rupees / 10000000).toFixed(2)) + ' Cr';
    if (rupees >= 100000) return '₹' + Number((rupees / 100000).toFixed(2)) + ' L';
    return money(rupees);
  };
  const prices = catalogue.map((p) => toRupees(p.price)).filter((n) => n > 0);
  const calls7 = (calls ?? []) as any[];
  const connected = calls7.filter((c) => String(c.status).toLowerCase() === 'completed').length;
  const unassigned = await count(supabase, 'leads', userId, (q) => q.is('assigned_to', null));

  const lines: string[] = [];
  lines.push(`**${profile?.business_name ?? 'This account'}**${profile?.industry ? ` — ${profile.industry}` : ''}`);
  if (profile?.address) lines.push(String(profile.address));
  lines.push('');
  lines.push(`**Catalogue:** ${catalogue.length} ${catalogue.length === 1 ? 'project' : 'projects'}${prices.length ? `, ${inShorthand(Math.min(...prices))} to ${inShorthand(Math.max(...prices))}` : ''}`);
  lines.push(`**Leads:** ${total}${unassigned ? ` · ${unassigned} with nobody assigned` : ''}`);
  const stageLine = Object.entries(stages)
    .sort((a, b) => b[1] - a[1])
    .map(([stage, n]) => `${stage} ${n}`)
    .join(' · ');
  if (stageLine) lines.push(`**Pipeline:** ${stageLine}`);
  lines.push(`**Calls logged:** ${calls7.length}${connected ? `, ${connected} connected` : ''}`);
  const latest = (broadcasts ?? [])[0] as any;
  if (latest) {
    lines.push(
      `**Last broadcast:** "${latest.title}" — ${latest.sent_count ?? 0} of ${latest.total_recipients ?? 0} delivered` +
        `${latest.failed_count ? `, ${latest.failed_count} refused` : ''} (${String(latest.created_at).slice(0, 10)})`,
    );
  } else {
    lines.push('**Broadcasts:** none sent yet');
  }
  lines.push('');
  lines.push(`**Credits:** ${Math.round(Number(profile?.credits ?? 0)).toLocaleString('en-IN')} AI · ${Math.round(Number(profile?.calling_credits ?? 0)).toLocaleString('en-IN')} calling`);

  return lines.join('\n');
}

/** Why the last campaign lost people — the question that used to be a support ticket. */
async function broadcastWhy(supabase: SupabaseClient, userId: string): Promise<string> {
  const { data: latest } = await supabase
    .from('whatsapp_broadcasts')
    .select('id, title, total_recipients, sent_count, failed_count, created_at, pause_reason')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!latest) return 'There is no campaign on this account yet, so there is nothing that could have failed.';

  const { exactCounts, failureBreakdown, describeFailures } = await import('@/lib/whatsapp/broadcast-progress');
  const [counts, breakdown] = await Promise.all([
    exactCounts(supabase, (latest as any).id),
    failureBreakdown(supabase, (latest as any).id),
  ]);
  const why = describeFailures(breakdown, counts.sent, counts.total);

  const lines = [`**${(latest as any).title}** — ${counts.sent} of ${counts.total} delivered.`];
  if (why) lines.push('', why);
  else lines.push('', 'Nothing failed on the last campaign.');
  if (breakdown.groups.length) {
    lines.push('', 'Breakdown by Meta’s own code:');
    for (const g of [...breakdown.groups].sort((a, b) => b.count - a.count)) {
      lines.push(`- **${g.count}** × ${g.label} — ${g.advice}`);
    }
  }
  return lines.join('\n');
}

/**
 * Answer from the database if a door matches, otherwise null.
 *
 * Never throws: a fast lane that fails must fall through to the engine rather than break the turn.
 */
export async function answerWithoutWorkspace(input: {
  supabase: SupabaseClient;
  userId: string;
  prompt: string;
}): Promise<FastAnswer | null> {
  const door = classifyFastLane(input.prompt);
  if (!door) return null;
  try {
    const text = door === 'broadcast-why'
      ? await broadcastWhy(input.supabase, input.userId)
      : await accountSnapshot(input.supabase, input.userId);
    return { door, text };
  } catch (err: any) {
    console.warn(`[fast-lane] ${door} failed, falling back to the engine:`, err?.message || err);
    return null;
  }
}
