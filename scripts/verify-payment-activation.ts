/* eslint-disable @typescript-eslint/no-explicit-any --
 * Test harness: the fake database and the rows handed to the production code are intentionally
 * untyped, mirroring how Supabase returns data to the real code.
 */
/**
 * Can a customer pay and still be locked out?
 *
 * On 2026-12-01 a prospect bought the ₹999 / 7-day trial (₹1,179 with GST) and his account was not
 * activated. The payment was captured at 07:15:02 UTC. What was in the database afterwards:
 *
 *   07:15:05  TWO identical `+1000` ledger rows, `via Webhook`, `ref` NULL — one payment,
 *             two credit grants, because `payment.captured` and `order.paid` both fire and the
 *             webhook had no idempotency key.
 *   07:15:20  the browser's verify call granted the documented trial split (600 AI + 400 calling).
 *   07:20:07  a human edited `subscription_valid_until` by hand, seven days out.
 *
 * The root cause was arithmetic in the webhook:
 *
 *     planValidUntil.setMonth(planValidUntil.getMonth() + durationMonths)
 *
 * with `durationMonths: 0.23`. `Date#setMonth` returns the SAME instant for a fraction smaller than
 * a day-of-month, so `subscription_valid_until` was written as the moment of the payment. The
 * webhook arrives about three seconds after capture — before the browser's verify call can finish —
 * so `decidePaywall` read the account as `expired` and sent a customer who had just paid ₹1,179 back
 * to the paywall. The verify route could have repaired it, except it short-circuited on `duplicate`
 * (the webhook had already claimed nothing but the row was unpaid) and answered HTTP 200.
 *
 * This gate pins the four things that made that possible, and can be run without a database, a
 * network or a payment:
 *
 *   1. `planEndDate` can never produce an end date at or before "now", for ANY plan in
 *      RAZORPAY_PLANS — including the 0.23-month trial.
 *   2. One payment is one credit grant, whatever order the webhook and the verify call arrive in,
 *      and however many times Razorpay delivers the event.
 *   3. A payment whose credits were already claimed but whose plan was never written is REPAIRED,
 *      not silently accepted.
 *   4. A failed write is reported as a failure, so the gateway retries instead of a customer
 *      being left on the paywall with a 200 in the logs.
 *
 *   npm run verify:payment-activation
 */
import fs from 'node:fs';
import { RAZORPAY_PLANS } from '../utils/razorpay';
import { planEndDate, DAYS_PER_MONTH_FOR_FRACTIONS } from '../lib/automation/plan-duration';
import {
  activateSubscription,
  allowedProfilePatch,
  mergeClientFeatures,
  PROFILE_PLAN_COLUMNS,
} from '../lib/automation/subscription-activation';
import { grantTrialCreditsOnce } from '../lib/automation/billing';
import { decidePaywall } from '../lib/entitlements';
import { handleRazorpayEvent } from '../lib/automation/razorpay-webhook';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
  }
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const DAYS = (from: Date, to: Date) => (to.getTime() - from.getTime()) / MS_PER_DAY;

// ─────────────────────────────────────────────────────────────────────────────
// A fake Supabase admin that implements the SAME contract as the real one for the three calls
// this path makes: read a profile, write a profile, and claim a credit grant by unique `ref`.
// The RPC behaviour is copied from the deployed SQL (`grant_credits_once`): a duplicate ref returns
// NULL, which the TypeScript layer reads as "already applied".
// ─────────────────────────────────────────────────────────────────────────────
interface FakeOptions {
  profile?: Record<string, any> | null;
}

class FakeDb {
  profile: Record<string, any> | null;
  ledger: Record<string, any>[] = [];
  refs = new Set<string>();
  failProfileWrite = false;
  rpcCalls: string[] = [];

  constructor(opts: FakeOptions = {}) {
    this.profile = opts.profile ? { ...opts.profile } : null;
  }

  from(table: string) {
    return makeQuery(this, table);
  }

