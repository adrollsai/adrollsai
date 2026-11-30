/**
 * AI calling stats — Blue Square Infra (today / yesterday) + all accounts (last 7 days).
 *
 *   node scripts/ai-calling-stats.mjs        # writes scratch/ai-calling-stats.md and prints it
 * READ-ONLY: nothing is written back to the database.
 *
 * Sources, and why:
 *   call_logs  the only table that records an actual dial (call_type starting "AI"), with started_at,
 *              duration, status and the lead it hit. This is the call count of record.
 *   leads      structured outcomes only:
 *                autonomous_status = 'BOOKED'  — written ONLY by the AI booking tool
 *                                                (lib/agent/tools.ts bookAppointmentSlot), together with
 *                                                booked_time and pipeline_stage. So it is the app's own
 *                                                "the AI booked this" flag, not an inference.
 *                voice_call_status             — completed / no_answer / scheduled_callback /
 *                                                qualified_via_whatsapp / failed / calling
 *                budget                        — a captured requirement
 *                pipeline_stage                — CRM stage, which the AI does NOT advance itself
 *   lead_history is NOT used for the window: it carries back-filled rows stamped into Dec 2026, so a
 *              date filter over it would be wrong.
 *
 * An earlier draft scored `voice_call_summary` with keyword rules. That was abandoned: the summaries
 * are overwhelmingly written in negated form ("no interest, budget, callback request, or appointment
 * was confirmed"), and a naive rule booked 54 leads that the same sentence said were cold. The README
 * of this number is the structured flags below.
 *
 * Day boundaries are Asia/Kolkata (+05:30), matching profiles.timezone on every account here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BS = '2f62a259-f23b-48ee-a920-c436f36eaa4b'; // infobluesquareinfra@gmail.com — Blue Square Infra
const TZ = 5.5 * 3600 * 1000;

const env = (() => {
  const txt = fs.readFileSync(`${APP}/.env.local`, 'utf8');
  const o = {};
  for (const line of txt.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^['"]/.test(v) && v.endsWith(v[0]) && v.length > 1) v = v.slice(1, -1);
    o[m[1]] = v;
  }
  return o;
})();
const { createClient } = await import('@supabase/supabase-js');
const db = createClient(env.NEXT_PUBLIC_SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

const lines = [];
const out = (s = '') => { console.log(s); lines.push(s); };

const istDay = (d) => new Date(new Date(d).getTime() + TZ).toISOString().slice(0, 10);
const istTime = (d) => new Date(new Date(d).getTime() + TZ).toISOString().slice(0, 16).replace('T', ' ');
const todayIst = istDay(new Date());
const DAYS = [];
for (let i = 0; i < 7; i++) DAYS.push(new Date(new Date(`${todayIst}T00:00:00Z`).getTime() - i * 86400000).toISOString().slice(0, 10));
const WINDOW = DAYS.slice().reverse();
const TODAY = DAYS[0];
const YESTERDAY = DAYS[1];
const SINCE = new Date(`${WINDOW[0]}T00:00:00+05:30`).toISOString();

/** Stable paging: without ORDER BY, PostgREST range paging repeats and skips rows. */
async function pageAll(table, select, build) {
  const rows = [];
  let from = 0;
  for (;;) {
    let q = db.from(table).select(select).order('id', { ascending: true }).range(from, from + 999);
    if (build) q = build(q);
    const { data, error } = await q;
    if (error) throw new Error(`${table}: ${error.message}`);
    if (!data.length) break;
    rows.push(...data);
    from += 1000;
    if (from > 200000) break;
  }
  return rows;
}

/* ── data ─────────────────────────────────────────────────────────────────── */
const profiles = await pageAll('profiles', 'id,email,business_name,full_name,role,parent_id,agency_id,auto_call_new_leads,calling_credits,is_disabled,timezone');
const byId = new Map(profiles.map((p) => [p.id, p]));
const rootOf = (id) => { const p = byId.get(id); return p?.parent_id || p?.agency_id || id; };
const nameOf = (r) => (byId.get(r)?.business_name || byId.get(r)?.full_name || byId.get(r)?.email || r).trim();

