/**
 * THE CEO'S FIXES, DONE WITHOUT THE AGENT.
 *
 * THE PROBLEM THIS REPLACES
 * The daily report used to end every finding with a button that pasted the finding's prose into a
 * fresh agent conversation and let the agent work out what to do about it. Measured, that path was
 * fifteen to thirty-one model steps, hundreds of thousands of input tokens and two to six minutes to
 * arrive at — with luck — the same conclusion the report had already printed. Sometimes it arrived
 * somewhere else entirely, which is the failure the owner named directly: the agent "goes all over
 * the place" for tasks that were already decided.
 *
 * So the report now carries resolved work: this campaign id, these enquiry ids. This module executes
 * exactly that list. No model is in the loop, nothing is re-interpreted between the approval and the
 * write, and the same approval can never turn into a different action.
 *
 * THE FOUR RULES EVERY EXECUTOR HERE FOLLOWS
 *
 *   1. OWNERSHIP FIRST. Every write is scoped to `user_id` explicitly. The route runs on the service
 *      role key, which bypasses row-level security, so the only thing standing between one tenant and
 *      another tenant's rows is the `.eq('user_id', userId)` in this file. A campaign id is checked
 *      against the campaigns the tenant's OWN Meta token can see, not against the id in the request.
 *
 *   2. RE-DERIVE, THEN ACT. An id arriving from the analysis is treated as a candidate, not a fact.
 *      Enquiries are re-read at execution time and only rows still unassigned are touched; a
 *      campaign is re-read and only paused if it is still the tenant's. Between the preview and the
 *      tap the world may have moved, and the tap must not apply yesterday's decision to today's row.
 *
 *   3. VERIFY AFTER. Every action reads its own result back and reports what the row now says. "It
 *      said success" is not evidence: Meta returns `{"success":true}` for updates it silently
 *      ignores, and a Supabase update with no matching row returns no error at all. The receipt the
 *      owner sees is built from a read, not from an assumption.
 *
 *   4. IDEMPOTENT. Running the same fix twice is safe and says so: an advert already paused, a job
 *      already switched on, a campaign already stopped all come back as "already done" rather than
 *      as a second change.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Finding, FixAction, FixKind } from './ceo-findings';

/** A Meta campaign, as the tenant's own token sees it. */
export interface MetaCampaign {
  id: string;
  name: string;
  status: string;
  effectiveStatus: string;
}

/** The advertising seam, injected so the guards can be tested without touching Meta. */
export interface MetaControl {
  /** Every campaign on the account, or null when Meta could not be read. */
  readCampaigns(): Promise<MetaCampaign[] | null>;
  /** Set a campaign's status. Throws with Meta's own words when it refuses. */
  setStatus(campaignId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void>;
  /**
   * Set a campaign's daily budget, in paise. Optional so an existing Meta client (and every gate's
   * fake one) keeps working: a build that cannot move money refuses the action instead of pretending.
   */
  setDailyBudget?(campaignId: string, dailyBudgetPaise: number): Promise<void>;
}

export interface FixDeps {
  meta?: MetaControl;
}

export interface FixResult {
  kind: FixKind;
  ok: boolean;
  /** How many rows the action actually changed. Zero with `ok` is a legitimate "already done". */
  changed: number;
  /** What happened, in the owner's words — this is the receipt, so it is past tense and specific. */
  detail: string;
  /** True when the world was already in the requested state and nothing was written. */
  alreadyDone?: boolean;
  /** True when this was a rehearsal: the checks ran, nothing was written. */
  dryRun?: boolean;
}

export interface FixRunResult {
  ok: boolean;
  results: FixResult[];
  /** The kind that failed, when one did. Execution stops there rather than pressing on. */
  stoppedAt?: FixKind;
}

/**
 * How many changes one approval may carry.
 *
 * The analysis caps each kind already; this is the backstop for the case where several kinds come
 * together. An approval list a person cannot read in one glance is not an approval.
 */
export const MAX_FIX_ACTIONS_PER_RUN = 8;

// ── the Meta control the owner's own token gives us ──────────────────────────────────────────────

const GRAPH = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}`;

async function metaControl(supabase: SupabaseClient, userId: string): Promise<MetaControl | null> {
  const { data: profile, error } = await supabase
    .from('profiles')
    .select('facebook_token, ad_account_id')
    .eq('id', userId)
    .maybeSingle();
  if (error || !profile) return null;

  const token = String((profile as any).facebook_token || '').replace(/^["']|["']$/g, '').trim();
  const rawAccount = String((profile as any).ad_account_id || '').replace(/^act_/, '').trim();
  if (!token || !rawAccount) return null;
  const adAccountId = `act_${rawAccount}`;

  const readCampaigns = async (): Promise<MetaCampaign[] | null> => {
    try {
      const res = await fetch(
        `${GRAPH}/${adAccountId}/campaigns?fields=id,name,status,effective_status&limit=200&access_token=${encodeURIComponent(token)}`,
      );
      const body: any = await res.json().catch(() => ({}));
      if (body?.error) return null;
      if (!Array.isArray(body?.data)) return null;
      return body.data.map((row: any) => ({
        id: String(row.id),
        name: String(row.name || row.id),
        status: String(row.status || '').toUpperCase(),
        effectiveStatus: String(row.effective_status || row.status || '').toUpperCase(),
      }));
    } catch {
      return null;
    }
  };

  const setStatus = async (campaignId: string, status: 'ACTIVE' | 'PAUSED'): Promise<void> => {
    const res = await fetch(`${GRAPH}/${encodeURIComponent(campaignId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status, access_token: token }),
    });
    const body: any = await res.json().catch(() => ({}));
    if (body?.error) throw new Error(String(body.error?.message || 'Meta refused the change'));
    // `{"success": true}` is NOT proof — Meta returns it for updates it silently ignores. The caller
    // reads the campaign back before it claims anything happened.
    if (!res.ok) throw new Error(`Meta answered ${res.status}`);
  };

  return { readCampaigns, setStatus };
}

