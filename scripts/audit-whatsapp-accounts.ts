/**
 * Every WhatsApp connection in the app, and what Meta says about it.
 *
 * Why this exists: the same brand had FIVE WhatsApp Business Accounts in Meta, three of them pointing at one
 * number in PENDING, one with no number at all — and eleven accounts sitting on Meta's shared *test* number
 * while the app showed them as connected. None of that is visible from inside the product, because
 * `whatsapp_connected_at` records only that onboarding finished.
 *
 * This reads the app's rows and asks Meta about each one, so the answer is evidence, not inference:
 *
 *   npm run audit:whatsapp
 *
 * Nothing is changed. It writes a report and prints the accounts that need attention.
 */
import { config } from 'dotenv';
config({ path: '.env.local' });

interface Row {
  id: string;
  business_name: string | null;
  email: string | null;
  whatsapp_waba_id: string | null;
  whatsapp_phone_number_id: string | null;
  whatsapp_phone_number: string | null;
  whatsapp_access_token: string | null;
  facebook_token: string | null;
}

const TEST_NUMBER = /^1?555\d{7}$/;

async function main() {
  const { createClient } = await import('@supabase/supabase-js');
  const db = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

  const { data } = await db
    .from('profiles')
    .select('id, business_name, email, whatsapp_waba_id, whatsapp_phone_number_id, whatsapp_phone_number, whatsapp_access_token, facebook_token')
    .not('whatsapp_waba_id', 'is', null);

  const rows = (data ?? []) as Row[];
  const report: any[] = [];

  for (const row of rows) {
    const token = row.whatsapp_access_token || row.facebook_token || process.env.DEV_WHATSAPP_ACCESS_TOKEN;
    const digits = String(row.whatsapp_phone_number || '').replace(/\D/g, '');

    let numberStatus = '';
    let tokenProblem = '';
    let appsOnWaba: string[] = [];

    if (!token) {
      tokenProblem = 'no token stored';
    } else {
      try {
        if (row.whatsapp_phone_number_id) {
          const r = await fetch(
            `https://graph.facebook.com/v20.0/${row.whatsapp_phone_number_id}?fields=display_phone_number,status,quality_rating&access_token=${token}`
          );
          const b: any = await r.json().catch(() => ({}));
          if (b?.error) tokenProblem = `Meta ${b.error.code}: ${String(b.error.message).slice(0, 70)}`;
          else numberStatus = String(b?.status || '');
        }
        if (row.whatsapp_waba_id) {
          const r = await fetch(`https://graph.facebook.com/v20.0/${row.whatsapp_waba_id}/subscribed_apps?access_token=${token}`);
          const b: any = await r.json().catch(() => ({}));
          if (b?.error && !tokenProblem) tokenProblem = `Meta ${b.error.code}: ${String(b.error.message).slice(0, 70)}`;
          appsOnWaba = (b?.data ?? []).map((a: any) => a.whatsapp_business_api_data?.name || a.name || a.id);
        }
      } catch (e: any) {
        tokenProblem = `request failed: ${String(e?.message || e).slice(0, 60)}`;
      }
    }

    const state =
      tokenProblem ? 'broken'
      : !digits ? 'no_number'
      : TEST_NUMBER.test(digits) ? 'test_number'
      : numberStatus && numberStatus !== 'CONNECTED' ? `number_${numberStatus.toLowerCase()}`
      : 'connected';

    report.push({
      account: row.business_name || row.email,
      state,
      number: row.whatsapp_phone_number,
      numberStatus: numberStatus || null,
      waba: row.whatsapp_waba_id,
      webhookSubscribed: appsOnWaba.length ? appsOnWaba.join(',') : 'NONE',
      problem: tokenProblem || null,
    });
  }

  const order = ['broken', 'test_number', 'no_number', 'connected'];
  report.sort((a, b) => order.findIndex((s) => a.state.startsWith(s)) - order.findIndex((s) => b.state.startsWith(s)));

  console.log('\nWhatsApp connections\n');
  for (const r of report) {
    const flag = r.state === 'connected' ? 'ok  ' : 'ATTN';
    console.log(
      `${flag} ${String(r.account).slice(0, 30).padEnd(31)} ${r.state.padEnd(14)} ${String(r.number ?? '-').padEnd(18)} ` +
        `${r.numberStatus ? `[${r.numberStatus}] ` : ''}apps=${r.webhookSubscribed}${r.problem ? ` · ${r.problem}` : ''}`
    );
  }

  const counts = report.reduce<Record<string, number>>((acc, r) => {
    const key = r.state.split('_')[0];
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  console.log('\ntotals:', JSON.stringify(counts));
  console.log(`${report.filter((r) => r.state !== 'connected').length} of ${report.length} need attention\n`);

  /**
   * `--apply` writes the state back onto the profile, so the app can show "connection broken" instead of a
   * green tick. The column is advisory — nothing reads it to allow or deny a send — but an account that
   * cannot message anyone should not look connected in the UI.
   */
  if (process.argv.includes('--apply')) {
    let updated = 0;
    for (const r of report) {
      const row = rows.find((x) => (x.business_name || x.email) === r.account);
      if (!row) continue;
      const { error } = await db
        .from('profiles')
        .update({
          whatsapp_connection_state: r.state.startsWith('number_') ? 'connected' : r.state,
          whatsapp_connection_note: r.problem || (r.state === 'test_number' ? 'Meta test number — cannot message real customers' : r.state === 'no_number' ? 'No phone number attached' : null),
        } as any)
        .eq('id', row.id);
      if (!error) updated++;
    }
    console.log(`recorded the state on ${updated} profile(s)`);
  } else {
    console.log('(read-only — pass --apply to record these states on the profiles)');
  }
}

main().catch((e) => {
  console.error('audit failed:', e?.message || e);
  process.exit(1);
});