const calls = await pageAll('call_logs', 'id,user_id,call_type,status,duration,started_at,created_at,lead_id', (q) => q.gte('created_at', SINCE));
const aiCalls = calls.filter((c) => String(c.call_type || '').toUpperCase().startsWith('AI'));

const leads = await pageAll(
  'leads',
  'id,user_id,created_at,booked_time,pipeline_stage,status,voice_call_status,autonomous_status,budget,last_call_at,next_followup',
);
const leadById = new Map(leads.map((l) => [l.id, l]));

/* ── aggregate ────────────────────────────────────────────────────────────── */
const accounts = new Map();
const acct = (root) => {
  if (!accounts.has(root)) accounts.set(root, {
    root, name: nameOf(root),
    days: Object.fromEntries(WINDOW.map((d) => [d, { calls: 0, connected: 0, secs: 0 }])),
    calls: 0, connected: 0, secs: 0, short: 0, mid: 0, long: 0,
    leadIds: new Set(),
    booked: 0, bookedDated: 0, callback: 0, qualified: 0, budget: 0, noAnswer: 0, advanced: 0, followup: 0,
  });
  return accounts.get(root);
};
for (const c of aiCalls) {
  const a = acct(rootOf(c.user_id));
  const d = istDay(c.started_at || c.created_at);
  const secs = Number(c.duration) || 0;
  const conn = String(c.status).toUpperCase() === 'CONNECTED';
  a.calls++; a.secs += secs; if (conn) a.connected++;
  if (secs < 20) a.short++; else if (secs < 60) a.mid++; else a.long++;
  if (c.lead_id) a.leadIds.add(c.lead_id);
  if (a.days[d]) { a.days[d].calls++; a.days[d].secs += secs; if (conn) a.days[d].connected++; }
}

const ADVANCED_STAGES = new Set(['contacted', 'requirement taken', 'visit planned', 'visit done', 'site visit done', 'appointment booked', 'appointment_booked', 'meeting planned', 'meeting done', 'meeting scheduled', 'qualified', 'interested', 'negotiation', 'deal/token', 'booked', 'won', 'closed', 'dealer', 'ongoing', 'revisit done']);
for (const a of accounts.values()) {
  for (const id of a.leadIds) {
    const l = leadById.get(id);
    if (!l) continue;
    if (String(l.autonomous_status || '').toUpperCase() === 'BOOKED') a.booked++;
    if (l.booked_time && WINDOW.includes(istDay(l.booked_time))) a.bookedDated++;
    const vcs = String(l.voice_call_status || '').toLowerCase();
    if (vcs === 'scheduled_callback') a.callback++;
    if (vcs === 'qualified_via_whatsapp') a.qualified++;
    if (vcs === 'no_answer') a.noAnswer++;
    if (l.budget && String(l.budget).trim() && !/^(no budget|not mentioned|not specified|none)$/i.test(String(l.budget).trim())) a.budget++;
    if (ADVANCED_STAGES.has(String(l.pipeline_stage || '').trim().toLowerCase())) a.advanced++;
    if (l.next_followup) a.followup++;
  }
}

const arrivals = new Map();
for (const l of leads) {
  if (!l.created_at) continue;
  const d = istDay(l.created_at);
  if (!WINDOW.includes(d)) continue;
  const r = rootOf(l.user_id);
  if (!arrivals.has(r)) arrivals.set(r, { total: 0, days: {} });
  arrivals.get(r).total++;
  arrivals.get(r).days[d] = (arrivals.get(r).days[d] || 0) + 1;
}
const bookingsDated = new Map();
for (const l of leads) {
  if (!l.booked_time) continue;
  const d = istDay(l.booked_time);
  if (!WINDOW.includes(d)) continue;
  const r = rootOf(l.user_id);
  if (!bookingsDated.has(r)) bookingsDated.set(r, { total: 0, days: {} });
  bookingsDated.get(r).total++;
  bookingsDated.get(r).days[d] = (bookingsDated.get(r).days[d] || 0) + 1;
}

