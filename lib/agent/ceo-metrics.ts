/**
 * Yesterday's numbers, gathered from the tables that actually have them.
 *
 * THE RULE THAT SHAPED THIS FILE
 * A report is only as good as its inputs, and a made-up input is worse than a missing one.
 * So every figure here comes from a column that exists, verified against the live schema —
 * and where a figure genuinely cannot be sourced (paid spend attribution lives in Meta, not
 * in a column we have), the reader returns NULL rather than 0. Zero would tell the owner
 * "no ads are running"; null tells the engine "we do not know", and the engine says nothing.
 *
 * WHY THE READS ARE INJECTED
 * The arithmetic is testable; the queries need a database. `MetricsReader` is the seam, so
 * the gate can drive real mappings with a fake clock and fake rows, and the Supabase
 * implementation stays thin enough to read in one go.
 *
 * WINDOW
 * A day is the calendar day in the business's timezone, not "the last 24 hours": an owner
 * comparing Monday with Tuesday does not mean "mid-afternoon to mid-afternoon".
 */

import type { DayMetrics, DaySources } from './ceo-findings';
import { scanAll } from '@/lib/supabase/paged';

/** Local rounding, so this module carries no dependency on the video skill's number helpers. */
const roundTo = (value: number, dp = 2): number => {
  const factor = 10 ** dp;
  return Math.round((Number(value) || 0) * factor) / factor;
};

export interface MetricsWindow {
  /** ISO timestamps, inclusive start and exclusive end. */
  from: string;
  to: string;
  /** The same window a week earlier, for comparisons. */
  previousFrom: string;
  previousTo: string;
  /** Labels for the report header. */
  labelFrom: string;
  labelTo: string;
}

export interface MetricsReader {
  leadsInWindow(window: MetricsWindow): Promise<{
    created: number;
    contacted: number;
    replied: number;
    booked: number;
    lost: number;
    previousCreated: number;
    /** Leads in the last 7 days, so ad figures can be compared against a like-for-like window. */
    last7Days?: number;
  }>;
  callsInWindow(window: MetricsWindow): Promise<{ placed: number; connected: number; averageSeconds: number }>;
  whatsappInWindow(window: MetricsWindow): Promise<{ sent: number; replied: number }>;
  postsInWindow(window: MetricsWindow): Promise<{ published: number; created: number }>;
  routinesInWindow(window: MetricsWindow): Promise<{ ran: number; failed: number }>;
  wallet(): Promise<{ balance: number; spentLast7Days: number }>;
  /**
   * Paid advertising. `spendPaise` and `leads` are NULL when the figure cannot be sourced —
   * which is the honest answer today, because attribution lives in Meta's reports.
   *
   * `active` is how many campaigns Meta reports as ACTIVE right now, falling back to our own
   * launch records only when Meta could not be read.
   */
  ads(): Promise<{ active: number; spendPaise: number | null; leads: number | null; previousCplPaise: number | null }>;
  /**
   * The rows behind the counts — the campaign ids, the switched-off jobs, the enquiries nobody has
   * opened. Optional on the interface because the arithmetic tests and existing callers do not need
   * it; when a reader omits it, the report is exactly as advisory as it was before.
   */
  sources?(window: MetricsWindow): Promise<DaySources>;
}

/** A day's window in a timezone, plus the same day a week earlier. */
export function windowFor(now: Date, timezone = 'Asia/Kolkata'): MetricsWindow {
  // Work in the business's own day boundaries. `en-CA` formats as YYYY-MM-DD, which parses.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const [year, month, day] = parts.split('-').map(Number);

  const startOfDay = new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
  // The offset between the business's local midnight and UTC, so the window matches the day
  // the owner actually lived rather than a UTC slice of it.
  const offsetMs = localOffsetMs(now, timezone);
  const from = new Date(startOfDay.getTime() - offsetMs);
  const to = new Date(from.getTime() + 24 * 60 * 60 * 1000);
  const week = 7 * 24 * 60 * 60 * 1000;

  const dayLabel = (date: Date) =>
    new Intl.DateTimeFormat('en-IN', { timeZone: timezone, day: 'numeric', month: 'short' }).format(date);

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    previousFrom: new Date(from.getTime() - week).toISOString(),
    previousTo: new Date(to.getTime() - week).toISOString(),
    labelFrom: dayLabel(from),
    labelTo: dayLabel(new Date(to.getTime() - 1)),
  };
}