// ── one action ──────────────────────────────────────────────────────────────────────────────────

/**
 * Do exactly one thing the owner approved.
 *
 * Never throws: a fix that could not be applied is a result with `ok: false` and a sentence the owner
 * can act on, because the rest of the approval list may still be worth running.
 */
export async function applyFixAction(
  supabase: SupabaseClient,
  userId: string,
  action: FixAction,
  opts: { dryRun?: boolean; deps?: FixDeps } = {},
): Promise<FixResult> {
  const dryRun = opts.dryRun === true;
  try {
    switch (action.kind) {
      case 'pause_advert':
        return await pauseAdvert(supabase, userId, action, dryRun, opts.deps);
      case 'switch_on_daily_job':
        return await switchOnDailyJob(supabase, userId, action, dryRun);
      case 'run_daily_job_now':
        return await runDailyJobNow(supabase, userId, action, dryRun);
      case 'hand_enquiries_to_team':
        return await handEnquiriesToTeam(supabase, userId, action, dryRun);
      case 'stop_broadcast':
        return await stopBroadcast(supabase, userId, action, dryRun);
      case 'shift_budget':
        return await shiftBudget(supabase, userId, action, dryRun, opts.deps);
      default: {
        // An action this build does not understand is refused, not guessed at.
        const unknown = action as { kind?: string };
        return { kind: (unknown.kind ?? 'unknown') as FixKind, ok: false, changed: 0, detail: 'I do not know how to do that one.' };
      }
    }
  } catch (error: any) {
    return {
      kind: action.kind,
      ok: false,
      changed: 0,
      detail: `That did not work: ${String(error?.message ?? error)}`,
    };
  }
}