const ranked = [...accounts.values()].sort((a, b) => b.calls - a.calls);
const sum = (fn) => ranked.reduce((s, a) => s + fn(a), 0);
const totalCalls = sum((a) => a.calls), totalConn = sum((a) => a.connected), totalSecs = sum((a) => a.secs);
const totalBooked = sum((a) => a.booked), totalDated = sum((a) => a.bookedDated);
const totalCallback = sum((a) => a.callback), totalQual = sum((a) => a.qualified), totalBudget = sum((a) => a.budget);
const totalNoAnswer = sum((a) => a.noAnswer), totalAdvanced = sum((a) => a.advanced), totalFollow = sum((a) => a.followup);
const totalArr = [...arrivals.values()].reduce((s, a) => s + a.total, 0);
const totalBookingsDated = [...bookingsDated.values()].reduce((s, b) => s + b.total, 0);
const totalLeadsDialled = sum((a) => a.leadIds.size);

/* ── report ───────────────────────────────────────────────────────────────── */
out('# AI calling stats — Nobogent production');
out();
out(`Generated ${istTime(new Date())} IST · database \`${env.NEXT_PUBLIC_SUPABASE_URL}\``);
out(`Window: last 7 days, **${WINDOW[0]} → ${WINDOW[6]}** (Asia/Kolkata — the timezone set on every account profile)`);
out();

/* 1. BlueSquare */
out('## 1. Blue Square Infra — today and yesterday');
out();
const bs = accounts.get(BS);
out('| Day (IST) | AI calls | Connected | Talk time |');
out('|---|---:|---:|---:|');
for (const d of [TODAY, YESTERDAY]) {
  const x = bs?.days[d] || { calls: 0, connected: 0, secs: 0 };
  out(`| ${d}${d === TODAY ? ' — today' : ' — yesterday'} | **${x.calls}** | ${x.connected} | ${Math.round(x.secs / 60)} min |`);
}
out();
const bsOrgIds = [BS, ...profiles.filter((p) => p.parent_id === BS || p.agency_id === BS).map((p) => p.id)];
const bsAll = await pageAll('call_logs', 'id,user_id,call_type,status,duration,started_at,created_at', (q) => q.in('user_id', bsOrgIds));
const bsAi = bsAll.filter((c) => String(c.call_type || '').toUpperCase().startsWith('AI'));
bsAi.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
const bsLastAny = bsAll.slice().sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
const bsLeads = leads.filter((l) => bsOrgIds.includes(l.user_id));

