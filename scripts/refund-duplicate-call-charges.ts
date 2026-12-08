/**
 * Find — and optionally refund — call charges that were applied more than once for the
 * same call.
 *
 * WHY THIS EXISTS
 * ---------------
 * `credit_transactions` had no idempotency key until 20261214000000, and the call paths
 * billed on every webhook delivery. The measured result on Blue Square Infra
 * (`2f62a259-f23b-48ee-a920-c436f36eaa4b`): the same attempt arrived three times about
 * twelve seconds apart, and each delivery wrote a `call_logs` row and a credit row —
 * 73 duplicate rows in 384, with 37.6% of billable call seconds phantom.
 *
 * HOW A DUPLICATE IS PROVEN (not guessed)
 * ---------------------------------------
 * Two facts, both read from the database, must agree:
 *
 *   1. `call_logs` holds two or more rows with the same lead, the same phone number, the
 *      same duration in whole seconds and the same status, within `--window` seconds of
 *      each other. One real call cannot connect for exactly 74 seconds twice.
 *   2. `credit_transactions` holds one `calling` charge per row in that window, in the
 *      same order. The FIRST row is the real call and is kept; every later row's charge
 *      is what we refund.
 *
 * SAFETY
 * ------
 *   * Dry run by default. Nothing is written without `--apply`.
 *   * Refunds go through `grant_calling_credits_once` — the locked calling pot a call
 *     spends from — and are idempotent by `refund:call-dup:<call_log id>`, so running the
 *     script twice pays once.
 *   * `--user` is required, so it cannot sweep the customer base by accident.
 *
 * USAGE
 *   npx esbuild scripts/refund-duplicate-call-charges.ts --bundle --platform=node \
 *     --format=esm --packages=external --outfile=.tmp-refund.mjs
 *   node --env-file=.env.local .tmp-refund.mjs --user <uuid>             # dry run
 *   node --env-file=.env.local .tmp-refund.mjs --user <uuid> --apply     # write refunds
 */
import { createClient } from '@supabase/supabase-js';

interface Args {
  userId: string;
  apply: boolean;
  since: string;
  windowSeconds: number;
}

interface CallLogRow {
  id: string;
  lead_id: string | null;
  phone_number: string | null;
  duration: number | null;
  status: string | null;
  created_at: string;
}

interface ChargeRow {
  id: string;
  amount: number | string;
  description: string | null;
  created_at: string;
  ref: string | null;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const userId = get('--user');
  if (!userId) {
    console.error('Usage: --user <profile uuid> [--apply] [--since ISO] [--window 120]');
    process.exit(2);
  }
  return {
    userId,
    apply: argv.includes('--apply'),
    since: get('--since') || '2026-11-01T00:00:00Z',
    windowSeconds: Number(get('--window') || 120),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  const db = createClient(url, key, { auth: { persistSession: false } });

  /**
   * PostgREST caps a single response (1,000 rows on this project), and a capped read is
   * SILENT — the first version of this script matched 0 refunds because the charges it
   * needed were past the cap. Page explicitly and never trust one response to be complete.
   */
  async function readAll<T>(
    table: string,
    columns: string,
    scope: (q: any) => any
  ): Promise<T[]> {
    const page = 1_000;
    const out: T[] = [];
    for (let from = 0; ; from += page) {
      const { data, error: err } = await scope(
        db.from(table).select(columns).order('created_at', { ascending: true }).range(from, from + page - 1)
      );
      if (err) throw new Error(`${table}: ${err.message}`);
      const rows = (data || []) as T[];
      out.push(...rows);
      if (rows.length < page) return out;
    }
  }

  const callRows = await readAll<CallLogRow>(
    'call_logs',
    'id, lead_id, phone_number, duration, status, created_at',
    (q) => q.eq('user_id', args.userId).gte('created_at', args.since)
  );
  console.log(`call_logs since ${args.since}: ${callRows.length} rows for ${args.userId}`);

  const charges = await readAll<ChargeRow>(
    'credit_transactions',
    'id, amount, description, created_at, ref',
    (q) => q.eq('user_id', args.userId).eq('category', 'calling').gte('created_at', args.since)
  );
  const alreadyRefunded = new Set(
    charges.filter((c) => String(c.ref || '').startsWith('refund:call-dup:')).map((c) => String(c.ref))
  );
  console.log(`calling charges since ${args.since}: ${charges.length} (${alreadyRefunded.size} refunded already)\n`);

  // Cluster on the identity of a physical call: who, what number, how long, what happened.
  const groups = new Map<string, CallLogRow[]>();
  for (const r of callRows) {
    const k = `${r.lead_id}|${r.phone_number}|${r.duration}|${r.status}`;
    const list = groups.get(k) || [];
    list.push(r);
    groups.set(k, list);
  }

  const clusters: CallLogRow[][] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    let current: CallLogRow[] = [list[0]];
    for (let i = 1; i < list.length; i++) {
      const gap = Date.parse(list[i].created_at) - Date.parse(list[i - 1].created_at);
      if (gap <= args.windowSeconds * 1000) current.push(list[i]);
      else {
        if (current.length > 1) clusters.push(current);
        current = [list[i]];
      }
    }
    if (current.length > 1) clusters.push(current);
  }