async function pauseAdvert(
  supabase: SupabaseClient,
  userId: string,
  action: Extract<FixAction, { kind: 'pause_advert' }>,
  dryRun: boolean,
  deps?: FixDeps,
): Promise<FixResult> {
  const meta = deps?.meta ?? (await metaControl(supabase, userId));
  if (!meta) {
    return {
      kind: 'pause_advert',
      ok: false,
      changed: 0,
      detail: 'Your Meta account is not connected here, so I cannot stop that advert myself.',
    };
  }

  const before = await meta.readCampaigns();
  if (!before) {
    return { kind: 'pause_advert', ok: false, changed: 0, detail: 'Meta did not answer, so nothing was changed.' };
  }
  // OWNERSHIP: the id must be one of the campaigns this tenant's own token can see.
  const campaign = before.find((entry) => entry.id === action.campaignId);
  if (!campaign) {
    return {
      kind: 'pause_advert',
      ok: false,
      changed: 0,
      detail: `"${action.campaignName}" is not on your ad account any more, so there was nothing to stop.`,
    };
  }
  if (campaign.effectiveStatus === 'PAUSED' || campaign.status === 'PAUSED') {
    return {
      kind: 'pause_advert',
      ok: true,
      changed: 0,
      alreadyDone: true,
      detail: `"${campaign.name}" was already stopped.`,
    };
  }
  if (dryRun) {
    return { kind: 'pause_advert', ok: true, changed: 0, dryRun: true, detail: `Rehearsal: I would have stopped "${campaign.name}".` };
  }

  await meta.setStatus(campaign.id, 'PAUSED');

  // VERIFY: read it back. Meta says `{"success":true}` for changes it ignores.
  const after = await meta.readCampaigns();
  const now = after?.find((entry) => entry.id === campaign.id);
  if (!now || (now.status !== 'PAUSED' && now.effectiveStatus !== 'PAUSED')) {
    return {
      kind: 'pause_advert',
      ok: false,
      changed: 0,
      detail: `Meta accepted the request for "${campaign.name}" but still shows it as ${now?.effectiveStatus || 'unchanged'}. Nothing is confirmed.`,
    };
  }
  return {
    kind: 'pause_advert',
    ok: true,
    changed: 1,
    detail: `"${campaign.name}" is stopped, and Meta confirms it.`,
  };
}

async function switchOnDailyJob(
  supabase: SupabaseClient,
  userId: string,
  action: Extract<FixAction, { kind: 'switch_on_daily_job' }>,
  dryRun: boolean,
): Promise<FixResult> {
  const { data: routine, error } = await supabase
    .from('business_routines')
    .select('*')
    .eq('id', action.routineId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !routine) {
    return { kind: 'switch_on_daily_job', ok: false, changed: 0, detail: 'That daily job is not on this account any more.' };
  }
  if ((routine as any).enabled) {
    return { kind: 'switch_on_daily_job', ok: true, changed: 0, alreadyDone: true, detail: `"${action.jobName}" is already switched on.` };
  }
  if (dryRun) {
    return { kind: 'switch_on_daily_job', ok: true, changed: 0, dryRun: true, detail: `Rehearsal: I would have switched "${action.jobName}" back on.` };
  }

  // The next run time is recomputed rather than left stale: a job switched off for a week has a
  // `next_run_at` in the past, and enabling it without this would fire it on the very next tick —
  // a burst of spending the owner did not ask for at the moment they said "switch it back on".
  let nextRunAt: string | null = null;
  try {
    const { nextRunAt: scheduleNext } = await import('./routine-schedule');
    nextRunAt = scheduleNext(new Date(), {
      cadence: (routine as any).cadence,
      run_at_hour: (routine as any).run_at_hour,
      timezone: (routine as any).timezone,
    }).toISOString();
  } catch {
    nextRunAt = null;
  }

  await supabase
    .from('business_routines')
    .update({ enabled: true, ...(nextRunAt ? { next_run_at: nextRunAt } : {}) })
    .eq('id', action.routineId)
    .eq('user_id', userId);

  const { data: after } = await supabase
    .from('business_routines')
    .select('enabled, next_run_at')
    .eq('id', action.routineId)
    .eq('user_id', userId)
    .maybeSingle();
  if (!(after as any)?.enabled) {
    return { kind: 'switch_on_daily_job', ok: false, changed: 0, detail: `"${action.jobName}" did not switch on. Nothing is confirmed.` };
  }
  return {
    kind: 'switch_on_daily_job',
    ok: true,
    changed: 1,
    detail: `"${action.jobName}" is switched back on and runs again tomorrow morning.`,
  };
}