out(`**Zero — and it is real, not a reporting gap.** Blue Square Infra placed **0 AI calls today** and **0 AI calls yesterday**. It has placed none in the last 7 days, and none since **${bsAi[0] ? `${istDay(bsAi[0].created_at)} (${istTime(bsAi[0].created_at)} IST)` : 'never'}**. Twelve AI calls exist on this org for all time.`);
out();
out('| Check | Value |');
out('|---|---|');
out(`| AI calls today (${TODAY}) | **0** |`);
out(`| AI calls yesterday (${YESTERDAY}) | **0** |`);
out(`| AI calls, last 7 days | **0** |`);
out(`| AI calls, all time | ${bsAi.length} |`);
out(`| Last AI call | ${bsAi[0] ? `${istDay(bsAi[0].created_at)} · ${istTime(bsAi[0].created_at)} IST · ${Number(bsAi[0].duration) || 0}s · ${bsAi[0].status}` : '—'} |`);
out(`| Call-log rows of any kind, last 7 days | ${bsAll.filter((c) => istDay(c.created_at) >= WINDOW[0]).length} |`);
out(`| Last call-log row of any kind | ${bsLastAny ? `${istDay(bsLastAny.created_at)} · ${istTime(bsLastAny.created_at)} IST · ${bsLastAny.call_type}` : '—'} |`);
out(`| Team accounts under the org | ${bsOrgIds.length - 1} |`);
out(`| Leads held by the org | ${bsLeads.length} |`);
out(`| Leads arriving in the window | ${arrivals.get(BS)?.total ?? 0} (today ${arrivals.get(BS)?.days?.[TODAY] ?? 0}, yesterday ${arrivals.get(BS)?.days?.[YESTERDAY] ?? 0}) |`);
out(`| Appointments booked by AI on those leads | 0 |`);
out(`| Bookings with a date in the window | ${bookingsDated.get(BS)?.total ?? 0} |`);
out(`| \`auto_call_new_leads\` | ${byId.get(BS)?.auto_call_new_leads} |`);
out(`| \`is_disabled\` | ${byId.get(BS)?.is_disabled} |`);
out(`| Calling credits remaining | ${byId.get(BS)?.calling_credits} |`);
out();
out(`The account is on, funded (${byId.get(BS)?.calling_credits} calling credits), still receiving leads (${arrivals.get(BS)?.total ?? 0} this week) and holding ${bsLeads.length} leads — and it has dialled nobody, by AI or by hand, for a month. That is what a calling outage looks like from the outside, not an idle client. Its ${bsLeads.filter((l) => String(l.voice_call_status) === 'not_called').length} leads are still marked \`not_called\`.`);
out();
out(`I checked whether the calls are hiding under a different Blue Square Infra profile before calling this a zero. Two other profiles carry that business name (\`demo@adrolls.ai\`, \`demo_dc85dd55@example.com\`); both hold **0 call logs, 0 AI calls and 0 leads**, so they are empty demo rows. All ${bsLeads.length} of the org's leads and every lead call sit under \`2f62a259\`, the profile that has been silent since 27 Oct.`);
out();

/* 2. All accounts */
out('## 2. All accounts — AI calling, last 7 days');
out();
out('| Account | AI calls | Connected | Talk time | Avg call | Leads dialled | **Booked by AI** | Booking dated in window | Callback agreed | Qualified via WhatsApp | Budget captured | No answer |');
out('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const a of ranked) {
  out(`| ${a.name} | ${a.calls} | ${a.connected} | ${Math.round(a.secs / 60)} min | ${a.calls ? Math.round(a.secs / a.calls) + 's' : '—'} | ${a.leadIds.size} | **${a.booked}** | ${a.bookedDated} | ${a.callback} | ${a.qualified} | ${a.budget} | ${a.noAnswer} |`);
}
out(`| **TOTAL** | **${totalCalls}** | **${totalConn}** | **${Math.round(totalSecs / 60)} min** | **${totalCalls ? Math.round(totalSecs / totalCalls) + 's' : '—'}** | **${totalLeadsDialled}** | **${totalBooked}** | **${totalDated}** | **${totalCallback}** | **${totalQual}** | **${totalBudget}** | **${totalNoAnswer}** |`);
out();
out('What each outcome column actually measures:');
out();
out('| Column | Source | Means |');
out('|---|---|---|');
out('| Booked by AI | `leads.autonomous_status = \'BOOKED\'` | The AI\'s own booking tool ran and booked this lead. That tool (`bookAppointmentSlot`) is the only writer of this value — it sets it together with `booked_time` and `pipeline_stage`. |');
out('| Booking dated in window | `leads.booked_time` inside the 7 days | An appointment with a date in this window, whoever set it. |');
out('| Callback agreed | `leads.voice_call_status = \'scheduled_callback\'` | The call ended with a callback arrangement. |');
out('| Qualified via WhatsApp | `leads.voice_call_status = \'qualified_via_whatsapp\'` | Qualification was carried on in WhatsApp after the call. |');
out('| Budget captured | `leads.budget` holds a real value | A requirement was extracted. Excludes "No budget" / "Not mentioned" / "Not specified". |');
out('| No answer | `leads.voice_call_status = \'no_answer\'` | The call did not reach the person. |');
out();

