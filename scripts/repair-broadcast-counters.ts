/**
 * REPAIR: campaign counters that disagree with the recipient rows.
 *
 * Every number on the Broadcasts list is read from the stored counters on `whatsapp_broadcasts`
 * (`sent_count`, `failed_count`, …), which the worker rewrites after each slice. Two defects made
 * those counters lie:
 *
 *   1. a delivered message that the recipient later TAPPED becomes `clicked`, and `sent` was counted
 *      from `status = 'sent'` only — so the better a campaign performed, the fewer deliveries it
 *      reported. One real campaign with three clicked recipients showed "0 sent" and was treated as a
 *      campaign with no records at all;
 *   2. an older writer stored the number of rows it processed as `sent_count`, so a campaign with 14
 *      failures listed "57 sent, 0 failed" while its own detail view (which counts exactly) showed
 *      43 sent and 14 failed.
 *
 * Both are fixed in `exactCounts`. This script re-derives the counters for the campaigns that were
 * written before the fix, so the list and the detail view agree today.
 *
 *   npm run repair:broadcast-counters            dry run: prints what would change
 *   npm run repair:broadcast-counters -- --apply writes it
 *
 * Nothing else is touched: no recipients are re-sent, no status is changed.
 */
import fs from 'node:fs';
import path from 'node:path';

function readEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const file of ['.env.local', '.env.production.local']) {
    const full = path.resolve(file);
    if (!fs.existsSync(full)) continue;
    for (const line of fs.readFileSync(full, 'utf8').split(/\r?\n/)) {
      if (/^\s*#/.test(line) || !line.includes('=')) continue;
      const at = line.indexOf('=');
      const key = line.slice(0, at).trim();
      if (!key || env[key]) continue;
      env[key] = line.slice(at + 1).trim().replace(/^["']|["']$/g, '');
    }
  }
  return env;
}

const env = readEnv();
const url = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error('needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local');
  process.exit(1);
}

const apply = process.argv.includes('--apply');

const { createClient } = await import('@supabase/supabase-js');
const { exactCounts } = await import('../lib/whatsapp/broadcast-progress');

const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

const { data: broadcasts, error } = await admin
  .from('whatsapp_broadcasts')
  .select('id, title, total_recipients, sent_count, failed_count, pending_count, blocked_count, status, created_at')
  .order('created_at', { ascending: false })
  .limit(200);
if (error) {
  console.error('broadcasts could not be read:', error.message);
  process.exit(1);
}

let checked = 0;
let wrong = 0;
let repaired = 0;

for (const broadcast of broadcasts ?? []) {
  checked++;
  const live = await exactCounts(admin as any, String(broadcast.id));
  const stored = {
    total: broadcast.total_recipients ?? null,
    sent: broadcast.sent_count ?? null,
    failed: broadcast.failed_count ?? null,
    pending: broadcast.pending_count ?? null,
    blocked: broadcast.blocked_count ?? null,
  };
  const livePending = live.pending + live.processing;
  const agrees =
    stored.total === live.total &&
    stored.sent === live.sent &&
    stored.failed === live.failed &&
    stored.pending === livePending &&
    stored.blocked === live.blocked;
  if (agrees) continue;

  wrong++;
  console.log(
    `${String(broadcast.title).slice(0, 40).padEnd(40)} stored ${stored.sent}/${stored.failed}/${stored.pending}/${stored.blocked} of ${stored.total}` +
      `  ->  live ${live.sent}/${live.failed}/${livePending}/${live.blocked} of ${live.total}`,
  );

  if (!apply) continue;

  const { error: writeError } = await admin
    .from('whatsapp_broadcasts')
    .update({
      total_recipients: live.total,
      sent_count: live.sent,
      failed_count: live.failed,
      pending_count: livePending,
      blocked_count: live.blocked,
      last_progress_at: new Date().toISOString(),
    })
    .eq('id', broadcast.id);
  if (writeError) {
    console.error(`  could not write ${broadcast.id}: ${writeError.message}`);
    continue;
  }
  repaired++;
}

console.log(
  `\n${checked} campaign(s) checked, ${wrong} disagreed with their recipient rows, ${repaired} ${apply ? 'repaired' : 'would be repaired'}.`,
);
if (!apply && wrong > 0) console.log('Nothing was written. Re-run with --apply to write it.');