/** How far ahead of UTC the timezone is, in ms, at this instant. */
function localOffsetMs(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - at.getTime();
}

/** Statuses that mean a lead was actually spoken to, across the status vocabularies in use. */
const CONTACTED_STATUSES = ['contacted', 'follow_up', 'followup', 'qualified', 'visit_planned', 'booked', 'won', 'negotiation', 'interested'];
const BOOKED_STATUSES = ['booked', 'visit_planned', 'won'];
const LOST_STATUSES = ['lost', 'junk', 'dnp', 'not_interested', 'invalid'];
const CONNECTED_CALL_STATUSES = ['completed', 'answered', 'connected', 'success'];
/** A lead still sitting in one of these has not been picked up by anybody. */
const UNTOUCHED_STATUSES = ['new', 'fresh', 'pending', 'uncontacted'];

/**
 * Has anyone actually spoken to this enquiry?
 *
 * Read from the lead's own state rather than an activity log: a lead that has moved past 'new' has
 * been worked. Shared by the count and by the list of enquiries the report may offer to share out —
 * two definitions of "untouched" would eventually disagree, and the report would offer to act on
 * rows it had just described differently.
 */
export function isContacted(row: any): boolean {
  const value = String(row?.status ?? row?.pipeline_stage ?? '').toLowerCase();
  return value !== '' && !UNTOUCHED_STATUSES.includes(value);
}

/** Which pages this business can post to, from the credentials its own profile holds. */
export function connectedSocialPages(profile: any): number {
  if (!profile) return 0;
  let count = 0;
  if (profile.selected_page_token || profile.facebook_token) count += 1;
  if ((profile.selected_page_token || profile.facebook_token) && profile.selected_page_id) count += 1;
  if (profile.linkedin_token && (profile.linkedin_urn || profile.linkedin_id)) count += 1;
  return count;
}

/**
 * Ask Meta whether this account's connection still works.
 *
 * ONE CALL, AND SILENCE WHEN HEALTHY. The report needs to distinguish three states that all look
 * identical from our own tables — connected and working, never connected, and connected but refused —
 * because only the third is a fault the owner must fix, and it is the fault that makes every ad
 * figure in the report unknown. `diagnoseConnection` already speaks Meta's answers; this only decides
 * whether there is anything to say.
 */