  async rpc(name: string, args: Record<string, any>) {
    this.rpcCalls.push(name);
    if (name !== 'grant_credits_once' && name !== 'grant_calling_credits_once') {
      return { data: null, error: { code: '42883', message: `function ${name} not found` } };
    }
    const ref = args.p_ref;
    if (!ref) return { data: null, error: { message: 'a ref is required' } };
    if (!this.profile) return { data: null, error: { message: 'no profile' } };
    if (this.refs.has(ref)) return { data: null, error: null }; // duplicate => NULL => duplicate
    this.refs.add(ref);
    this.ledger.push({
      user_id: args.p_user_id,
      amount: args.p_amount,
      category: args.p_category,
      description: args.p_description,
      ref,
    });
    const column = name === 'grant_credits_once' ? 'credits' : 'calling_credits';
    this.profile[column] = Number(this.profile[column] || 0) + Number(args.p_amount || 0);
    return { data: this.profile[column], error: null };
  }
}

function makeQuery(db: FakeDb, table: string): any {
  const q: any = {
    _op: 'select',
    _cols: '*',
    _payload: null,
    _filter: {} as Record<string, any>,
    _limit: null as number | null,
    _returnRows: false,
    select(cols = '*') {
      q._cols = cols;
      if (q._op === 'update') q._returnRows = true;
      return q;
    },
    update(patch: Record<string, any>) {
      q._op = 'update';
      q._payload = patch;
      return q;
    },
    insert(rows: any) {
      q._op = 'insert';
      q._payload = rows;
      return q;
    },
    eq(column: string, value: any) {
      q._filter[column] = value;
      return q;
    },
    limit(n: number) {
      q._limit = n;
      return q;
    },
    maybeSingle() {
      return q._exec(true);
    },
    single() {
      return q._exec(true);
    },
    then(resolve: any, reject: any) {
      return q._exec(false).then(resolve, reject);
    },
    async _exec(single: boolean) {
      const all =
        table === 'profiles'
          ? db.profile
            ? [db.profile]
            : []
          : table === 'credit_transactions'
            ? db.ledger
            : [];
      const matched = all.filter((row) =>
        Object.entries(q._filter).every(([column, value]) => row[column] === value),
      );

      if (q._op === 'insert') {
        const rows = Array.isArray(q._payload) ? q._payload : [q._payload];
        for (const row of rows) {
          if (row.ref) {
            if (db.refs.has(row.ref)) {
              return { data: null, error: { code: '23505', message: 'duplicate key value' } };
            }
            db.refs.add(row.ref);
          }
          db.ledger.push({ ...row });
        }
        return { data: null, error: null };
      }

      if (q._op === 'update') {
        if (table === 'profiles' && db.failProfileWrite) {
          return { data: null, error: { message: 'simulated write failure' } };
        }
        if (matched.length === 0) {
          return { data: q._returnRows ? [] : null, error: null };
        }
        if (table === 'profiles' && db.profile) {
          Object.assign(db.profile, q._payload);
        }
        return {
          data: q._returnRows ? matched.map((row) => ({ id: row.id })) : null,
          error: null,
        };
      }

      const limited = q._limit ? matched.slice(0, q._limit) : matched;
      if (single) {
        if (limited.length === 0) return { data: null, error: null };
        return { data: { ...limited[0] }, error: null };
      }
      return { data: limited.map((row) => ({ ...row })), error: null };
    },
  };
  return q;
}

/** A brand-new signup: paid nothing, entitled to nothing. */
const freshProfile = (overrides: Record<string, any> = {}) => ({
  id: 'user-under-test',
  email: 'raghavendralanddevelopers@gmail.com',
  role: null,
  parent_id: null,
  agency_id: null,
  credits: 0,
  calling_credits: 0,
  subscription_plan: null,
  subscription_status: null,
  subscription_valid_until: null,
  client_features: null,
  ...overrides,
});

/** The notes Razorpay actually stored on the order for that trial. */
const trialNotes = {
  userId: 'user-under-test',
  userEmail: 'raghavendralanddevelopers@gmail.com',
  type: 'subscription',
  planId: 'trial',
  durationMonths: 0.23,
  durationDays: 7,
  paymentType: 'one_time',
  creditsIncluded: 1000,
  basePrice: 999,
  gstAmount: 180,
  isTrial: true,
  itemName: '7 DAYS TRIAL PASS',
  app: 'NobogentAI',
};