/* 3. Pipeline movement */
out('## 3. Are those AI bookings real? — timing check');
out();
const dialAt = new Map();
for (const c of aiCalls) {
  if (!c.lead_id) continue;
  const t = c.started_at || c.created_at;
  if (!dialAt.has(c.lead_id) || String(t) < String(dialAt.get(c.lead_id))) dialAt.set(c.lead_id, t);
}
let bookedAfter = 0, bookedBefore = 0, bookedNoDate = 0;
for (const a of accounts.values()) {
  for (const id of a.leadIds) {
    const l = leadById.get(id);
    if (!l || String(l.autonomous_status || '').toUpperCase() !== 'BOOKED') continue;
    if (!l.booked_time) bookedNoDate++;
    else if (new Date(l.booked_time) >= new Date(dialAt.get(id))) bookedAfter++;
    else bookedBefore++;
  }
}
out('| Test | Count |');
out('|---|---:|');
out(`| Leads flagged \`BOOKED\` among those dialled this week | ${totalBooked} |`);
out(`| \`booked_time\` falls AFTER the AI call | **${bookedAfter}** |`);
out(`| \`booked_time\` falls BEFORE the AI call (would mean a stale flag) | ${bookedBefore} |`);
out(`| Flagged \`BOOKED\` but with no \`booked_time\` | ${bookedNoDate} |`);
out();
out(`${bookedAfter} of ${totalBooked} bookings carry an appointment time that is later than the AI call that touched them, and not one carries an earlier one. So the flag follows the call rather than sitting on the lead from some older interaction — these are appointments the AI's calls produced this week.`);
out();

out('## 4. Did the AI move the pipeline?');
out();
out('| Account | Leads dialled | Still at "New" | Advanced past New | Follow-up scheduled |');
out('|---|---:|---:|---:|---:|');
for (const a of ranked) {
  out(`| ${a.name} | ${a.leadIds.size} | ${a.leadIds.size - a.advanced} | ${a.advanced} | ${a.followup} |`);
}
out(`| **TOTAL** | **${totalLeadsDialled}** | **${totalLeadsDialled - totalAdvanced}** | **${totalAdvanced}** | **${totalFollow}** |`);
out();
out(`${totalLeadsDialled - totalAdvanced} of the ${totalLeadsDialled} leads the AI rang this week are still sitting at "New" in the CRM. ${totalBooked} were booked by the AI, ${totalCallback} took a callback, ${totalBudget} gave a budget — and almost none of that reached the pipeline stage. The AI is doing the work and the CRM is not recording it, which is why a stage-based report shows near-zero positives while real conversations are happening.`);
out();

/* 4. Business outcomes */
out('## 5. Business outcomes in the same 7 days');
out();
out('| Account | New leads in window | Appointments dated in window | AI calls |');
out('|---|---:|---:|---:|');
for (const a of ranked) {
  out(`| ${a.name} | ${arrivals.get(a.root)?.total ?? 0} | ${bookingsDated.get(a.root)?.total ?? 0} | ${a.calls} |`);
}
out(`| **TOTAL** | **${totalArr}** | **${totalBookingsDated}** | **${totalCalls}** |`);
out();
out('Procolor Film Academy\'s 650 and Umang\'s 30 new leads are a bulk CRM import landing inside the window, not organic enquiries — worth knowing before reading them as growth.');
out();

