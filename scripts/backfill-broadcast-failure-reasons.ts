/**
 * Put the reason back onto every campaign that lost people before the product learned to explain itself.
 *
 * WHY THIS IS A BACKFILL AND NOT A ONE-OFF SCRIPT DELETED AFTERWARDS
 * ----------------------------------------------------------------
 * From 28 Nov the campaigns started failing in bulk and the product stored only a red count. The
 * explanation was always in the data — exact counts per Meta error code — it just had nowhere to go. The
 * worker and the reconciler now write that sentence onto the campaign as it finishes, so this file exists
 * for two honest purposes: to fill in the campaigns that finished BEFORE that change, and to be re-runnable
 * whenever an operator wants the current truth recomputed.
 *
 * It writes only `pause_reason` on campaigns that already failed. It never sends, never retries, and never
 * touches a recipient row.
 *
 *   npx esbuild scripts/backfill-broadcast-failure-reasons.ts --bundle --platform=node --format=esm \
 *     --packages=external --outfile=.tmp-broadcast-why.mjs && node .tmp-broadcast-why.mjs
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';
import { exactCounts, failureBreakdown, describeFailures } from '../lib/whatsapp/broadcast-progress';

function env(name: string): string {
  const raw = fs.readFileSync('.env.local', 'utf8');
  const m = raw.match(new RegExp('^' + name + '=(.*)$', 'm'));
  if (!m) throw new Error(`missing ${name}`);
  return m[1].trim().replace(/^["']|["']$/g, '');
}

const dryRun = process.argv.includes('--dry');
const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false },
});

const { data: broadcasts, error } = await admin
  .from('whatsapp_broadcasts')
  .select('id, user_id, title, status, failed_count, pause_reason, created_at')
  .gt('failed_count', 0)
  .order('created_at', { ascending: false })
  .limit(50);

if (error) {
  console.error('could not read campaigns:', error.message);
  process.exit(1);
}

console.log(`\n${broadcasts?.length ?? 0} campaign(s) with failures\n`);

for (const b of broadcasts ?? []) {
  const [counts, breakdown] = await Promise.all([exactCounts(admin, b.id), failureBreakdown(admin, b.id)]);
  const why = describeFailures(breakdown, counts.sent, counts.total);
  if (!why) continue;
  if (why === b.pause_reason) {
    console.log(`= ${b.id.slice(0, 8)} ${String(b.title).slice(0, 34)} — already explained`);
    continue;
  }
  console.log(`${dryRun ? '~' : '✓'} ${b.id.slice(0, 8)} ${String(b.title).slice(0, 34)}`);
  console.log(`   ${why}`);
  if (!dryRun) {
    const { error: writeError } = await admin
      .from('whatsapp_broadcasts')
      .update({ pause_reason: why })
      .eq('id', b.id);
    if (writeError) console.error('   write failed:', writeError.message);
  }
}

console.log(`\n${dryRun ? 'dry run — nothing written' : 'done'}\n`);
