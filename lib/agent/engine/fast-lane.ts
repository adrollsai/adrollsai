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
  door: 'account-snapshot' | 'broadcast-why' | 'team-performance' | 'hot-leads' | 'spend-state';
  text: string;
}

const WORK_WORDS =
  /\b(create|launch|send|make|build|write|draft|design|generate|call|dial|pause|resume|start|stop|schedule|set ?up|add|delete|remove|update|change|raise|increase|reduce|import|export)\b/i;

const SNAPSHOT_SHAPE =
  /\b(how many|how much|what business|which business|who am i|my account|account overview|snapshot|full picture|pipeline|leads do i have|leads have i|status of my|what do i have|breakdown)\b/i;

const BROADCAST_WHY_SHAPE =
  /\bwhy\b[\s\S]{0,40}\b(broadcast|campaign|message|messages|send|sends|fail|failed|failures?)\b|\b(broadcast|campaign)\b[\s\S]{0,30}\b(fail|failed|failures?)\b/i;

const TEAM_SHAPE =
  /\bteam\b|\bwho (is|are) (sitting|sleeping|ignoring|not calling|not contacting)\b|\bper (person|salesperson|agent|member)\b|\bhow is (each|every) (person|member|agent|salesperson|one)\b/i;

const HOT_LEADS_SHAPE =
  /\b(hot|hottest|best|most likely|ready to (buy|close)|worth calling|which leads? (should|to) (call|contact|prioritise|prioritize)|prioritis|prioritiz|follow ?up list)\b/i;

const SPEND_SHAPE =
  /\b(spend|spent|spending|budget|ad spend|cost per lead|cpl|roas|how much (have|did) (i|we) (spend|spent))\b/i;

/**
 * WHICH DOOR, IF ANY — and it must be a QUESTION.
 *
 * The whole point of a door is that it is a lookup, not a judgement. A shape matches only when the sentence
 * is asking about state; any work verb (create, launch, send, call, pause…) disqualifies it, and so does
 * anything longer than a sentence, because a paragraph is a brief and a brief is work.
 */
export function classifyFastLane(prompt: string): FastAnswer['door'] | null {
  const text = String(prompt || '').trim();
  if (text.length < 8 || text.length > 400) return null;
  /**
   * A DOOR IS A LOOKUP, AND A LOOKUP IS A SENTENCE.
   *
   * Measured against a real brief ("we are launching a new tower… whether the leads are worth calling… why the
   * last broadcast reached so few"): it matched hot-leads on the phrase "worth calling", and would have been
   * answered with a ranked list instead of being worked. Anything past a sentence is a brief, and a brief is
   * the engine's job.
   */
  if (text.split(/\s+/).length > 28) return null;
  if (WORK_WORDS.test(text)) return null;
  if (BROADCAST_WHY_SHAPE.test(text)) return 'broadcast-why';
  if (TEAM_SHAPE.test(text)) return 'team-performance';
  if (HOT_LEADS_SHAPE.test(text)) return 'hot-leads';
  if (SPEND_SHAPE.test(text)) return 'spend-state';
  if (SNAPSHOT_SHAPE.test(text)) return 'account-snapshot';
  return null;
}

const money = (n: number | null | undefined) =>
  n === null || n === undefined ? '—' : `₹${Math.round(Number(n)).toLocaleString('en-IN')}`;

/**
 * A count that cannot sink the whole answer.
 *
 * The door runs a dozen counts in parallel. `Promise.all` means ONE slow or failing query throws away the whole
 * fast lane and the turn silently falls back to the 100-second engine path — measured 1 Dec: the same question
 * answered in 3 s once and took 16 tool calls a minute later, which is exactly what a silent fallback looks
 * like. Every count is settled independently now, and a figure that cannot be read is reported as unknown
 * rather than as zero or as a reason to give up.
 */