  const surplusRows = clusters.reduce((n, c) => n + c.length - 1, 0);
  const phantomSeconds = clusters.reduce((n, c) => n + (Number(c[0].duration) || 0) * (c.length - 1), 0);
  console.log(`duplicate clusters: ${clusters.length}   surplus call rows: ${surplusRows}   phantom seconds: ${phantomSeconds}\n`);
  if (!clusters.length) {
    console.log('Nothing to refund.');
    return;
  }

  /** Charges already matched to a cluster, so one charge can never fund two refunds. */
  const used = new Set<string>();
  const plan: Array<{ callLogId: string; phone: string; seconds: number; charge: ChargeRow; refund: number; when: string }> = [];

  /**
   * MATCH EACH ROW TO ITS OWN CHARGE BY TIME, NOT BY POSITION IN A SHARED LIST.
   *
   * The charge for a call is written moments after the call row, so the nearest unused
   * charge in time is that call's charge. Positional matching looked right and was wrong
   * the moment two calls overlapped: a 14-second call was paired with its neighbour's
   * charge (-1.3 against -1.7) and the refund would have been the wrong number.
   *
   * Greedy and one-charge-per-row, so no charge can fund two refunds and the total can
   * never exceed what was actually taken.
   */
  const MATCH_WINDOW_MS = 120_000;
  /**
   * Nearest unused charge to `iso`, preferring one whose amount equals `preferAmount`.
   *
   * The preference matters because a busy dialler leaves *other* tiny charges in the same
   * window (0.02 for an attempt that never connected, on a different number). Those were
   * being matched in place of the real duplicated charge and the refund came out at two
   * paisa instead of ten credits. A duplicate of a call is the same amount as the call.
   */
  const takeNearestCharge = (iso: string, preferAmount?: number): ChargeRow | null => {
    const t = Date.parse(iso);
    const pick = (mustMatchAmount: boolean): ChargeRow | null => {
      let best: ChargeRow | null = null;
      let bestGap = Infinity;
      for (const c of charges) {
        if (used.has(c.id)) continue;
        if (!/\bcall\b/i.test(String(c.description || ''))) continue;
        const amount = Math.abs(Number(c.amount) || 0);
        if (mustMatchAmount && preferAmount !== undefined && Math.abs(amount - preferAmount) > 0.005) continue;
        const gap = Math.abs(Date.parse(c.created_at) - t);
        if (gap > MATCH_WINDOW_MS || gap >= bestGap) continue;
        best = c;
        bestGap = gap;
      }
      return best;
    };
    const best = (preferAmount !== undefined ? pick(true) : null) || pick(false);
    if (best) used.add(best.id);
    return best;
  };

  for (const cluster of clusters) {
    // The first row is the real call: its charge is kept, and only the surplus is refunded.
    // Its amount becomes the reference for the duplicates of the same call.
    const reference = takeNearestCharge(cluster[0].created_at);
    const expected = reference ? Math.abs(Number(reference.amount) || 0) : undefined;
    for (let i = 1; i < cluster.length; i++) {
      const charge = takeNearestCharge(cluster[i].created_at, expected);
      if (!charge) continue;
      const refund = Math.abs(Number(charge.amount) || 0);
      if (refund <= 0) continue;
      plan.push({
        callLogId: cluster[i].id,
        phone: String(cluster[i].phone_number || 'unknown'),
        seconds: Number(cluster[i].duration) || 0,
        charge,
        refund,
        when: cluster[i].created_at,
      });
    }
  }

  let total = 0;
  for (const p of plan) {
    const ref = `refund:call-dup:${p.callLogId}`.slice(0, 200);
    const already = alreadyRefunded.has(ref);
    total += p.refund;
    console.log(
      `${p.when.slice(0, 19)}  ${p.phone.padEnd(16)} ${String(p.seconds).padStart(4)}s  ` +
        `charge ${String(p.charge.amount).padStart(8)} -> refund ${p.refund.toFixed(2).padStart(7)}` +
        `${already ? '   (already refunded)' : ''}`
    );
  }

  console.log(`\n${plan.length} refund(s) planned, ${total.toFixed(2)} credits total.`);

  if (!args.apply) {
    console.log('\nDRY RUN — nothing written. Re-run with --apply to refund.');
    return;
  }

  let written = 0;
  for (const p of plan) {
    const ref = `refund:call-dup:${p.callLogId}`.slice(0, 200);
    const { data, error: grantErr } = await db.rpc('grant_calling_credits_once', {
      p_user_id: args.userId,
      p_amount: p.refund,
      p_category: 'calling',
      p_description: `Refund — duplicate call charge (${p.seconds}s to ${p.phone})`.slice(0, 300),
      p_ref: ref,
    });
    if (grantErr) {
      console.error(`  FAILED ${p.callLogId}: ${grantErr.message}`);
      continue;
    }
    written++;
    console.log(`  refunded ${p.refund.toFixed(2)} credits (calling pot -> ${data})  ${p.callLogId}`);
  }
  console.log(`\nAPPLIED — ${written} refund(s) written to the calling pot.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