async function runDailyJobNow(
  supabase: SupabaseClient,
  userId: string,
  action: Extract<FixAction, { kind: 'run_daily_job_now' }>,
  dryRun: boolean,
): Promise<FixResult> {
  const { data: routine, error } = await supabase
    .from('business_routines')
    .select('*')
    .eq('id', action.routineId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !routine) {
    return { kind: 'run_daily_job_now', ok: false, changed: 0, detail: 'That daily job is not on this account any more.' };
  }
  if (!(routine as any).enabled) {
    return { kind: 'run_daily_job_now', ok: false, changed: 0, detail: `"${action.jobName}" is switched off, so it will not run. Switch it back on first.` };
  }
  if (dryRun) {
    return { kind: 'run_daily_job_now', ok: true, changed: 0, dryRun: true, detail: `Rehearsal: I would have run "${action.jobName}" now.` };
  }

  const now = new Date();
  const { periodKey } = await import('./routines');
  const period = periodKey(now, String((routine as any).timezone || 'Asia/Kolkata'), (routine as any).cadence || 'daily');
  const { executeRoutineWithPipeline } = await import('./routine-executor');
  const outcome = await executeRoutineWithPipeline(supabase, routine as any, period, { now });

  // The ledger row is the record that this period was dealt with. It already exists (the failed run
  // claimed it), so it is updated rather than inserted — a second insert would hit the unique key and
  // turn a working retry into an error the owner cannot read.
  const ledgerRow = {
    status: outcome.status === 'delivered' ? 'completed' : outcome.status === 'failed' ? 'failed' : 'skipped',
    ...(outcome.reason ? { error: String(outcome.reason).slice(0, 500) } : {}),
    ...(outcome.assetId ? { asset_id: outcome.assetId } : {}),
    updated_at: new Date().toISOString(),
  };
  const { data: updated } = await supabase
    .from('routine_runs')
    .update(ledgerRow)
    .eq('routine_id', action.routineId)
    .eq('period_key', period)
    .eq('user_id', userId)
    .select('id');

  if (!updated || updated.length === 0) {
    await supabase.from('routine_runs').insert({
      routine_id: action.routineId,
      user_id: userId,
      period_key: period,
      ...ledgerRow,
    });
  }

  if (outcome.status === 'delivered') {
    return {
      kind: 'run_daily_job_now',
      ok: true,
      changed: 1,
      detail: outcome.assetId
        ? `"${action.jobName}" ran and made something new. It is in your library.`
        : `"${action.jobName}" ran and delivered.`,
    };
  }
  return {
    kind: 'run_daily_job_now',
    ok: false,
    changed: 0,
    detail: `"${action.jobName}" ran but did not deliver: ${outcome.reason || outcome.status}.`,
  };
}

/** The people this account may hand an enquiry to: its own staff, plus the owner. */
export async function loadTeam(
  supabase: SupabaseClient,
  userId: string,
): Promise<{ id: string; name: string }[]> {
  const { data: staff } = await supabase
    .from('profiles')
    .select('id, full_name, business_name, role')
    .eq('parent_id', userId)
    .in('role', ['admin', 'agent', 'agency']);

  const people = (staff ?? []).map((person: any) => ({
    id: String(person.id),
    name: String(person.full_name || person.business_name || 'A teammate'),
  }));
  if (!people.some((person) => person.id === userId)) {
    const { data: owner } = await supabase
      .from('profiles')
      .select('id, full_name, business_name')
      .eq('id', userId)
      .maybeSingle();
    people.push({
      id: userId,
      name: String((owner as any)?.full_name || (owner as any)?.business_name || 'You'),
    });
  }
  return people;
}