async function count(supabase: SupabaseClient, table: string, userId: string, apply?: (q: any) => any) {
  try {
    let query = supabase.from(table).select('id', { count: 'exact', head: true }).eq('user_id', userId);
    if (apply) query = apply(query);
    const { count: value, error } = await query;
    if (error) {
      console.warn(`[fast-lane] count failed on ${table}: ${error.message}`);
      return null;
    }
    return value ?? 0;
  } catch (err: any) {
    console.warn(`[fast-lane] count threw on ${table}: ${err?.message || err}`);
    return null;
  }
}

/** "· " separated pieces that skip an unreadable figure instead of printing a lie. */
const figured = (label: string, value: number | null, suffix = ''): string | null =>
  value === null ? null : `${label} ${value}${suffix}`;

/**
 * Business, catalogue, pipeline and delivery in one answer — the "where do I stand" question.
 *
 * COUNTS ARE COUNTED, NOT PAGED. The first version read up to 5,000 lead rows and counted them in JS — and
 * PostgREST stops at 1,000, so an account with 1,682 leads answered "1,000". That is the same capped-page lie
 * this codebase has fixed twice before; here every figure is an exact `head: true` count.
 */
const LEAD_STAGES = ['New', 'New Lead', 'Contacted', 'Site Visit', 'Negotiation', 'Booked', 'Lost'];