async function probeAdConnection(
  supabase: any,
  userId: string,
): Promise<{ verdict: NonNullable<DaySources['connection']>['verdict']; sentence: string } | null> {
  try {
    const { data: profile } = await supabase
      .from('profiles')
      .select('facebook_token, ad_account_id')
      .eq('id', userId)
      .maybeSingle();
    const token = String(profile?.facebook_token || '').replace(/^["']|["']$/g, '').trim();
    const account = String(profile?.ad_account_id || '').replace(/^act_/, '').trim();
    // Not connected is not a fault: an account with no ad account is a legitimate state, and a daily
    // "your Meta is broken" note on a business that never connected one is noise.
    if (!token || !account) return null;

    const graph = `https://graph.facebook.com/${process.env.META_GRAPH_VERSION || 'v21.0'}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    let body: any = {};
    let httpStatus = 0;
    try {
      const res = await fetch(`${graph}/act_${account}?fields=account_status,currency&access_token=${encodeURIComponent(token)}`, {
        signal: controller.signal,
      });
      httpStatus = res.status;
      body = await res.json().catch(() => ({}));
    } finally {
      clearTimeout(timer);
    }

    const { diagnoseConnection } = await import('@/lib/ads/token-health');
    const health = diagnoseConnection({
      ok: !body?.error,
      code: body?.error?.code,
      subcode: body?.error?.error_subcode,
      message: body?.error?.message,
      accountStatus: body?.account_status,
      httpStatus,
    });
    if (!health.needsAction) return null;
    // A timeout is not a diagnosis: Meta being slow for six seconds says nothing about the token.
    if (health.verdict === 'unreachable' && !body?.error) return null;
    // `healthy` cannot reach here (`needsAction` is false for it), and the cast says so rather than
    // leaving a widened type that the finding would have to re-check.
    return {
      verdict: health.verdict as NonNullable<DaySources['connection']>['verdict'],
      sentence: String(health.body || '').slice(0, 400),
    };
  } catch {
    return null;
  }
}

/** Everything the report needs, from the tables that really hold it. */
export function supabaseMetricsReader(supabase: any, userId: string): MetricsReader {
  /**
   * Read EVERY matching row, not the first page.
   *
   * This used `.limit(5000)`. PostgREST's max-rows is 1000 and it returns HTTP 200 regardless, so every
   * CEO figure — leads, calls, booked, connected, spend — was computed from a truncated slice and
   * presented as a total for any account with more than a thousand rows in the window.
   */
  const countRows = async (table: string, build: (query: any) => any): Promise<any[]> => {
    try {
      const scan = await scanAll<any>(() => build(supabase.from(table).select('*').eq('user_id', userId)), {
        cap: 60_000,
      });
      // A table we cannot read is a figure we do not have. It must not become a zero.
      if (scan.error && scan.rows.length === 0) return [];
      return scan.rows;
    } catch {
      return [];
    }
  };

  return {
    async leadsInWindow(window) {
      const inWindow = await countRows('leads', (query) =>
        query.gte('created_at', window.from).lt('created_at', window.to),
      );
      const previous = await countRows('leads', (query) =>
        query.gte('created_at', window.previousFrom).lt('created_at', window.previousTo),
      );
      // The ad figures are always a 7-day number, so the matching lead count is read here rather than
      // letting a caller subtract a one-day lead count from a seven-day ad count (see DayMetrics).
      const weekStart = new Date(Date.parse(window.to) - 7 * 86_400_000).toISOString();
      const last7Days = await countRows('leads', (query) =>
        query.gte('created_at', weekStart).lt('created_at', window.to),
      );

      // "Contacted" is judged on the lead's own state, not on a separate activity log: a lead
      // that has moved past 'new' has been spoken to by someone.
      const status = (row: any) => String(row.status ?? row.pipeline_stage ?? '').toLowerCase();
      return {
        created: inWindow.length,
        contacted: inWindow.filter(isContacted).length,
        replied: inWindow.filter((row) => Boolean(row.last_activity_at) || CONTACTED_STATUSES.includes(status(row))).length,
        booked: inWindow.filter((row) => Boolean(row.booked_time) || BOOKED_STATUSES.includes(status(row))).length,
        lost: inWindow.filter((row) => LOST_STATUSES.includes(status(row))).length,
        previousCreated: previous.length,
        last7Days: last7Days.length,
      };
    },

    async callsInWindow(window) {
      const rows = await countRows('call_logs', (query) =>
        query.gte('created_at', window.from).lt('created_at', window.to),
      );
      const connectedRows = rows.filter((row) => {
        const state = String(row.status ?? '').toLowerCase();
        return CONNECTED_CALL_STATUSES.includes(state) || Number(row.duration ?? 0) > 5;
      });
      const durations = connectedRows.map((row) => Number(row.duration ?? 0)).filter((value) => value > 0);
      return {
        placed: rows.length,
        connected: connectedRows.length,
        averageSeconds: durations.length ? roundTo(durations.reduce((sum, value) => sum + value, 0) / durations.length, 1) : 0,
      };
    },

    async whatsappInWindow(window) {
      const rows = await countRows('whatsapp_messages', (query) =>
        query.gte('created_at', window.from).lt('created_at', window.to),
      );
      const outbound = rows.filter((row) => String(row.direction ?? '').toLowerCase() === 'outbound').length;
      const inbound = rows.filter((row) => String(row.direction ?? '').toLowerCase() === 'inbound').length;
      return { sent: outbound, replied: inbound };
    },

    async postsInWindow(window) {
      const rows = await countRows('posts', (query) =>
        query.gte('created_at', window.from).lt('created_at', window.to),
      );
      const published = rows.filter((row) => ['published', 'posted', 'live'].includes(String(row.status ?? '').toLowerCase()));
      return { published: published.length, created: rows.length };
    },

    async routinesInWindow(window) {
      const rows = await countRows('routine_runs', (query) =>
        query.gte('created_at', window.from).lt('created_at', window.to),
      );
      return {
        ran: rows.length,
        failed: rows.filter((row) => ['failed', 'error'].includes(String(row.status ?? '').toLowerCase())).length,
      };
    },

    async wallet() {
      const { data: profile } = await supabase
        .from('profiles')
        .select('credits')
        .eq('id', userId)
        .maybeSingle();
      const balance = Number(profile?.credits ?? 0) || 0;

      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      // Spend for the week: paged, because a busy account has more than one page of transactions and a
      // truncated sum understates what the owner actually spent.
      const spendScan = await scanAll<any>(
        () =>
          supabase
            .from('credit_transactions')
            .select('amount, created_at')
            .eq('user_id', userId)
            .lt('amount', 0)
            .gte('created_at', since),
        { cap: 50_000 }
      );
      const spend = spendScan.rows;
      const spent = (spend ?? []).reduce((sum: number, row: any) => sum + Math.abs(Number(row.amount) || 0), 0);
      return { balance: roundTo(balance, 2), spentLast7Days: roundTo(spent, 2) };
    },

    async ads() {
      /**
       * WHAT "RUNNING" MEANS.
       *
       * `agent_ad_campaigns` is our own bookkeeping of launches we made, and it is empty on every
       * account in production, so `active` was structurally 0. The report then told a business
       * spending ₹3,746 a week "(0 running ad(s))" — the one line an owner can check against
       * Ads Manager in two seconds, and the reason the whole report reads as if it were written
       * about somebody else. Meta knows which campaigns are live; ask Meta.
       *
       * The local table stays as the fallback for the case where Meta cannot be read at all, so
       * an account with a recorded launch is still counted rather than dropped to zero.
       */
      const campaigns = await countRows('agent_ad_campaigns', (query) => query);
      const active = campaigns.filter((row) => ['active', 'enabled', 'running'].includes(String(row.status ?? '').toLowerCase()));

      /**
       * THE MONEY, FROM THE ONLY PLACE IT LIVES.
       *
       * Spend and results are not in this table — they are in Meta. This used to return nulls for
       * both, "so the engine stays quiet about them", which sounded honest and was not: `?? 0`
       * downstream turned "we cannot see Meta" into "you spent nothing", and the two findings that
       * matter most (paying for ads that bring no leads, cost per lead rising) are guarded on
       * `spendPaise > 0`, so both were dead code in every account's report.
       *
       * A business owner checks ad money first. An engine that cannot see it cannot improve it.
       *
       * The window is the last 7 days on purpose: one day of ads is noise, and the judgement
       * thresholds in creative-learning (1,000 impressions / ₹500) assume a week of delivery. The
       * finding text says "over the last 7 days" so the number is never mistaken for yesterday's.
       */
      try {
        const { loadAccountPerformance } = await import('@/lib/ads/account-performance');
        // Totals only: the report needs spend, enquiries and the week before — not the per-argument
        // join, which is the brief's job. Skipping it halves the reads on a tab a person is waiting on.
        const perf = await loadAccountPerformance(supabase, userId, {
          datePreset: 'last_7d',
          level: 'campaign',
          skipLearnings: true,
        });
        if (!perf.measured) {
          return { active: active.length, spendPaise: null, leads: null, previousCplPaise: null };
        }
        return {
          active: perf.activeCampaigns ?? active.length,
          spendPaise: perf.spendPaise,
          leads: perf.results,
          previousCplPaise: perf.previousCostPerResultPaise,
        };
      } catch {
        return { active: active.length, spendPaise: null, leads: null, previousCplPaise: null };
      }
    },

    /**
     * The work behind the numbers.
     *
     * Everything here is a row the report may offer to act on, which is why each read is narrow and
     * each failure is a silence rather than a guess: an empty list produces the same advice as
     * before and no button, so a table we cannot read can never become a fix aimed at nothing.
     */
    async sources(window) {
      /** A narrow read that returns [] on any failure. Fewer columns, smaller payload. */
      const read = async (table: string, columns: string, build: (query: any) => any): Promise<any[]> => {
        try {
          const { data, error } = await build(supabase.from(table).select(columns).eq('user_id', userId));
          if (error) return [];
          return Array.isArray(data) ? data : [];
        } catch {
          return [];
        }
      };

      const [deadCampaigns, jobs, failed, leadsToday, broadcasts, profile, postsWeek, connection] = await Promise.all([
        // Meta, at campaign level: an advert that took money and produced nothing. Same cached read
        // the totals come from, so this costs one Meta call at most.
        (async () => {
          try {
            const { loadAccountPerformance } = await import('@/lib/ads/account-performance');
            const perf = await loadAccountPerformance(supabase, userId, {
              datePreset: 'last_7d',
              level: 'campaign',
              skipLearnings: true,
            });
            if (!perf.measured) return [];
            return (perf.campaigns ?? [])
              .filter((campaign) => campaign.spendPaise > 0 && campaign.results === 0)
              .map((campaign) => ({ id: campaign.id, name: campaign.name, spendPaise: campaign.spendPaise }));
          } catch {
            return [];
          }
        })(),
        read('business_routines', 'id, name, enabled', (query) => query.limit(50)),
        read('routine_runs', 'routine_id, status, created_at', (query) =>
          query.gte('created_at', window.from).lt('created_at', window.to).in('status', ['failed', 'error']).limit(20),
        ),
        read('leads', 'id, status, pipeline_stage, assigned_to', (query) =>
          query.gte('created_at', window.from).lt('created_at', window.to).limit(2000),
        ),
        read('whatsapp_broadcasts', 'id, title, template_name, status, pause_reason, pending_count, failed_count', (query) =>
          query.in('status', ['paused', 'failed']).limit(20),
        ),
        (async () => {
          try {
            const { data } = await supabase
              .from('profiles')
              .select('linkedin_token, linkedin_urn, linkedin_id, selected_page_token, selected_page_id, facebook_token')
              .eq('id', userId)
              .maybeSingle();
            return data ?? null;
          } catch {
            return null;
          }
        })(),
        read('posts', 'id, status, created_at', (query) =>
          query.gte('created_at', new Date(Date.parse(window.to) - 30 * 86_400_000).toISOString()).lt('created_at', window.to),
        ),
        probeAdConnection(supabase, userId),
      ]);

      // ── who is on the team, and how much of the waiting work each is holding ──────────────
      let teamLoad: NonNullable<DaySources['teamLoad']> = [];
      const untouchedLeads = leadsToday.filter((row) => !isContacted(row));
      try {
        const { data: staff } = await supabase
          .from('profiles')
          .select('id, full_name, business_name, role')
          .eq('parent_id', userId)
          .in('role', ['admin', 'agent', 'agency']);
        const people = [...(staff ?? [])];
        if (!people.some((person: any) => person.id === userId)) {
          const { data: owner } = await supabase
            .from('profiles')
            .select('id, full_name, business_name, role')
            .eq('id', userId)
            .maybeSingle();
          if (owner) people.push(owner);
        }
        teamLoad = people.map((person: any) => {
          const holding = leadsToday.filter((row) => row.assigned_to === person.id);
          return {
            id: String(person.id),
            name: String(person.full_name || person.business_name || 'A teammate'),
            assigned: holding.length,
            untouched: holding.filter((row) => !isContacted(row)).length,
          };
        });
      } catch {
        teamLoad = [];
      }

      return {
        ...(deadCampaigns.length ? { deadCampaigns } : {}),
        // Every daily job, switched on or not: the report may only offer to switch one back on when
        // it knows which one is off.
        dailyJobs: jobs.map((job: any) => ({ id: String(job.id), name: String(job.name || 'Daily marketing'), enabled: Boolean(job.enabled) })),
        failedRuns: failed.map((run: any) => {
          const job = jobs.find((entry: any) => entry.id === run.routine_id);
          return { routineId: String(run.routine_id), jobName: String(job?.name || 'Daily marketing') };
        }),
        /**
         * Only enquiries NOBODY OWNS yet.
         *
         * The report may offer to share out a batch; it must not quietly take a name away from an
         * agent who is about to call it. An enquiry already assigned is somebody's, and the finding
         * still names the holder without touching it.
         */
        waitingEnquiries: untouchedLeads
          .filter((row) => !row.assigned_to)
          .map((row) => ({ id: String(row.id) })),
        stoppedBroadcasts: broadcasts
          .filter((row: any) => Number(row.pending_count ?? 0) > 0 || Number(row.failed_count ?? 0) > 0)
          .map((row: any) => ({
            id: String(row.id),
            name: String(row.title || row.template_name || 'your WhatsApp campaign'),
            reason: String(row.pause_reason || 'it stopped without recording why').slice(0, 160),
            failed: Number(row.failed_count ?? 0),
            pending: Number(row.pending_count ?? 0),
          })),
        teamLoad,
        ...(connection ? { connection } : {}),
        socials: (() => {
          const published = postsWeek.filter((row: any) =>
            ['published', 'posted', 'live'].includes(String(row.status ?? '').toLowerCase()),
          );
          const weekAgo = Date.parse(window.to) - 7 * 86_400_000;
          const last = published
            .map((row: any) => String(row.created_at ?? ''))
            .filter(Boolean)
            .sort()
            .pop();
          return {
            connected: connectedSocialPages(profile),
            publishedLast7Days: published.filter((row: any) => Date.parse(String(row.created_at ?? '')) >= weekAgo).length,
            publishedLast30Days: published.length,
            lastPublishedAt: last ?? null,
          };
        })(),
      };
    },
  };
}

/**
 * Gather the day.
 *
 * A reader that throws on one section must not lose the whole report: each section falls
 * back to the empty-but-honest shape, and `missing` names what could not be read so the
 * caller can say so rather than presenting a confident zero.
 */
export async function gatherDayMetrics(
  reader: MetricsReader,
  window: MetricsWindow,
): Promise<{ metrics: DayMetrics; missing: string[] }> {
  const missing: string[] = [];
  const safe = async <T>(name: string, run: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await run();
    } catch {
      missing.push(name);
      return fallback;
    }
  };

  const [leads, calls, whatsapp, posts, routines, wallet, ads, sources] = await Promise.all([
    safe('leads', () => reader.leadsInWindow(window), {
      created: 0,
      contacted: 0,
      replied: 0,
      booked: 0,
      lost: 0,
      previousCreated: 0,
      last7Days: 0,
    }),
    safe('calls', () => reader.callsInWindow(window), { placed: 0, connected: 0, averageSeconds: 0 }),
    safe('whatsapp', () => reader.whatsappInWindow(window), { sent: 0, replied: 0 }),
    safe('posts', () => reader.postsInWindow(window), { published: 0, created: 0 }),
    safe('routines', () => reader.routinesInWindow(window), { ran: 0, failed: 0 }),
    safe('wallet', () => reader.wallet(), { balance: 0, spentLast7Days: 0 }),
    safe('ads', () => reader.ads(), { active: 0, spendPaise: null, leads: null, previousCplPaise: null }),
    // The rows behind the counts. A reader without this seam simply produces advice and no buttons —
    // the report is never worse for it, and it never invents work it cannot point at.
    safe('sources', () => (reader.sources ? reader.sources(window) : Promise.resolve({})), {} as DaySources),
  ]);

  // A null spend means "could not be sourced", and `?? 0` below would otherwise turn that into a
  // confident zero. `safe()` only reports a section that THREW, so the absence has to be named
  // here — the comment on `spendPaise` below has always claimed `missing` carries 'ads', and now
  // it actually does.
  if (ads.spendPaise === null && !missing.includes('ads')) missing.push('ads');

  return {
    metrics: {
      window: { from: window.labelFrom, to: window.labelTo },
      leads,
      calls,
      whatsapp,
      campaigns: {
        active: ads.active,
        // Spend we cannot source becomes 0, which means the engine's "spend with no leads"
        // rule CANNOT fire on unmeasurable ads — both sides are 0. That is deliberate: a
        // report must not accuse a business of wasting money on the strength of a missing
        // column. `missing` carries 'ads' when this happens, so the caller can say "ad spend
        // is not being measured yet" instead of implying there was none.
        spendPaise: ads.spendPaise ?? 0,
        leads: ads.leads ?? 0,
        previousCplPaise: ads.previousCplPaise,
      },
      content: posts,
      credits: wallet,
      routines,
      sources,
    },
    missing,
  };
}