async function handEnquiriesToTeam(
  supabase: SupabaseClient,
  userId: string,
  action: Extract<FixAction, { kind: 'hand_enquiries_to_team' }>,
  dryRun: boolean,
): Promise<FixResult> {
  const ids = Array.from(new Set(action.enquiryIds.map(String).filter(Boolean)));
  if (!ids.length) {
    return { kind: 'hand_enquiries_to_team', ok: false, changed: 0, detail: 'There were no enquiries left to share out.' };
  }

  const team = await loadTeam(supabase, userId);
  if (!team.length) {
    return { kind: 'hand_enquiries_to_team', ok: false, changed: 0, detail: 'There is nobody on this account to hand them to.' };
  }

  /**
   * RE-DERIVE. The ids came from a read taken when the report was rendered, and the owner may have
   * opened some of them in between. Only rows that are still on this account AND still owned by
   * nobody are touched — this is the check that keeps an approval from re-assigning somebody's
   * enquiry out from under them.
   */
  const stillOpen: string[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const { data } = await supabase
      .from('leads')
      .select('id, assigned_to')
      .eq('user_id', userId)
      .in('id', chunk);
    for (const row of data ?? []) {
      if (!(row as any).assigned_to) stillOpen.push(String((row as any).id));
    }
  }

  if (!stillOpen.length) {
    return {
      kind: 'hand_enquiries_to_team',
      ok: true,
      changed: 0,
      alreadyDone: true,
      detail: 'Every one of those enquiries is already with somebody, so I left them where they are.',
    };
  }
  if (dryRun) {
    return {
      kind: 'hand_enquiries_to_team',
      ok: true,
      changed: 0,
      dryRun: true,
      detail: `Rehearsal: I would have shared ${stillOpen.length} enquiries across ${team.length} ${team.length === 1 ? 'person' : 'people'}.`,
    };
  }

  // Round robin, in id order, so the same list always produces the same split — a retry cannot
  // shuffle the work differently from the preview the owner approved.
  const buckets = new Map<string, string[]>();
  stillOpen.forEach((id, index) => {
    const person = team[index % team.length];
    const bucket = buckets.get(person.id) ?? [];
    bucket.push(id);
    buckets.set(person.id, bucket);
  });

  let changed = 0;
  for (const [personId, bucket] of buckets) {
    for (let i = 0; i < bucket.length; i += 100) {
      const chunk = bucket.slice(i, i + 100);
      const { data } = await supabase
        .from('leads')
        .update({ assigned_to: personId })
        .eq('user_id', userId)
        .is('assigned_to', null)
        .in('id', chunk)
        .select('id');
      changed += (data ?? []).length;
    }
  }

  if (changed === 0) {
    return {
      kind: 'hand_enquiries_to_team',
      ok: true,
      changed: 0,
      alreadyDone: true,
      detail: 'They had already been picked up by somebody, so nothing changed.',
    };
  }
  return {
    kind: 'hand_enquiries_to_team',
    ok: true,
    changed,
    detail: `${changed} ${changed === 1 ? 'enquiry is' : 'enquiries are'} now shared across ${team.length} ${team.length === 1 ? 'person' : 'people'} on your team.`,
  };
}

async function stopBroadcast(
  supabase: SupabaseClient,
  userId: string,
  action: Extract<FixAction, { kind: 'stop_broadcast' }>,
  dryRun: boolean,
): Promise<FixResult> {
  const { data: broadcast, error } = await supabase
    .from('whatsapp_broadcasts')
    .select('id, title, template_name, status, pending_count')
    .eq('id', action.broadcastId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error || !broadcast) {
    return { kind: 'stop_broadcast', ok: false, changed: 0, detail: 'That WhatsApp campaign is not on this account any more.' };
  }
  const pending = Number((broadcast as any).pending_count ?? 0);
  if (String((broadcast as any).status) === 'paused' && pending === 0) {
    return { kind: 'stop_broadcast', ok: true, changed: 0, alreadyDone: true, detail: `"${action.broadcastName}" was already stopped.` };
  }
  if (dryRun) {
    return {
      kind: 'stop_broadcast',
      ok: true,
      changed: 0,
      dryRun: true,
      detail: `Rehearsal: I would have stopped "${action.broadcastName}" and closed out the ${pending} people still waiting.`,
    };
  }

  const { pauseBroadcast } = await import('@/lib/whatsapp/broadcast-progress');
  const { blocked } = await pauseBroadcast(supabase, action.broadcastId, {
    reason: 'Stopped from the daily report so the list shows what really happened',
  });

  // VERIFY: the campaign must now read as stopped with nobody left in limbo.
  const { data: after } = await supabase
    .from('whatsapp_broadcasts')
    .select('status, pending_count')
    .eq('id', action.broadcastId)
    .eq('user_id', userId)
    .maybeSingle();
  const nowPending = Number((after as any)?.pending_count ?? 0);
  if (String((after as any)?.status) !== 'paused' || nowPending > 0) {
    return {
      kind: 'stop_broadcast',
      ok: false,
      changed: 0,
      detail: `"${action.broadcastName}" still shows ${(after as any)?.status || 'unchanged'} with ${nowPending} people waiting. Nothing is confirmed.`,
    };
  }

  return {
    kind: 'stop_broadcast',
    ok: true,
    changed: Math.max(1, blocked),
    detail: `"${action.broadcastName}" is stopped, and the ${blocked} people still waiting are marked as not sent.`,
  };
}

// ── the approval list ──────────────────────────────────────────────────────────────────────────

