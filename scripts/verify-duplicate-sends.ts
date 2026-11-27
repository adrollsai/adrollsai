/**
 * Proves a person is messaged once, however many rows the CRM holds for them.
 *
 * THE INCIDENT THIS EXISTS FOR
 * An owner received four identical WhatsApp check-ins in one minute. Their number was
 * stored as forty separate lead rows — one human arriving through several Meta forms —
 * and four of those rows fell due in the same cron run. Every layer was individually
 * correct. The defect was that "who to message" was answered per lead ROW, and the
 * daily spend cap was consulted only AFTER the message had already been sent and
 * billed, so it could never have stopped anything.
 *
 * Two halves are proven here:
 *   1. BEHAVIOUR — the recipient selector collapses duplicate numbers, for broadcasts
 *      and for the dialer, and says how many it collapsed.
 *   2. ORDER — in the weekly cron, the spend gate and the "already sent" claim both
 *      come BEFORE the request to Meta. A cap that runs after the send is a receipt.
 *
 *   npm run verify:duplicate-sends
 */
import fs from 'fs';
import { selectCampaignRecipients } from '../lib/audiences/targets';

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
const head = (title: string) => console.log(`\n── ${title} ${'─'.repeat(Math.max(0, 56 - title.length))}`);

const lead = (id: string, phone: string, name = 'Client') =>
  ({ id, phone, name }) as any;

head('1. One person, one message — even when stored as several rows');

{
  // The exact shape from the live account: one number, four rows, different spellings.
  const book = [
    lead('a', '+918288835235', 'Rahul'),
    lead('b', '8288835235', 'Rahul Sharma'),
    lead('c', '918288835235', 'Raman'),
    lead('d', '+91 82888 35235', 'Adrolls'),
  ];
  const sel = selectCampaignRecipients(book, {}, { channel: 'whatsapp' });
  check('four rows of the same number select ONE recipient', sel.selected.length === 1, `${sel.selected.length} selected`);
  check('the other three are reported as duplicates, not silently dropped', sel.duplicates.length === 3, `${sel.duplicates.length} duplicates`);
  check(
    'each duplicate names the row it duplicates',
    sel.duplicates.every((d) => d.sameAs === 'a'),
    sel.duplicates.map((d) => `${d.id}->${d.sameAs}`).join(', '),
  );
  check('the survivor keeps the first row', String(sel.selected[0].id) === 'a');
}

head('2. Formatting, country code and spacing do not create a second person');

{
  const variants = ['8288835235', '+91 8288835235', '918288835235', '(828) 883-5235', '+91-82888-35235'];
  const sel = selectCampaignRecipients(variants.map((p, i) => lead(`v${i}`, p)), {}, {});
  check(`${variants.length} spellings of one number collapse to 1`, sel.selected.length === 1, `${sel.selected.length} selected`);
}

head('3. Genuinely different people are all kept');

{
  const sel = selectCampaignRecipients(
    [lead('1', '8288835235'), lead('2', '6361236018'), lead('3', '9901313147')],
    {},
    {},
  );
  check('three different numbers stay three recipients', sel.selected.length === 3, `${sel.selected.length} selected`);
  check('and nothing is called a duplicate', sel.duplicates.length === 0);
}

head('4. The dialer has the same rule as the broadcast');

{
  const sel = selectCampaignRecipients(
    [lead('1', '8288835235'), lead('2', '8288835235')],
    {},
    { channel: 'call' },
  );
  check('a duplicated number is dialled once', sel.selected.length === 1, `${sel.selected.length} selected`);
}

head('5. A limit counts people, not rows');

{
  const book = [
    lead('1', '8288835235'), lead('2', '8288835235'), lead('3', '8288835235'),
    lead('4', '6361236018'), lead('5', '9901313147'),
  ];
  const sel = selectCampaignRecipients(book, {}, { limit: 2 });
  check('limit=2 with duplicates still reaches 2 different people', sel.selected.length === 2, `${sel.selected.length} selected`);
  check(
    'and they are different people',
    new Set(sel.selected.map((l: any) => String(l.phone).replace(/\D/g, '').slice(-10))).size === 2,
  );
}

head('6. Unreachable rows are still explained, and are not counted as duplicates');

{
  const sel = selectCampaignRecipients(
    [
      lead('no-phone', ''),
      { id: 'off', phone: '8288835235', whatsapp_enabled: false } as any,
      lead('ok', '6361236018'),
    ],
    {},
    {},
  );
  check('a row with no phone is explained', sel.unreachable.some((u) => /phone/i.test(u.reason)));
  check('a lead with WhatsApp turned off is explained', sel.unreachable.some((u) => /turned off/i.test(u.reason)));
  check('neither is miscounted as a duplicate', sel.duplicates.length === 0, `${sel.duplicates.length} duplicates`);
}

head('7. THE ORDER OF THE WEEKLY CRON: gate and claim before the send');

{
  const cron = fs.readFileSync('app/api/cron/whatsapp-followup/route.ts', 'utf8');

  const metaFetch = cron.indexOf('await fetch(metaUrl');
  const capCheck = cron.indexOf('canSpend(supabaseAdmin');
  const phoneClaim = cron.indexOf('sentPhonesThisRun.add(phoneKey)');
  const killSwitch = cron.indexOf('if (!weeklyOn)');

  check('the cron still calls Meta somewhere', metaFetch > 0, `index ${metaFetch}`);
  check(
    'the spend cap is consulted BEFORE the message is sent',
    capCheck > 0 && capCheck < metaFetch,
    `cap ${capCheck} < fetch ${metaFetch}`,
  );
  check(
    'the lead is claimed BEFORE the message is sent',
    phoneClaim > 0 && phoneClaim < metaFetch,
    `claim ${phoneClaim} < fetch ${metaFetch}`,
  );
  check(
    'a failed send releases the claim, so a transient error does not skip a lead for six days',
    /previousStamp/.test(cron) && cron.indexOf('cf.last_weekly_followup_at = previousStamp') > metaFetch,
  );
  check(
    'there is one check-in per phone per run',
    /sentPhonesThisRun\.has\(phoneKey\)/.test(cron),
  );
  check(
    'the whole drip is behind a switch that is checked before any lead is read',
    killSwitch > 0 && killSwitch < cron.indexOf(".from('leads')"),
    'the switch is evaluated before the scan',
  );
}

head('8. THE SWITCH IS OFF UNLESS SOMEONE SAID SO');

{
  const cron = fs.readFileSync('app/api/cron/whatsapp-followup/route.ts', 'utf8');
  // Reading the function body: no env var set must mean "do not send".
  const body = cron.slice(cron.indexOf('function weeklyCheckinEnabled'), cron.indexOf('function weeklyCheckinAccounts'));
  check('an unset WEEKLY_CHECKIN_ENABLED returns false', /if \(!raw\) return false/.test(body), 'no env var means no sends');
  check(
    'only an explicit true value turns it on',
    /\^\(1\|true\|yes\|on\)\$\/i/.test(body),
    'true / 1 / yes / on',
  );
  check('nothing defaults to enabled', !/return true\s*\/\/\s*default/i.test(body));
}

head('9. The broadcast reports what it collapsed');

{
  const broadcasts = fs.readFileSync('lib/whatsapp/broadcasts.ts', 'utf8');
  check(
    'a broadcast result carries the duplicate count',
    /duplicates:\s*selection\.duplicates\.length/.test(broadcasts),
    'so an owner can see it, not just lose 34 messages',
  );
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
