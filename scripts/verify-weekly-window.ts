/**
 * The Saturday check-in has a TIME and an AUDIENCE, and both were wrong.
 *
 * WHAT WAS MEASURED
 * `weekly-checkin` ran on any Saturday tick of a cron that fires every fifteen minutes, so the first
 * tick after midnight IST sent it — an owner received one at 00:04. And its audience was "not lost",
 * which included leads that had arrived hours earlier and had never been spoken to: a week-one
 * re-engagement message to a stranger who filled a form this morning.
 *
 * So the rules proven here:
 *   1. it goes out at 09:00 IST, and a tick at any other hour sends nothing;
 *   2. the audience is ONGOING leads — not fresh, not closed/lost — in the query AND per row;
 *   3. the safety machinery from earlier still holds on top of both (kill switch, per-phone dedupe,
 *      spend cap before the send, claim before the send).
 *
 *   npm run verify:weekly-window
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const cron = fs.readFileSync('app/api/cron/whatsapp-followup/route.ts', 'utf8');

head('1. It only goes out at 9am in the business\'s day');

check('the IST hour is computed, not assumed', /hour: '2-digit', hour12: false/.test(cron) && /Asia\/Kolkata/.test(cron));
check('the send hour is configurable and defaults to 9', /WEEKLY_CHECKIN_HOUR_IST \|\| 9/.test(cron));
check(
  'a tick in any other hour returns before scanning',
  /istHour !== WEEKLY_SEND_HOUR_IST[\s\S]{0,600}skipped: 'wrong_hour'/.test(cron),
  'the cron fires every 15 minutes; without this the first tick after midnight sent it',
);
check(
  'the hour gate runs BEFORE any lead is read',
  cron.indexOf('istHour !== WEEKLY_SEND_HOUR_IST') < cron.indexOf(".from('leads')"),
);
check('a forced run still overrides the hour, for testing', /isForce && istHour|!isForce && istHour/.test(cron));

head('2. The audience is ongoing leads, not fresh and not closed');

check('there is a FRESH stage list', /const FRESH_STAGES = \[/.test(cron), 'New / New Lead / Fresh / Unassigned / Enquiry');
check('there is a CLOSED stage list', /const CLOSED_STAGES = \[/.test(cron));
check(
  'the query excludes the closed stages',
  /\.not\('pipeline_stage', 'in', `\("\$\{CLOSED_STAGES\.join/.test(cron),
);
check(
  'the query excludes the fresh stages from pipeline_stage',
  /\.not\('pipeline_stage', 'in', `\("\$\{FRESH_STAGES\.join/.test(cron),
);
check(
  'and from status, which carries the stage on rows with no pipeline_stage',
  /\.not\('status', 'in', `\("\$\{FRESH_STAGES\.join/.test(cron),
);
check(
  'the row is checked again before sending, because a stage can be spelled per tenant',
  /FRESH_STAGES\.some\(\(s\) => s\.toLowerCase\(\) === stageOf\)/.test(cron) &&
    /CLOSED_STAGES\.some\(\(s\) => s\.toLowerCase\(\) === stageOf\)/.test(cron),
);
check('a lead with no stage at all is skipped rather than assumed ongoing', /if \(!stageOf\)[\s\S]{0,120}continue/.test(cron));

head('3. Everything that protected it before still holds, on top of both');

check('the kill switch is still checked before scanning', /if \(!weeklyOn\)/.test(cron) && cron.indexOf('if (!weeklyOn)') < cron.indexOf(".from('leads')"));
check('one check-in per phone per run', /sentPhonesThisRun\.has\(phoneKey\)/.test(cron));
check(
  'the spend cap is consulted before the send',
  cron.indexOf('canSpend(supabaseAdmin') < cron.indexOf('await fetch(metaUrl'),
);
check(
  'the lead is claimed before the send',
  cron.indexOf('sentPhonesThisRun.add(phoneKey)') < cron.indexOf('await fetch(metaUrl'),
);
check('a lost or uninterested lead is still refused outright', /isLostOrNotInterested/.test(cron));
check('a lead on its own journey is still left alone', /if \(cf\.journey_started_at\)/.test(cron));

head('4. A run at the wrong hour cannot send anything even if the rest is broken');

{
  // The gate returns from the handler; nothing below it can execute on that tick.
  const gateIdx = cron.indexOf("skipped: 'wrong_hour'");
  const firstSend = cron.indexOf('await fetch(metaUrl');
  check('the wrong-hour return precedes every send', gateIdx > 0 && firstSend > gateIdx, `gate ${gateIdx} < send ${firstSend}`);
  const whatsappSends = (cron.match(/await fetch\(metaUrl/g) || []).length;
  check('there is exactly one send site to guard', whatsappSends === 1, `${whatsappSends} found`);
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