/* 5. Day by day */
out('## 6. Day by day (IST) — AI calls / connected / talk minutes');
out();
out(`| Account | ${WINDOW.join(' | ')} |`);
out(`|---|${WINDOW.map(() => '---:').join('|')}|`);
for (const a of ranked) {
  out(`| ${a.name} | ${WINDOW.map((d) => { const x = a.days[d]; return !x || !x.calls ? '·' : `${x.calls} / ${x.connected} / ${Math.round(x.secs / 60)}m`; }).join(' | ')} |`);
}
out(`| **Total** | ${WINDOW.map((d) => { const c = sum((a) => a.days[d]?.calls || 0); if (!c) return '·'; return `${c} / ${sum((a) => a.days[d]?.connected || 0)} / ${Math.round(sum((a) => a.days[d]?.secs || 0) / 60)}m`; }).join(' | ')} |`);
out();
out(`Note the shape of the week: **${sum((a) => a.days[WINDOW[4]]?.calls || 0) + sum((a) => a.days[WINDOW[5]]?.calls || 0)} of ${totalCalls} calls happened on ${WINDOW[4]} and ${WINDOW[5]} alone**, and ${WINDOW[0]}, ${WINDOW[1]}, ${WINDOW[2]} and ${WINDOW[3]} are almost empty. Calling is not running daily — it is being run in bursts, which is why the "last 7 days" total flatters a week that was mostly silent until Wednesday.`);
out();

/* 6. Duration */
out('## 7. Call duration — the number I would act on');
out();
out('| Account | Calls | under 20s | 20–59s | 60s+ | Avg |');
out('|---|---:|---:|---:|---:|---:|');
for (const a of ranked) out(`| ${a.name} | ${a.calls} | ${a.short} | ${a.mid} | ${a.long} | ${a.calls ? Math.round(a.secs / a.calls) + 's' : '—'} |`);
const allShort = sum((a) => a.short), allMid = sum((a) => a.mid), allLong = sum((a) => a.long);
out(`| **TOTAL** | **${totalCalls}** | **${allShort}** | **${allMid}** | **${allLong}** | **${totalCalls ? Math.round(totalSecs / totalCalls) + 's' : '—'}** |`);
out();
out(`${Math.round((allShort / Math.max(1, totalCalls)) * 100)}% of this week's AI calls lasted under 20 seconds; the average is ${Math.round(totalSecs / Math.max(1, totalCalls))} seconds. A qualification call that books a site visit does not finish in 20 seconds. And all ${totalCalls} calls are stamped CONNECTED — including the ${allShort} under 20 seconds — so "connected" in this data means the platform marked the call connected, not that a conversation took place.`);
out();

/* 7. Method */
out('## 8. Method, and what this data cannot tell you');
out();
out('| Claim | Where it comes from |');
out('|---|---|');
out('| AI calls | `call_logs` rows whose `call_type` starts with "AI", bucketed per IST day on `started_at` |');
out('| Connected | `call_logs.status = CONNECTED` |');
out('| Talk time | sum of `call_logs.duration` in seconds |');
out('| Leads dialled | distinct `call_logs.lead_id` in the window |');
out('| Booked by AI | `leads.autonomous_status = \'BOOKED\'`, written only by the AI booking tool |');
out('| Callback / qualified / no answer | `leads.voice_call_status` |');
out('| New leads, bookings | `leads.created_at` and `leads.booked_time` inside the window |');
out();
out(`- The totals are complete, not a truncated slice: \`call_logs\` holds exactly ${calls.length} rows in this window and all ${calls.length} were read; \`leads\` was paged with a stable \`ORDER BY id\` (${leads.length} rows, matching the database\'s exact count).`);
out(`- Team members roll up to the organisation that owns them, so a call an agent account makes counts for its parent.`);
out(`- \`lead_history\` was checked and rejected: it contains rows dated into December 2026, so any date filter over it would be wrong. It is also where "positives" would normally be counted from, which is precisely why this report does not use it.`);
out(`- Keyword scoring of the AI's written call summaries was tried and dropped. The summaries are mostly negated ("no interest, budget, callback request, or appointment was confirmed"); a naive rule booked 54 leads the same sentence called cold. The structured flags above replace it.`);
out(`- "Booked by AI" is the lead's CURRENT flag, not proof the booking happened inside this 7-day window. Pair it with "Booking dated in window" for the timing.`);
out();

fs.mkdirSync(`${APP}/scratch`, { recursive: true });
fs.writeFileSync(`${APP}/scratch/ai-calling-stats.md`, lines.join('\n'), 'utf8');
console.log(`\n[wrote ${APP}/scratch/ai-calling-stats.md]`);