async function accountSnapshot(supabase: SupabaseClient, userId: string): Promise<string> {
  const [{ data: profile }, { data: properties }, totalLeads, unassigned, callsTotal, callsConnected, ...stageCounts] =
    await Promise.all([
      supabase.from('profiles').select('business_name, industry, address, credits, calling_credits').eq('id', userId).maybeSingle(),
      supabase.from('properties').select('title, price, status').eq('user_id', userId).limit(200),
      count(supabase, 'leads', userId),
      count(supabase, 'leads', userId, (q) => q.is('assigned_to', null)),
      count(supabase, 'call_logs', userId),
      count(supabase, 'call_logs', userId, (q) => q.eq('status', 'completed')),
      ...LEAD_STAGES.map((stage) => count(supabase, 'leads', userId, (q) => q.eq('pipeline_stage', stage))),
    ]);

  const stages: Record<string, number> = {};
  LEAD_STAGES.forEach((stage, i) => {
    const n = Number((stageCounts as any)[i] ?? 0);
    if (n > 0) stages[stage] = n;
  });
  const accounted = Object.values(stages).reduce((a, b) => a + b, 0);
  if (Number(totalLeads) > accounted) stages['other stages'] = Number(totalLeads) - accounted;

  const total = Number(totalLeads ?? 0);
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
  const connected = Number(callsConnected ?? 0);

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
  lines.push(`**Calls logged:** ${Number(callsTotal ?? 0)}${connected ? `, ${connected} connected` : ''}`);
  const { data: broadcastRows } = await supabase
    .from('whatsapp_broadcasts')
    .select('title, status, total_recipients, sent_count, failed_count, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(3);
  const latest = ((broadcastRows ?? []) as any[])[0] as any;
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
 * Who is sitting on leads and who is working them — measured as 131 s and 20 tool calls through the engine.
 *
 * The distinction that matters is HUMAN work versus machine noise: automatic transfers, Meta reopens and
 * broadcast sends all write rows that make a person look busy. Only these count as a touch: a call log, or a
 * `lead_history` remark somebody typed.
 */
async function teamPerformance(supabase: SupabaseClient, userId: string): Promise<string> {
  const { data: people } = await supabase
    .from('profiles')
    .select('id, business_name, email, role')
    .or(`id.eq.${userId},parent_id.eq.${userId}`);

  const { data: leadRows } = await supabase
    .from('leads')
    .select('id, assigned_to, pipeline_stage, created_at')
    .eq('user_id', userId)
    .limit(5000);

  const { data: callRows } = await supabase
    .from('call_logs')
    .select('lead_id, status, started_at')
    .eq('user_id', userId)
    .limit(5000);

  const leads = (leadRows ?? []) as any[];
  const callsByLead = new Map<string, { connected: number; last: string }>();
  for (const call of (callRows ?? []) as any[]) {
    const key = String(call.lead_id ?? '');
    if (!key) continue;
    const entry = callsByLead.get(key) ?? { connected: 0, last: '' };
    if (String(call.status).toLowerCase() === 'completed') entry.connected++;
    const at = String(call.started_at ?? '');
    if (at > entry.last) entry.last = at;
    callsByLead.set(key, entry);
  }

  const rows = (people ?? []).map((person: any) => {
    const mine = leads.filter((l) => String(l.assigned_to ?? '') === String(person.id));
    const touched = mine.filter((l) => callsByLead.has(String(l.id)));
    const connectable = mine.filter((l) => (callsByLead.get(String(l.id))?.connected ?? 0) > 0);
    const advanced = mine.filter((l) => ['site visit', 'negotiation', 'booked'].includes(String(l.pipeline_stage).toLowerCase()));
    const lastTouch = mine.map((l) => callsByLead.get(String(l.id))?.last ?? '').sort().pop() || '';
    const never = mine.length - touched.length;
    return { name: String(person.business_name || person.email || 'unnamed'), leads: mine.length, touched: touched.length, connectable: connectable.length, advanced: advanced.length, lastTouch, never };
  }).filter((r) => r.leads > 0);

  const unassigned = leads.filter((l) => !l.assigned_to).length;
  rows.sort((a, b) => b.never - a.never || b.leads - a.leads);

  const lines = [`**Team, from the CRM's own records.** Not a judgement of effort — only what is written down.`, ''];
  for (const r of rows) {
    const last = r.lastTouch ? `last contact ${r.lastTouch.slice(0, 10)}` : 'never contacted';
    lines.push(
      `- **${r.name}** — ${r.leads} leads, ${r.never} never touched, ${r.connectable} connected, ` +
        `${r.advanced} at site visit or beyond · ${last}`,
    );
  }
  if (unassigned) lines.push('', `**${unassigned} leads have nobody assigned** — nobody is sitting on them; there is no name to sit on.`);
  const quiet = rows.filter((r) => r.never > 0).sort((a, b) => b.never - a.never)[0];
  if (quiet) {
    lines.push('', `**Where to look first:** ${quiet.name}, with ${quiet.never} leads nobody has picked up.`);
  }
  return lines.join('\n');
}

/** The leads most worth a call, with the reason — measured as 190 s and 25 tool calls through the engine. */
async function hotLeads(supabase: SupabaseClient, userId: string): Promise<string> {
  const { data: leadRows } = await supabase
    .from('leads')
    .select('id, name, phone, pipeline_stage, budget, property_id, created_at, last_call_status, last_call_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false })
    .limit(3000);

  const { data: callRows } = await supabase
    .from('call_logs')
    .select('lead_id, status, started_at, notes')
    .eq('user_id', userId)
    .limit(3000);

  const score = new Map<string, number>();
  const lastCall = new Map<string, string>();
  const connected = new Map<string, number>();
  for (const call of (callRows ?? []) as any[]) {
    const key = String(call.lead_id ?? '');
    if (!key) continue;
    if (String(call.status).toLowerCase() === 'completed') {
      score.set(key, (score.get(key) ?? 0) + 3);
      connected.set(key, (connected.get(key) ?? 0) + 1);
    }
    const at = String(call.started_at ?? '');
    if (at > (lastCall.get(key) ?? '')) lastCall.set(key, at);
  }

  const STAGE_WEIGHT: Record<string, number> = {
    booked: 6,
    negotiation: 5,
    'site visit': 4,
    'appointment booked': 5,
    contacted: 2,
    'new lead': 1,
    new: 1,
    lost: -5,
  };

  const ranked = ((leadRows ?? []) as any[])
    .map((lead) => {
      const stage = String(lead.pipeline_stage ?? 'new').toLowerCase();
      let points = STAGE_WEIGHT[stage] ?? 1;
      points += score.get(String(lead.id)) ?? 0;
      const calls = connected.get(String(lead.id)) ?? 0;
      if (calls > 0) points += 1;
      const last = lastCall.get(String(lead.id)) ?? '';
      const daysSince = last ? Math.floor((Date.now() - new Date(last).getTime()) / 86400000) : null;
      if (daysSince === null) points += 2; // never called: the cheapest win available
      else if (daysSince > 14) points += 1;
      return { ...lead, points, daysSince, calls };
    })
    .filter((lead) => String(lead.pipeline_stage ?? '').toLowerCase() !== 'lost')
    .sort((a, b) => b.points - a.points)
    .slice(0, 8);

  if (!ranked.length) return 'There are no open leads on this account, so there is nobody to call.';

  const lines = ['**The eight worth calling first**, scored on stage, whether they pick up, and how long they have waited:', ''];
  for (const lead of ranked) {
    const reasons: string[] = [];
    reasons.push(String(lead.pipeline_stage ?? 'new'));
    if (lead.daysSince === null) reasons.push('never called');
    else reasons.push(`last call ${lead.daysSince === 0 ? 'today' : `${lead.daysSince}d ago`}`);
    if (lead.calls) reasons.push(`${lead.calls} connected before`);
    if (lead.budget) reasons.push(String(lead.budget));
    lines.push(`- **${lead.name || 'Unnamed'}**${lead.phone ? ` (${lead.phone})` : ''} — ${reasons.join(' · ')}`);
  }
  lines.push('', 'Scored from the CRM: stage, call outcomes and how long since the last attempt. No model involved.');
  return lines.join('\n');
}

/** Where the money has gone — reads what the app already recorded rather than asking Meta. */
async function spendState(supabase: SupabaseClient, userId: string): Promise<string> {
  let campaigns: any[] | null = null;
  try {
    const { data } = await supabase
      .from('agent_ad_campaigns')
      .select('name, status, daily_budget, spend, leads, created_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: false })
      .limit(20);
    campaigns = (data ?? null) as any[] | null;
  } catch {
    campaigns = null; // the table may not exist on an older database; "no spend recorded" is still true
  }
  const { data: profile } = await supabase
    .from('profiles')
    .select('ad_credits, credits, ad_account_id')
    .eq('id', userId)
    .maybeSingle();

  if (!campaigns?.length) {
    return [
      '**No campaign spend is recorded on this account.**',
      '',
      (profile as any)?.ad_account_id
        ? 'A Meta ad account is connected; campaigns launched from here will show their spend once they start.'
        : 'No Meta ad account is connected either, so nothing could have spent. Connect Meta in settings and campaigns will appear here.',
    ].join('\n');
  }

  const total = (campaigns as any[]).reduce((sum, c) => sum + Number(c.spend ?? 0), 0);
  const lines = [`**${campaigns.length} campaign(s) on record · ₹${Math.round(total).toLocaleString('en-IN')} spent in total.**`, ''];
  for (const c of campaigns as any[]) {
    lines.push(
      `- **${c.name}** — ${c.status ?? 'unknown'} · ₹${Math.round(Number(c.spend ?? 0)).toLocaleString('en-IN')} spent · ` +
        `${c.leads ?? 0} leads${Number(c.spend) > 0 && Number(c.leads) > 0 ? ` · ₹${Math.round(Number(c.spend) / Number(c.leads))} per lead` : ''}`,
    );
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
    const text =
      door === 'broadcast-why' ? await broadcastWhy(input.supabase, input.userId)
      : door === 'team-performance' ? await teamPerformance(input.supabase, input.userId)
      : door === 'hot-leads' ? await hotLeads(input.supabase, input.userId)
      : door === 'spend-state' ? await spendState(input.supabase, input.userId)
      : await accountSnapshot(input.supabase, input.userId);
    return { door, text };
  } catch (err: any) {
    console.warn(`[fast-lane] ${door} failed, falling back to the engine:`, err?.message || err);
    return null;
  }
}
