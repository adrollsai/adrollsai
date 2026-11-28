/**
 * Proves the CEO's find → approve → fix loop does exactly what the owner approved, and no more.
 *
 * WHY THIS GATE EXISTS
 * The report used to end in a paragraph and a link into a chat, so nothing it said could be wrong in
 * a way that mattered — the agent would work it out. Now the tab can PAUSE A LIVE ADVERT and
 * RE-ASSIGN SOMEBODY'S ENQUIRIES on one tap. That is a much better product and a much worse failure
 * mode, so the properties that make it safe are pinned here rather than trusted:
 *
 *   1. NOTHING IS INVENTED. A fix exists only when the same read that counted the problem also
 *      returned the ids to act on. No sources, no button — the report is then exactly as advisory as
 *      it was before.
 *   2. THE PREVIEW IS THE RUN. `planFixActions` produces one array; the card renders it and the
 *      executor runs it. There is no second derivation that could differ.
 *   3. TENANT FIRST. Every write is scoped to `user_id`. A campaign id is checked against the
 *      campaigns the tenant's own Meta token can see, and an enquiry is re-read before it is moved.
 *   4. VERIFIED, NOT ASSUMED. Meta answers `{"success":true}` for updates it ignores, and a Supabase
 *      update that matches no row returns no error. Each action reads its result back and reports
 *      what the row now says — including "not confirmed".
 *   5. IDEMPOTENT, AND STOPS. Running a fix twice says "already done" instead of doing it twice, and
 *      a run stops at the first fix it cannot confirm rather than pressing on through a list.
 *   6. NO MODEL IN THE LOOP. The whole point of replacing "ask the agent" with "do it" is that the
 *      decision is already made. The executor must not be able to start one.
 *
 *   npm run verify:ceo-fix
 */