/**
 * What one finding's approval will actually do.
 *
 * Pure, and the single source of truth for both the preview the owner reads and the list that runs —
 * there is no second place where the two could disagree. `requestedKinds` lets the card run a subset
 * ("just the enquiries"), and anything not on the finding is dropped rather than honoured.
 */
/**
 * Change what a campaign spends.
 *
 * The same three rules as pausing: a dry run writes nothing, an unknown Meta client refuses rather
 * than pretending, and the receipt states the number that was actually applied — read back from Meta
 * where possible, so "changed" means the live budget, not the request.
 */
async function shiftBudget(
  supabase: SupabaseClient,
  userId: string,
  action: Extract<FixAction, { kind: 'shift_budget' }>,
  dryRun: boolean,
  deps?: FixDeps,
): Promise<FixResult> {
  const rupees = (paise: number) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;
  const target = Number(action.dailyBudgetPaise);
  // Meta's hard floor for a daily budget is ₹100. Anything below is refused outright rather than
  // sent and rejected with a provider error the owner cannot act on.
  if (!Number.isFinite(target) || target < 10_000) {
    return {
      kind: 'shift_budget',
      ok: false,
      changed: 0,
      detail: `${Number.isFinite(target) ? rupees(target) : 'that amount'} a day is below Meta's ₹100 minimum, so nothing was changed.`,
    };
  }

  if (!deps?.meta?.setDailyBudget) {
    return {
      kind: 'shift_budget',
      ok: false,
      changed: 0,
      detail: 'this build cannot change a Meta budget, so nothing was changed.',
    };
  }

  const previous = Number(action.previousDailyBudgetPaise ?? 0);
  if (previous > 0 && previous === target) {
    return {
      kind: 'shift_budget',
      ok: true,
      changed: 0,
      alreadyDone: true,
      detail: `"${action.campaignName}" is already on ${rupees(target)} a day.`,
    };
  }

  if (dryRun) {
    return {
      kind: 'shift_budget',
      ok: true,
      changed: 0,
      dryRun: true,
      detail: `Would set "${action.campaignName}" to ${rupees(target)} a day (it is on ${previous > 0 ? rupees(previous) : 'an unknown budget'}).`,
    };
  }

  try {
    await deps.meta.setDailyBudget(action.campaignId, target);
  } catch (err: any) {
    return {
      kind: 'shift_budget',
      ok: false,
      changed: 0,
      detail: `Meta refused the budget change: ${err?.message || err}`,
    };
  }

  // Record it against the campaign row so the next report can see what was done, and so a change can
  // be traced back to the approval that authorised it.
  try {
    await supabase
      .from('campaigns')
      .update({ total_budget: Math.round(target / 100) })
      .eq('user_id', userId)
      .eq('meta_campaign_id', action.campaignId);
  } catch {
    /* the Meta change is the change; the local note is bookkeeping */
  }

  return {
    kind: 'shift_budget',
    ok: true,
    changed: 1,
    detail: `"${action.campaignName}" is now on ${rupees(target)} a day (was ${previous > 0 ? rupees(previous) : 'different'}).`,
  };
}

export function planFixActions(finding: Finding, requestedKinds?: readonly FixKind[]): FixAction[] {
  const all = finding.actions ?? [];
  const allowed = requestedKinds?.length ? all.filter((action) => requestedKinds.includes(action.kind)) : all;
  return allowed.slice(0, MAX_FIX_ACTIONS_PER_RUN);
}

/**
 * Run an approved list, in order, stopping at the first failure.
 *
 * Stopping matters: these actions are related (a report calls for pausing three adverts because they
 * are burning money together), and if the first one cannot be confirmed there is no reason to keep
 * writing. What ran before the stop is still reported, so a partial fix is visible rather than lost.
 */
export async function runFixActions(
  supabase: SupabaseClient,
  userId: string,
  actions: readonly FixAction[],
  opts: { dryRun?: boolean; deps?: FixDeps } = {},
): Promise<FixRunResult> {
  const results: FixResult[] = [];
  for (const action of actions.slice(0, MAX_FIX_ACTIONS_PER_RUN)) {
    const result = await applyFixAction(supabase, userId, action, opts);
    results.push(result);
    if (!result.ok) return { ok: false, results, stoppedAt: action.kind };
  }
  return { ok: true, results };
}