const paymentCaptured = (paymentId: string, notes: Record<string, any> = trialNotes, now = new Date()) => ({
  event: 'payment.captured',
  payload: { payment: { entity: { id: paymentId, notes, created_at: Math.floor(now.getTime() / 1000) } } },
});
const orderPaid = (paymentId: string, notes: Record<string, any> = trialNotes, now = new Date()) => ({
  event: 'order.paid',
  payload: {
    payment: { entity: { id: paymentId, notes } },
    order: { entity: { id: 'order_test', notes, created_at: Math.floor(now.getTime() / 1000) } },
  },
});

async function main() {
  console.log('▸ the end date of a paid plan is never in the past');

  // This is the exact regression. `setMonth(getMonth() + 0.23)` is a no-op, which is how a plan that
  // had just been paid for was written as already expired.
  const now = new Date('2026-12-01T07:15:05.000Z');
  const brokenArithmetic = new Date(now.getTime());
  brokenArithmetic.setMonth(brokenArithmetic.getMonth() + 0.23);
  check(
    'the old formula is the bug: setMonth(+0.23) does not advance the date',
    brokenArithmetic.getTime() === now.getTime(),
    `it produced ${brokenArithmetic.toISOString()}`,
  );

  const trialEnd = planEndDate(RAZORPAY_PLANS['trial'], now);
  check(
    'the trial ends seven days out',
    Math.round(DAYS(now, trialEnd.end)) === 7,
    `${trialEnd.end.toISOString()} (${trialEnd.basis})`,
  );

  const fractional = planEndDate({ durationMonths: 0.23 }, now);
  check(
    'a fractional month is split into days, not truncated to nothing',
    DAYS(now, fractional.end) >= 6.9 && fractional.basis === 'fractional-months',
    `${DAYS(now, fractional.end).toFixed(2)} days at ${DAYS_PER_MONTH_FOR_FRACTIONS}-day months`,
  );

  const monthly = planEndDate(RAZORPAY_PLANS['1-month'], now);
  check(
    'the monthly plan ends a month out',
    DAYS(now, monthly.end) >= 28 && DAYS(now, monthly.end) <= 32,
    `${DAYS(now, monthly.end).toFixed(1)} days`,
  );

  // Not one plan in the pricing table may produce an expiry at or before the moment it was bought.
  const everyPlan = Object.entries(RAZORPAY_PLANS).map(([id, plan]) => {
    const end = planEndDate(plan, now);
    return { id, ahead: end.end.getTime() > now.getTime(), days: DAYS(now, end.end), basis: end.basis };
  });
  const expiredOnArrival = everyPlan.filter((p) => !p.ahead);
  check(
    'no plan in RAZORPAY_PLANS can be born already expired',
    expiredOnArrival.length === 0,
    everyPlan.map((p) => `${p.id}:${p.days.toFixed(1)}d`).join(' '),
  );
  check(
    'a plan that declares no duration still keeps the account reachable',
    planEndDate({}, now).basis === 'fallback' && DAYS(now, planEndDate({}, now).end) === 1,
    'one day, and flagged as a fallback so the caller can log it',
  );

  console.log('\n▸ one payment moves money once — the exact sequence that broke');
  {
    const db = new FakeDb({ profile: freshProfile() });
    const paymentId = 'pay_U6hEhstyfq9r3k';

    // 07:15:05 — Razorpay delivers the event the webhook used to expire the plan on.
    const first = await handleRazorpayEvent(paymentCaptured(paymentId), db, now);
    check('the webhook activates the plan', first.ok && first.handled === 'subscription', first.message);

    const decision = decidePaywall(db.profile, null, new Date(now.getTime() + 5000));
    check(
      'the customer who just paid is NOT sent to the paywall',
      decision.mustPay === false && decision.status === 'trialing',
      `status=${decision.status} reason=${decision.reason}`,
    );
    const until = new Date(db.profile!.subscription_valid_until);
    check(
      'the plan end date is seven days out, not the instant of payment',
      until.getTime() > new Date(now.getTime() + 6.9 * MS_PER_DAY).getTime(),
      db.profile!.subscription_valid_until,
    );
    check(
      'the trial is split 600 AI + 400 calling',
      db.profile!.credits === 600 && db.profile!.calling_credits === 400,
      `credits=${db.profile!.credits} calling=${db.profile!.calling_credits}`,
    );
    check(
      'the trial is recorded as a trial, once per user',
      db.profile!.subscription_status === 'trialing' &&
        db.profile!.client_features?.has_purchased_trial === true &&
        db.profile!.client_features?.trial_payment_ref === paymentId,
      JSON.stringify(db.profile!.client_features),
    );

    // 07:15:05 — the SAME payment, delivered a second time as `order.paid`. The old webhook credited
    // again: two `+1000` rows for one payment, with no ref to dedupe on.
    const replay = await handleRazorpayEvent(orderPaid(paymentId), db, now);
    check(
      'a second event for the same payment is a replay, not another sale',
      replay.ok && replay.duplicate === true,
      replay.message,
    );
    check(
      'no second credit grant',
      db.profile!.credits === 600 && db.profile!.calling_credits === 400 && db.ledger.length === 2,
      `credits=${db.profile!.credits} calling=${db.profile!.calling_credits} ledger rows=${db.ledger.length}`,
    );
    const afterReplay = new Date(db.profile!.subscription_valid_until);
    check(
      'a replay does not extend the plan either',
      Math.abs(afterReplay.getTime() - until.getTime()) < 1000,
      db.profile!.subscription_valid_until,
    );

    // 07:15:20 — the browser's verify call arrives after the webhook, for the same payment.
    const verifyLater = await activateSubscription(db, {
      userId: 'user-under-test',
      planId: 'trial',
      paymentId,
      paymentType: 'one_time',
      creditsToAdd: 1000,
      now: new Date(now.getTime() + 15_000),
      source: 'verify',
    });
    check(
      'the verify call arriving after the webhook does not credit again',
      verifyLater.ok && verifyLater.duplicate === true && db.ledger.length === 2,
      `duplicate=${verifyLater.duplicate} ledger rows=${db.ledger.length}`,
    );
    check(
      'the account is still entitled after both writers have run',
      decidePaywall(db.profile, null, new Date(now.getTime() + 60_000)).mustPay === false,
    );
  }

  console.log('\n▸ the same two writers, in the other order');
  {
    const db = new FakeDb({ profile: freshProfile() });
    const paymentId = 'pay_reverse_order';
    const verifyFirst = await activateSubscription(db, {
      userId: 'user-under-test',
      planId: 'trial',
      paymentId,
      creditsToAdd: 1000,
      now,
      source: 'verify',
    });
    const webhookSecond = await handleRazorpayEvent(paymentCaptured(paymentId), db, new Date(now.getTime() + 3000));
    check('verify then webhook: one activation', verifyFirst.ok && webhookSecond.ok, webhookSecond.message);
    check(
      'verify then webhook: the money still moved once',
      db.profile!.credits === 600 && db.profile!.calling_credits === 400 && db.ledger.length === 2,
      `credits=${db.profile!.credits} calling=${db.profile!.calling_credits} ledger rows=${db.ledger.length}`,
    );
    check(
      'verify then webhook: still entitled',
      decidePaywall(db.profile, null, new Date(now.getTime() + 60_000)).mustPay === false,
    );
  }

  console.log('\n▸ the half-done state: credits claimed, plan never written');
  {
    // This is what the customer was left in: the ledger held both trial grants and the wallet held
    // the credits, but `subscription_status` was still null because the writer that claimed the
    // credits died before writing the plan. The old verify route answered 200 and did nothing.
    const stale = freshProfile({
      credits: 600,
      calling_credits: 400,
      subscription_plan: null,
      subscription_status: null,
      subscription_valid_until: null,
      client_features: { has_purchased_trial: true, trial_purchased_at: now.toISOString() },
    });
    const db = new FakeDb({ profile: stale });
    const paymentId = 'pay_half_applied';
    db.refs.add(`razorpay:${paymentId}:ai`);
    db.refs.add(`razorpay:${paymentId}:calling`);
    db.ledger.push(
      { user_id: 'user-under-test', amount: 600, category: 'trial', ref: `razorpay:${paymentId}:ai` },
      { user_id: 'user-under-test', amount: 400, category: 'trial', ref: `razorpay:${paymentId}:calling` },
    );

    check(
      'the half-done row reads as unpaid',
      decidePaywall(db.profile, null, now).mustPay === true,
      'this is what the customer experienced',
    );

    const repaired = await handleRazorpayEvent(paymentCaptured(paymentId), db, now);
    check(
      'the webhook repairs the plan instead of shrugging at the already-claimed ref',
      repaired.ok && repaired.duplicate === true,
      repaired.message,
    );
    check(
      'the repaired account is entitled',
      decidePaywall(db.profile, null, new Date(now.getTime() + 1000)).mustPay === false,
      `status=${db.profile!.subscription_status} until=${db.profile!.subscription_valid_until}`,
    );
    check(
      'the repair does not double-credit',
      db.profile!.credits === 600 && db.profile!.calling_credits === 400 && db.ledger.length === 2,
      `credits=${db.profile!.credits} ledger rows=${db.ledger.length}`,
    );
  }

  console.log('\n▸ a failed write is a failure, not a silent 200');
  {
    const db = new FakeDb({ profile: freshProfile() });
    db.failProfileWrite = true;
    const outcome = await handleRazorpayEvent(paymentCaptured('pay_write_fails'), db, now);
    check(
      'the gateway is told to retry',
      outcome.ok === false && outcome.status >= 500,
      `ok=${outcome.ok} status=${outcome.status}`,
    );
    check(
      'the failure names the reason',
      /could not|could not be/i.test(outcome.message),
      outcome.message,
    );
  }

  console.log('\n▸ a trial cannot be bought twice, but a replay of one payment is fine');
  {
    const db = new FakeDb({
      profile: freshProfile({
        client_features: { has_purchased_trial: true, trial_payment_ref: 'pay_first_trial' },
      }),
    });
    const second = await activateSubscription(db, {
      userId: 'user-under-test',
      planId: 'trial',
      paymentId: 'pay_second_trial',
      now,
      source: 'verify',
    });
    check(
      'a second trial payment is refused',
      second.ok === false && second.errorCode === 'trial-already-purchased',
      second.error || '',
    );
    check('nothing is credited for the refused trial', db.ledger.length === 0 && db.profile!.credits === 0);

    const replay = await activateSubscription(db, {
      userId: 'user-under-test',
      planId: 'trial',
      paymentId: 'pay_first_trial',
      now,
      source: 'webhook',
    });
    check(
      'the SAME trial payment replayed is not treated as a second purchase',
      replay.ok === true,
      replay.message || replay.error || '',
    );
  }

  console.log('\n▸ unknown plans grant nothing and say so');
  {
    const db = new FakeDb({ profile: freshProfile() });
    const outcome = await handleRazorpayEvent(
      paymentCaptured('pay_unknown', { ...trialNotes, planId: 'mystery-plan', isTrial: false }),
      db,
      now,
    );
    check(
      'an unpriced plan id is refused, not credited with an invented number',
      outcome.ok === false && db.profile!.credits === 0 && db.ledger.length === 0,
      `${outcome.message} (credits=${db.profile!.credits})`,
    );
  }

  console.log('\n▸ paid-for credits are never dropped by the trial split');
  {
    const db = new FakeDb({ profile: freshProfile() });
    const grant = await grantTrialCreditsOnce(db as any, {
      userId: 'user-under-test',
      totalCredits: 2500,
      description: 'trial over the documented split',
      ref: 'razorpay:pay_oversized',
    });
    check(
      'a grant above the split keeps every credit',
      grant.granted === true && db.profile!.credits + db.profile!.calling_credits === 2500,
      `credits=${db.profile!.credits} calling=${db.profile!.calling_credits} (sum ${db.profile!.credits + db.profile!.calling_credits})`,
    );
    check(
      'and still fills the calling pot first',
      db.profile!.calling_credits === 400,
      `calling=${db.profile!.calling_credits}`,
    );
  }

  console.log('\n▸ an agency client\'s feature list is not destroyed by an activation');
  {
    const features = ['analytics', 'crm', 'whatsapp'];
    const merged = mergeClientFeatures(features, { payment_type: 'one_time' });
    check(
      'an array of feature ids survives',
      Array.isArray(merged) && merged.length === 3,
      JSON.stringify(merged),
    );
    const objectMerged = mergeClientFeatures({ keep: 1 }, { payment_type: 'one_time' });
    check(
      'an object of settings is merged',
      (objectMerged as any).keep === 1 && (objectMerged as any).payment_type === 'one_time',
      JSON.stringify(objectMerged),
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // THE SECOND HALF OF THE OUTAGE.
  //
  // `profiles` has no `subscription_id` column — checked directly against production's
  // information_schema, where of the `subscription*` family only plan, status and valid_until
  // exist. A PostgREST UPDATE that names a column it cannot find rejects the WHOLE statement, so
  // every activation wrote nothing at all: no plan, no status, no expiry, no credits balance. Both
  // routes logged the error and returned HTTP 200 regardless. Every `addon_*` quota column named by
  // utils/subscription.ts is missing too, so no add-on has ever applied.
  //
  // These assertions make that structurally impossible rather than merely fixed once.
  // ─────────────────────────────────────────────────────────────────────────────
  console.log('\n▸ the plan write can only name columns that exist');

  check(
    'the allowlist is exactly the four verified columns',
    [...PROFILE_PLAN_COLUMNS].sort().join(',') ===
      ['client_features', 'subscription_plan', 'subscription_status', 'subscription_valid_until']
        .sort()
        .join(','),
    [...PROFILE_PLAN_COLUMNS].join(', '),
  );

  const filtered = allowedProfilePatch({
    subscription_plan: 'trial',
    subscription_status: 'trialing',
    subscription_valid_until: '2026-12-08T00:00:00.000Z',
    client_features: { a: 1 },
    subscription_id: 'pay_should_be_dropped',
  });
  check(
    'a column that does not exist is dropped instead of being sent and rejected',
    !('subscription_id' in filtered) && Object.keys(filtered).length === 4 && filtered.subscription_plan === 'trial',
    Object.keys(filtered).join(', '),
  );
  check(
    'a patch made only of unknown columns is refused, not sent as an empty update',
    Object.keys(allowedProfilePatch({ subscription_id: 'x', addon_images: 3 })).length === 0,
  );

  {
    const db = new FakeDb({ profile: freshProfile() });
    const result = await activateSubscription(db, {
      userId: 'user-under-test',
      planId: 'trial',
      paymentId: 'pay_allowlist',
      creditsToAdd: 1000,
      now,
      source: 'webhook',
    });
    check(
      'activation still writes the plan with the allowlist in force',
      result.ok &&
        db.profile!.subscription_status === 'trialing' &&
        db.profile!.subscription_plan === 'trial',
      `status=${db.profile!.subscription_status} plan=${db.profile!.subscription_plan}`,
    );
    check(
      'and the gateway ids still reach the row, inside client_features',
      db.profile!.client_features?.razorpay_payment_id === 'pay_allowlist' &&
        db.profile!.client_features?.has_purchased_trial === true,
      JSON.stringify(db.profile!.client_features),
    );
    check(
      'the account activated by that write is entitled',
      decidePaywall(db.profile, null, new Date(now.getTime() + 1000)).mustPay === false,
    );
  }


  console.log('\n▸ the two entry points share one implementation');
  const webhookSrc = fs.readFileSync('lib/automation/razorpay-webhook.ts', 'utf8');
  const routeSrc = fs.readFileSync('app/api/payment/razorpay/webhook/route.ts', 'utf8');
  const verifySrc = fs.readFileSync('app/api/payment/razorpay/verify/route.ts', 'utf8');
  const stripComments = (src: string) =>
    src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const webhookCode = stripComments(webhookSrc);
  const routeCode = stripComments(routeSrc);
  const verifyCode = stripComments(verifySrc);

  check(
    'the webhook delegates to the shared activation',
    /activateSubscription\s*\(/.test(webhookCode),
    'plan activation is implemented once',
  );
  check(
    'the verify route delegates to the shared activation',
    /activateSubscription\s*\(/.test(verifyCode),
  );
  check(
    'the webhook computes no end date of its own',
    !/setMonth\s*\(/.test(webhookCode) && !/setDate\s*\(/.test(webhookCode),
    'the fractional-month arithmetic lived here',
  );
  check(
    'the webhook no longer writes a credit balance directly',
    !/credits\s*:\s*currentCredits/.test(webhookCode) && !/currentCredits/.test(webhookCode),
    'read-then-write lost one of two concurrent events',
  );
  check(
    'the webhook no longer invents a credit figure',
    !/:\s*10000\b/.test(webhookCode),
    'an unknown plan used to grant 10,000 credits',
  );
  check(
    'the webhook reports failure rather than success',
    /status:\s*500/.test(webhookCode),
    'a no-op activation used to be indistinguishable from a good one',
  );
  check(
    'the route answers non-2xx so the gateway retries',
    /outcome\.ok/.test(routeCode) && /status:\s*outcome\.status/.test(routeCode),
    'a failed activation used to return 200',
  );
  check(
    'the route file exports only HTTP verbs, as Next requires',
    !/export\s+(async\s+)?(function|const|interface|type)\s+(?!POST)/.test(
      routeCode.replace(/export\s+const\s+config[\s\S]*/, ''),
    ),
    'anything a test must call lives in lib/',
  );

  // ONE rule for every payment path, not just the two that broke. Any file that writes a plan expiry
  // must derive it from the shared arithmetic rather than inventing its own `setMonth`.
  const paymentFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) paymentFiles.push(full);
    }
  };
  walk('app/api/payment');
  const expiryWriters = paymentFiles.filter((file) =>
    /subscription_valid_until\s*:/.test(stripComments(fs.readFileSync(file, 'utf8'))),
  );
  const ownArithmetic = expiryWriters.filter((file) => {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    return !/planEndDate|activateSubscription/.test(code);
  });
  check(
    'every payment path derives its expiry from the one rule',
    expiryWriters.length >= 3 && ownArithmetic.length === 0,
    ownArithmetic.length ? ownArithmetic.join(', ') : `${expiryWriters.length} paths share it`,
  );

  // No payment path may name a `profiles` column that does not exist. `subscription_id` is the one
  // that did the damage: with it in the UPDATE, PostgREST rejects the whole statement, so the plan,
  // the status and the expiry were never written and the route still answered 200.
  const badColumnWriters = paymentFiles.filter((file) => {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    // `phonepe_subscription_id` is a key inside client_features (jsonb), not a column.
    return /(?<!phonepe_)subscription_id\s*:/.test(code);
  });
  check(
    'no payment path writes the nonexistent profiles.subscription_id',
    badColumnWriters.length === 0,
    badColumnWriters.join(', ') || `${paymentFiles.length} files scanned`,
  );
  // Scoped to the SUBSCRIPTION branch: a top-up or an add-on has no plan metadata to write, so
  // short-circuiting on `duplicate` there is correct. It was only ever wrong for a plan.
  // Sliced from the raw source because the branch markers live in comments.
  const case1 = stripComments(
    verifySrc.slice(
      verifySrc.indexOf('if (effectivePlanId)'),
      verifySrc.indexOf('CASE 2: CREDIT PACK TOP-UP'),
    ),
  );
  check(
    'the subscription branch no longer short-circuits activation on duplicate',
    case1.length > 0 && /activateSubscription\s*\(/.test(case1) && !/grant\.duplicate/.test(case1),
    'a replay must still be able to write the plan',
  );

  console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
}

main().catch((error) => {
  console.error('gate crashed:', error);
  process.exitCode = 1;
});