import fs from 'node:fs';
import {
  analyseDay,
  describeFixAction,
  fixNeedsApproval,
  findingNeedsApproval,
  MAX_FIX_ENQUIRIES,
  MAX_FIXES_PER_KIND,
  type DayMetrics,
  type DaySources,
  type Finding,
  type FixAction,
} from '../lib/agent/ceo-findings';
import {
  applyFixAction,
  MAX_FIX_ACTIONS_PER_RUN,
  planFixActions,
  runFixActions,
  type MetaCampaign,
  type MetaControl,
} from '../lib/agent/ceo-fix';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = '') {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
  }
}
const head = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 60 - title.length))}`);

const OWNER = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_TENANT = 'bbbbbbbb-0000-4000-8000-000000000002';

// ── a day with every kind of fixable mess in it ────────────────────────────────────────────────

function baseMetrics(sources?: DaySources): DayMetrics {
  return {
    window: { from: '2026-02-01', to: '2026-02-02' },
    leads: { created: 9, contacted: 0, replied: 0, booked: 0, lost: 0, previousCreated: 4, last7Days: 9 },
    calls: { placed: 6, connected: 3, averageSeconds: 90 },
    whatsapp: { sent: 20, replied: 4 },
    campaigns: { active: 2, spendPaise: 240_000, leads: 0, previousCplPaise: null },
    content: { published: 1, created: 1 },
    credits: { balance: 4_000, spentLast7Days: 700 },
    routines: { ran: 0, failed: 0 },
    ...(sources ? { sources } : {}),
  };
}

const fullSources = (): DaySources => ({
  deadCampaigns: [
    { id: 'camp-big', name: 'Big spend, no enquiries', spendPaise: 180_000 },
    { id: 'camp-small', name: 'Small spend, no enquiries', spendPaise: 20_000 },
    { id: 'camp-tiny', name: 'Tiny spend', spendPaise: 5_000 },
    { id: 'camp-fourth', name: 'Fourth one', spendPaise: 1_000 },
  ],
  dailyJobs: [
    { id: 'job-off', name: 'Daily marketing', enabled: false },
    { id: 'job-on', name: 'Weekly recap', enabled: true },
  ],
  failedRuns: [
    { routineId: 'job-off', jobName: 'Daily marketing' },
    { routineId: 'job-off', jobName: 'Daily marketing' },
  ],
  waitingEnquiries: [
    { id: 'lead-1' },
    { id: 'lead-2' },
    { id: 'lead-3' },
  ],
  stoppedBroadcasts: [
    { id: 'bcast-1', name: 'Investment launch', reason: 'payment issue 131042', failed: 40, pending: 374 },
  ],
  teamLoad: [
    { id: 'agent-1', name: 'Amish', assigned: 9, untouched: 9 },
    { id: 'agent-2', name: 'Rohit', assigned: 0, untouched: 0 },
  ],
  socials: { connected: 2, publishedLast7Days: 0, publishedLast30Days: 5, lastPublishedAt: new Date(Date.now() - 12 * 86_400_000).toISOString() },
});

head('1. Every line the owner reads before approving is plain language');

{
  const actions: FixAction[] = [
    { kind: 'pause_advert', campaignId: 'camp-1', campaignName: 'Diwali offer' },
    { kind: 'switch_on_daily_job', routineId: 'job-1', jobName: 'Daily marketing' },
    { kind: 'run_daily_job_now', routineId: 'job-1', jobName: 'Daily marketing' },
    { kind: 'hand_enquiries_to_team', enquiryIds: ['a', 'b', 'c'] },
    { kind: 'stop_broadcast', broadcastId: 'b-1', broadcastName: 'Investment launch' },
  ];
  const BANNED: { pattern: RegExp; why: string }[] = [
    { pattern: /\bCPL\b/i, why: 'cost per lead' },
    { pattern: /\bCTR\b/i, why: 'click-through rate' },
    { pattern: /\bad ?sets?\b/i, why: 'an internal Meta object' },
    { pattern: /\bcampaigns?\b/i, why: 'say "advert"' },
    { pattern: /\broutines?\b/i, why: 'say "daily job"' },
    { pattern: /\bleads?\b/i, why: 'say "enquiries"' },
    { pattern: /\bpipeline\b/i, why: 'no' },
    { pattern: /\bcadence\b/i, why: 'no' },
    { pattern: /\bbroadcasts?\b/i, why: 'say "WhatsApp campaign"' },
  ];
  for (const action of actions) {
    const text = describeFixAction(action);
    const hits = BANNED.filter((entry) => entry.pattern.test(text)).map((entry) => entry.why);
    check(`"${action.kind}" is described without jargon`, hits.length === 0, hits.join(', ') || text.slice(0, 70));
    check(`"${action.kind}" says what will happen in one sentence`, text.length > 20 && text.length < 200, `${text.length} chars`);
  }
  check(
    'the enquiry count is in the sentence, not left to the reader',
    /3 enquiries/.test(describeFixAction(actions[3])),
    describeFixAction(actions[3]),
  );
  check(
    'one enquiry reads as singular',
    /1 enquiry /.test(describeFixAction({ kind: 'hand_enquiries_to_team', enquiryIds: ['only-one'] })),
    describeFixAction({ kind: 'hand_enquiries_to_team', enquiryIds: ['only-one'] }),
  );
}

head('2. Money and messages ask first; switching something back on does not');

{
  check('pausing a live advert asks first', fixNeedsApproval({ kind: 'pause_advert', campaignId: 'c', campaignName: 'n' }));
  check('stopping a WhatsApp campaign asks first', fixNeedsApproval({ kind: 'stop_broadcast', broadcastId: 'b', broadcastName: 'n' }));
  check('spending credits now asks first', fixNeedsApproval({ kind: 'run_daily_job_now', routineId: 'r', jobName: 'n' }));
  check(
    'switching the daily marketing back on does NOT ask',
    !fixNeedsApproval({ kind: 'switch_on_daily_job', routineId: 'r', jobName: 'n' }),
  );
  check(
    'sharing out enquiries does NOT ask — it messages nobody and spends nothing',
    !fixNeedsApproval({ kind: 'hand_enquiries_to_team', enquiryIds: ['a'] }),
  );

  const shared: Finding = {
    id: 'leads-untouched',
    severity: 'blocked',
    title: '9 people asked and nobody replied',
    evidence: '9 enquiries came in and none of them has been contacted yet.',
    recommendation: 'Share them out.',
    needsReview: false,
    actions: [{ kind: 'hand_enquiries_to_team', enquiryIds: ['a'] }],
  };
  check('a finding with only safe fixes needs no approval', !findingNeedsApproval(shared));
  check(
    'one dangerous action inside a finding makes the whole finding need approval',
    findingNeedsApproval({ ...shared, actions: [...shared.actions!, { kind: 'pause_advert', campaignId: 'c', campaignName: 'n' }] }),
  );
}

head('3. Nothing is offered unless the same read produced the rows');

{
  const withoutSources = analyseDay(baseMetrics());
  check(
    'with no source rows, no finding offers a fix',
    withoutSources.every((finding) => (finding.actions?.length ?? 0) === 0),
    withoutSources.map((finding) => finding.id).join(', '),
  );

  const withSources = analyseDay(baseMetrics(fullSources()));
  const byId = (id: string) => withSources.find((finding) => finding.id === id);

  const ads = byId('spend-no-leads');
  check(
    'spending with no enquiries offers to stop the adverts that took the money',
    ads?.actions?.every((action) => action.kind === 'pause_advert') === true && (ads?.actions?.length ?? 0) > 0,
    String(ads?.actions?.length ?? 0),
  );
  check(
    `at most ${MAX_FIXES_PER_KIND} adverts are in one approval, so the list stays readable`,
    (ads?.actions?.length ?? 0) <= MAX_FIXES_PER_KIND,
    String(ads?.actions?.length ?? 0),
  );
  check(
    'the evidence names the adverts, because "your ads" is not actionable',
    /Big spend, no enquiries/.test(String(ads?.evidence)),
    String(ads?.evidence).slice(-90),
  );

  const untouched = byId('leads-untouched');
  check(
    'the waiting enquiries become one "share them out" action',
    untouched?.actions?.length === 1 && untouched.actions[0].kind === 'hand_enquiries_to_team',
    String(untouched?.actions?.[0]?.kind),
  );
  check(
    'and it carries the real ids, not a count',
    untouched?.actions?.[0]?.kind === 'hand_enquiries_to_team' &&
      untouched.actions[0].enquiryIds.join(',') === 'lead-1,lead-2,lead-3',
    String((untouched?.actions?.[0] as any)?.enquiryIds?.join(',')),
  );
  check(
    'the holder is named when the read knows who is sitting on them',
    /Amish is holding 9/.test(String(untouched?.evidence)),
    String(untouched?.evidence).slice(-60),
  );

  const stalled = byId('engine-not-run');
  check(
    'a switched-off daily job offers to switch back on',
    stalled?.actions?.every((action) => action.kind === 'switch_on_daily_job') === true && (stalled?.actions?.length ?? 0) === 1,
    String(stalled?.actions?.length ?? 0),
  );
  check(
    'and only for the jobs that are actually off',
    (stalled?.actions?.[0] as any)?.routineId === 'job-off',
    String((stalled?.actions?.[0] as any)?.routineId),
  );

  const broadcast = withSources.find((finding) => finding.id === 'broadcast-stopped');
  check(
    'a WhatsApp campaign that died mid-send offers to close it out',
    broadcast?.actions?.[0]?.kind === 'stop_broadcast',
    String(broadcast?.actions?.[0]?.kind),
  );
  check(
    'and says how many people never got it',
    /\b374\b/.test(String(broadcast?.title)),
    String(broadcast?.title),
  );

  const socials = withSources.find((finding) => finding.id === 'socials-quiet');
  check('pages that post nothing are called out', Boolean(socials), String(socials?.title));
  check('and that one is advice, not a button — publishing is a judgement call', (socials?.actions?.length ?? 0) === 0);
}

head('3b. A broken ad connection is the bottleneck that hides the rest');

{
  const broken = analyseDay(
    baseMetrics({
      connection: {
        verdict: 'token_invalid',
        sentence: 'Meta answered: this login has expired. Reconnect the account to continue.',
      },
      deadCampaigns: [],
    }),
  );
  const finding = broken.find((entry) => entry.id === 'connection-broken');
  check('a refused Meta connection is reported as blocked', finding?.severity === 'blocked', String(finding?.severity));
  check(
    'it says what is unknown rather than implying nothing was spent',
    /unknown rather than zero/.test(String(finding?.evidence)),
    String(finding?.evidence).slice(-70),
  );
  check(
    'it names the one step the owner must take',
    /Settings → Facebook and reconnect/.test(String(finding?.recommendation)),
    String(finding?.recommendation).slice(0, 60),
  );
  check('and offers no button, because a tap cannot fix a login', (finding?.actions?.length ?? 0) === 0);

  const healthy = analyseDay(baseMetrics({ connection: undefined }));
  check(
    'an account with no fault is not told anything about Meta',
    !healthy.some((entry) => entry.id === 'connection-broken'),
    healthy.map((entry) => entry.id).join(', '),
  );
}

head('4. The cap on a single enquiry share-out');

{
  const many = Array.from({ length: MAX_FIX_ENQUIRIES + 50 }, (_, index) => ({ id: `lead-${index}` }));
  const findings = analyseDay(baseMetrics({ ...fullSources(), waitingEnquiries: many }));
  const untouched = findings.find((finding) => finding.id === 'leads-untouched');
  const ids = (untouched?.actions?.[0] as any)?.enquiryIds ?? [];
  check(
    `one share-out never carries more than ${MAX_FIX_ENQUIRIES} enquiries`,
    ids.length === MAX_FIX_ENQUIRIES,
    String(ids.length),
  );
}

head('5. The preview and the run are the same list');

{
  const finding = analyseDay(baseMetrics(fullSources())).find((entry) => entry.id === 'spend-no-leads')!;
  check(
    'planFixActions returns exactly the finding\'s own actions',
    planFixActions(finding).length === (finding.actions?.length ?? 0),
    String(planFixActions(finding).length),
  );
  check(
    'asking for one kind runs that kind only',
    planFixActions(finding, ['pause_advert']).every((action) => action.kind === 'pause_advert'),
  );
  check(
    'asking for a kind the finding does not have runs nothing',
    planFixActions(finding, ['stop_broadcast']).length === 0,
  );
  const tooMany: Finding = {
    ...finding,
    actions: Array.from({ length: 20 }, (_, index): FixAction => ({
      kind: 'pause_advert',
      campaignId: `c-${index}`,
      campaignName: `n-${index}`,
    })),
  };
  check(
    `no approval can carry more than ${MAX_FIX_ACTIONS_PER_RUN} actions`,
    planFixActions(tooMany).length === MAX_FIX_ACTIONS_PER_RUN,
    String(planFixActions(tooMany).length),
  );
}

// ── a fake database that enforces the same filters PostgREST would ─────────────────────────────

type Row = Record<string, any>;

class FakeQuery {
  private filters: { op: 'eq' | 'in' | 'is'; column: string; value: any }[] = [];
  private mode: 'select' | 'update' | 'insert' = 'select';
  private payload: Row | null = null;
  private wantsRows = false;

  constructor(private db: FakeDb, private table: string) {}

  select() {
    this.wantsRows = true;
    return this;
  }
  eq(column: string, value: any) {
    this.filters.push({ op: 'eq', column, value });
    return this;
  }
  in(column: string, values: any[]) {
    this.filters.push({ op: 'in', column, value: values });
    return this;
  }
  is(column: string, value: any) {
    this.filters.push({ op: 'is', column, value });
    return this;
  }
  gte() { return this; }
  lt() { return this; }
  order() { return this; }
  limit() { return this; }
  update(payload: Row) {
    this.mode = 'update';
    this.payload = payload;
    return this;
  }
  insert(payload: Row) {
    this.mode = 'insert';
    this.payload = payload;
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((filter) => {
      if (filter.op === 'eq') return String(row[filter.column]) === String(filter.value);
      if (filter.op === 'in') return (filter.value as any[]).map(String).includes(String(row[filter.column]));
      return row[filter.column] === filter.value;
    });
  }

  private run(): { data: any; error: any } {
    const rows = this.db.rows(this.table);
    if (this.mode === 'select') {
      const found = rows.filter((row) => this.matches(row));
      return { data: found.map((row) => ({ ...row })), error: null };
    }
    if (this.mode === 'update') {
      const touched = rows.filter((row) => this.matches(row));
      for (const row of touched) Object.assign(row, this.payload);
      this.db.writes.push({ table: this.table, rows: touched.map((row) => String(row.id)), payload: this.payload });
      return { data: this.wantsRows ? touched.map((row) => ({ ...row })) : null, error: null };
    }
    const inserted = { id: `${this.table}-${rows.length + 1}`, ...(this.payload ?? {}) };
    rows.push(inserted);
    this.db.writes.push({ table: this.table, rows: [String(inserted.id)], payload: this.payload });
    return { data: this.wantsRows ? [inserted] : null, error: null };
  }

  maybeSingle() {
    const { data, error } = this.run();
    return Promise.resolve({ data: Array.isArray(data) ? data[0] ?? null : data, error });
  }
  single() {
    return this.maybeSingle();
  }
  // Thenable, so `await supabase.from(...).update(...).eq(...)` resolves like the real client.
  then(onFulfilled: any, onRejected?: any) {
    return Promise.resolve(this.run()).then(onFulfilled, onRejected);
  }
}

class FakeDb {
  writes: { table: string; rows: string[]; payload: Row | null }[] = [];
  constructor(public tables: Record<string, Row[]>) {}
  rows(table: string) {
    this.tables[table] = this.tables[table] ?? [];
    return this.tables[table];
  }
  from(table: string) {
    return new FakeQuery(this, table) as any;
  }
}

function fakeMeta(campaigns: MetaCampaign[], opts: { ignorePause?: boolean } = {}) {
  const state = campaigns.map((campaign) => ({ ...campaign }));
  const control: MetaControl & { calls: string[] } = {
    calls: [],
    async readCampaigns() {
      control.calls.push('read');
      return state.map((campaign) => ({ ...campaign }));
    },
    async setStatus(campaignId, status) {
      control.calls.push(`set:${campaignId}:${status}`);
      if (opts.ignorePause) return; // Meta's silent no-op
      const found = state.find((campaign) => campaign.id === campaignId);
      if (found) {
        found.status = status;
        found.effectiveStatus = status;
      }
    },
  };
  return control;
}

head('6. Pausing an advert: ownership, verification, idempotency');

{
  const db = new FakeDb({ profiles: [], business_routines: [], routine_runs: [], leads: [], whatsapp_broadcasts: [] });
  const meta = fakeMeta([
    { id: 'camp-mine', name: 'Diwali offer', status: 'ACTIVE', effectiveStatus: 'ACTIVE' },
    { id: 'camp-paused', name: 'Already off', status: 'PAUSED', effectiveStatus: 'PAUSED' },
  ]);

  const paused = await applyFixAction(
    db as any,
    OWNER,
    { kind: 'pause_advert', campaignId: 'camp-mine', campaignName: 'Diwali offer' },
    { deps: { meta } },
  );
  check('a live advert is paused and Meta confirms it', paused.ok && paused.changed === 1, paused.detail);
  check('the receipt says what it did, in past tense', /is stopped/.test(paused.detail), paused.detail);
  check('it read the account back before claiming anything', meta.calls.filter((call) => call === 'read').length === 2, meta.calls.join(' '));

  const again = await applyFixAction(
    db as any,
    OWNER,
    { kind: 'pause_advert', campaignId: 'camp-mine', campaignName: 'Diwali offer' },
    { deps: { meta } },
  );
  check('pausing it twice is safe and says it was already done', again.ok && again.alreadyDone === true && again.changed === 0, again.detail);

  const notMine = await applyFixAction(
    db as any,
    OWNER,
    { kind: 'pause_advert', campaignId: 'camp-somebody-else', campaignName: 'Their advert' },
    { deps: { meta } },
  );
  check(
    'a campaign id that is not on this account is refused, not paused',
    !notMine.ok && !meta.calls.some((call) => call.startsWith('set:camp-somebody-else')),
    notMine.detail,
  );

  const metaDown = fakeMeta([{ id: 'camp-mine', name: 'Diwali offer', status: 'ACTIVE', effectiveStatus: 'ACTIVE' }]);
  metaDown.readCampaigns = async () => null;
  const blind = await applyFixAction(
    db as any,
    OWNER,
    { kind: 'pause_advert', campaignId: 'camp-mine', campaignName: 'Diwali offer' },
    { deps: { meta: metaDown } },
  );
  check(
    'when Meta cannot be read nothing is changed',
    !blind.ok && !metaDown.calls.some((call) => call.startsWith('set:')),
    blind.detail,
  );

  // Meta answers `{"success": true}` for updates it silently ignores. The report must not claim it.
  const silent = fakeMeta([{ id: 'camp-mine', name: 'Diwali offer', status: 'ACTIVE', effectiveStatus: 'ACTIVE' }], { ignorePause: true });
  const unconfirmed = await applyFixAction(
    db as any,
    OWNER,
    { kind: 'pause_advert', campaignId: 'camp-mine', campaignName: 'Diwali offer' },
    { deps: { meta: silent } },
  );
  check(
    'a change Meta accepted but did not apply is reported as unconfirmed',
    !unconfirmed.ok && /still shows it as ACTIVE/.test(unconfirmed.detail),
    unconfirmed.detail,
  );

  const noMeta = await applyFixAction(db as any, OWNER, { kind: 'pause_advert', campaignId: 'c', campaignName: 'n' });
  check('with no Meta connection it says so instead of pretending', !noMeta.ok && /not connected/.test(noMeta.detail), noMeta.detail);
}

head('7. Switching a daily job back on, and never for another tenant');

{
  const db = new FakeDb({
    profiles: [],
    business_routines: [
      { id: 'job-off', user_id: OWNER, name: 'Daily marketing', enabled: false, cadence: 'daily', run_at_hour: 9, timezone: 'Asia/Kolkata', next_run_at: '2020-01-01T00:00:00.000Z' },
      { id: 'job-theirs', user_id: OTHER_TENANT, name: 'Their job', enabled: false, cadence: 'daily', run_at_hour: 9, timezone: 'Asia/Kolkata' },
      { id: 'job-on', user_id: OWNER, name: 'Weekly recap', enabled: true, cadence: 'weekly', run_at_hour: 9, timezone: 'Asia/Kolkata' },
      { id: 'job-dry', user_id: OWNER, name: 'Festival post', enabled: false, cadence: 'daily', run_at_hour: 9, timezone: 'Asia/Kolkata' },
    ],
    routine_runs: [],
    leads: [],
    whatsapp_broadcasts: [],
  });

  const switched = await applyFixAction(db as any, OWNER, { kind: 'switch_on_daily_job', routineId: 'job-off', jobName: 'Daily marketing' });
  check('a switched-off job is switched back on', switched.ok && switched.changed === 1, switched.detail);
  check(
    'and its next run is recomputed, so it does not fire the moment it is switched on',
    new Date(String(db.tables.business_routines[0].next_run_at)).getTime() > Date.now(),
    String(db.tables.business_routines[0].next_run_at),
  );

  const twice = await applyFixAction(db as any, OWNER, { kind: 'switch_on_daily_job', routineId: 'job-off', jobName: 'Daily marketing' });
  check('doing it twice says already on', twice.ok && twice.alreadyDone === true, twice.detail);

  db.writes.length = 0;
  const theirs = await applyFixAction(db as any, OWNER, { kind: 'switch_on_daily_job', routineId: 'job-theirs', jobName: 'Their job' });
  check(
    'another tenant\'s job cannot be switched on, and no write happens',
    !theirs.ok && db.writes.length === 0 && db.tables.business_routines[1].enabled === false,
    theirs.detail,
  );

  const dry = await applyFixAction(db as any, OWNER, { kind: 'switch_on_daily_job', routineId: 'job-dry', jobName: 'Festival post' }, { dryRun: true });
  check(
    'a rehearsal writes nothing and says it was a rehearsal',
    dry.ok && dry.dryRun === true && db.writes.length === 0 && db.tables.business_routines.find((row) => row.id === 'job-dry')!.enabled === false,
    dry.detail,
  );
}

head('8. Sharing enquiries out: ownership, re-derivation, round robin');

{
  const db = new FakeDb({
    profiles: [
      { id: 'agent-1', parent_id: OWNER, role: 'agent', full_name: 'Amish', business_name: 'Amish' },
      { id: 'agent-2', parent_id: OWNER, role: 'agent', full_name: 'Rohit', business_name: 'Rohit' },
      { id: OWNER, role: 'admin', full_name: 'Owner', business_name: 'The business' },
      { id: 'agent-theirs', parent_id: OTHER_TENANT, role: 'agent', full_name: 'Not mine' },
    ],
    business_routines: [],
    routine_runs: [],
    whatsapp_broadcasts: [],
    leads: [
      { id: 'lead-1', user_id: OWNER, assigned_to: null, status: 'new' },
      { id: 'lead-2', user_id: OWNER, assigned_to: null, status: 'new' },
      { id: 'lead-3', user_id: OWNER, assigned_to: 'agent-1', status: 'new' },
      { id: 'lead-4', user_id: OTHER_TENANT, assigned_to: null, status: 'new' },
    ],
  });

  const shared = await applyFixAction(db as any, OWNER, {
    kind: 'hand_enquiries_to_team',
    enquiryIds: ['lead-1', 'lead-2', 'lead-3', 'lead-4', 'does-not-exist'],
  });
  check('the open enquiries are shared out', shared.ok && shared.changed === 2, shared.detail);
  check(
    'an enquiry somebody already holds is left alone',
    db.tables.leads.find((row) => row.id === 'lead-3')!.assigned_to === 'agent-1',
    String(db.tables.leads.find((row) => row.id === 'lead-3')!.assigned_to),
  );
  check(
    'another tenant\'s enquiry is never touched',
    db.tables.leads.find((row) => row.id === 'lead-4')!.assigned_to === null,
    String(db.tables.leads.find((row) => row.id === 'lead-4')!.assigned_to),
  );
  check(
    'the count in the receipt is what really moved',
    /2 enquiries are now shared/.test(shared.detail),
    shared.detail,
  );
  const assignedTo = db.tables.leads
    .filter((row) => ['lead-1', 'lead-2'].includes(String(row.id)))
    .map((row) => String(row.assigned_to));
  check(
    'the split is round robin across the team, in a stable order',
    assignedTo[0] !== assignedTo[1] && assignedTo.every((id) => ['agent-1', 'agent-2', OWNER].includes(id)),
    assignedTo.join(' → '),
  );

  const nothingLeft = await applyFixAction(db as any, OWNER, { kind: 'hand_enquiries_to_team', enquiryIds: ['lead-1', 'lead-2'] });
  check('a second run finds them already taken and says so', nothingLeft.ok && nothingLeft.alreadyDone === true, nothingLeft.detail);

  const empty = await applyFixAction(db as any, OWNER, { kind: 'hand_enquiries_to_team', enquiryIds: [] });
  check('an empty list is refused rather than looping', !empty.ok, empty.detail);
}

head('9. Stopping a WhatsApp campaign that died mid-send');

{
  const db = new FakeDb({
    profiles: [],
    business_routines: [],
    routine_runs: [],
    leads: [],
    whatsapp_broadcasts: [
      { id: 'bcast-1', user_id: OWNER, title: 'Investment launch', status: 'paused', pending_count: 0 },
      { id: 'bcast-theirs', user_id: OTHER_TENANT, title: 'Not mine', status: 'paused', pending_count: 374 },
    ],
  });

  const done = await applyFixAction(db as any, OWNER, { kind: 'stop_broadcast', broadcastId: 'bcast-1', broadcastName: 'Investment launch' });
  check('a campaign with nobody waiting is reported as already closed out', done.ok && done.alreadyDone === true, done.detail);

  const theirs = await applyFixAction(db as any, OWNER, { kind: 'stop_broadcast', broadcastId: 'bcast-theirs', broadcastName: 'Not mine' });
  check('another tenant\'s campaign cannot be stopped', !theirs.ok && db.writes.length === 0, theirs.detail);
}

head('10. A failing fix stops the run instead of pressing on');

{
  const db = new FakeDb({ profiles: [], business_routines: [], routine_runs: [], leads: [], whatsapp_broadcasts: [] });
  const meta = fakeMeta([{ id: 'camp-ok', name: 'Works', status: 'ACTIVE', effectiveStatus: 'ACTIVE' }]);

  const run = await runFixActions(
    db as any,
    OWNER,
    [
      { kind: 'pause_advert', campaignId: 'camp-ok', campaignName: 'Works' },
      { kind: 'pause_advert', campaignId: 'camp-gone', campaignName: 'Gone' },
      { kind: 'pause_advert', campaignId: 'camp-ok', campaignName: 'Works' },
    ],
    { deps: { meta } },
  );
  check('the run reports failure', run.ok === false && run.stoppedAt === 'pause_advert', String(run.stoppedAt));
  check('it stopped at the failure instead of running the rest', run.results.length === 2, `${run.results.length} results`);
  check('what did work is still reported', run.results[0].ok === true && run.results[1].ok === false, run.results.map((result) => result.ok).join(','));
}

head('11. No model in the loop, and no ids from the client');

{
  const fixSource = fs.readFileSync('lib/agent/ceo-fix.ts', 'utf8');
  const routeSource = fs.readFileSync('app/api/agent/ceo/fix/route.ts', 'utf8');

  for (const forbidden of ['streamText', 'generateText', 'runAgentTurn', 'runOrchestrator', 'createMetaGraphTools', 'openai', 'anthropic']) {
    check(`the executor never starts a model or an agent: no ${forbidden}`, !fixSource.includes(forbidden));
  }

  // Every write is tenant-scoped: the service role key bypasses RLS, so this is the only guard there is.
  const updateBlocks = fixSource.split(/\.update\(/).slice(1);
  check(
    'every update is scoped to one user',
    updateBlocks.length > 0 && updateBlocks.every((block) => block.slice(0, 400).includes(".eq('user_id', userId)")),
    `${updateBlocks.length} update(s)`,
  );

  check(
    'the route takes a finding id and nothing else that names a row',
    /findingId/.test(routeSource) &&
      !/body\?\.\s*(campaignId|enquiryIds|leadIds|broadcastId|routineId)/.test(routeSource),
  );
  check(
    'the actions executed come from the fresh analysis, not from the request',
    /analyseDay\(metrics\)/.test(routeSource) && /findings\.find\(/.test(routeSource) && /planFixActions\(finding/.test(routeSource),
  );
  check('nothing is written without an explicit confirmation', /confirm === true/.test(routeSource) && /if \(!confirm\)/.test(routeSource));
  check('every attempt is recorded', /event_type: 'CEO_FIX'/.test(routeSource));
  check(
    'acting requires the caller to be allowed to act for that account',
    /resolveActingUser/.test(routeSource),
  );
}

console.log(`\n${'='.repeat(64)}`);
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) {
  console.log('\nA one-tap fix that changes the wrong thing is worse than a paragraph. Fix the code, not the check.');
  process.exit(1);
}
console.log('The report can act, only on what it measured, only after an explicit yes — and it proves what it changed.');
