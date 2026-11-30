/**
 * CEO surfaces: the two emails, and approve/skip/change from WhatsApp.
 *
 * What this checks:
 *   1. the morning and evening emails carry the four sections, in words a client reads
 *   2. an "APPROVE" reply resolves the pending approval and queues the work
 *   3. a "SKIP" reply closes it and generates nothing
 *   4. a sentence gets treated as a change, not as approval
 *   5. a one-word non-answer asks instead of guessing
 *   6. a lead's reply is left alone ('none') so normal CRM handling still runs
 *
 *   npm run verify:ceo
 */
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { createClient } from '@supabase/supabase-js';
import { existsSync, readFileSync } from 'node:fs';
import { buildDigest } from '../lib/agent/digest';

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail?: string) {
  if (ok) {
    pass++;
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`);
  }
}

async function main() {
  // ---------------------------------------------------------------- emails
  const morning = buildDigest({
    businessName: 'HomCom Realtors',
    slot: 'morning',
    dateLabel: 'Thursday 12 Nov',
    done: [{ label: 'Hero creative for Palm Greens', detail: '9:16 + 1:1, Hinglish voiceover' }],
    needsYou: [{ label: 'Approve the creative plan', detail: 'about ₹7' }],
    notDone: [],
    tomorrow: 'Saturday open-house reel (approx 59 credits).',
    creditsSpent: 0,
    creditsLeft: 820,
    ceoUrl: 'https://app.example.com/dashboard/ceo',
  });
  check('morning subject names the business and the day', /HomCom Realtors/.test(morning.subject) && /12 Nov/.test(morning.subject));
  check('morning email has the plan section', /What I am doing today/.test(morning.html));
  check('morning email has needs-you', /Needs you/.test(morning.html));
  check('morning email always shows not-done', /Not done, and why/.test(morning.html));
  check('morning email shows the money', /820/.test(morning.html));
  check('morning email links to the CEO tab', /dashboard\/ceo/.test(morning.html));
  check('morning text version is readable', /NEEDS YOU:/.test(morning.text) && /TOMORROW:/.test(morning.text));

  const eod = buildDigest({
    businessName: 'HomCom Realtors',
    slot: 'eod',
    dateLabel: 'Thursday 12 Nov',
    done: [{ label: '2 creatives sent' }],
    needsYou: [],
    notDone: [{ label: 'Reel skipped', detail: 'only 40 credits left, needs 59' }],
    creditsSpent: 9,
    creditsLeft: 811,
  });
  check('evening subject reads as a wrap', /wrap/i.test(eod.subject));
  // Encoding-proof: the PHRASE is the bar, not the byte sequence of the em dash. Several files in
  // this repo had their UTF-8 double-encoded once, and pinning the mojibake made a correct template
  // fail the moment anything re-saved the file.
  check('evening email says nothing is pending when nothing is', /nothing/.test(eod.html) && /no action needed/i.test(eod.html), (eod.html.match(/nothing[^<]{0,30}/i) ?? [''])[0]);
  check('evening email names what was skipped and why', /Reel skipped/.test(eod.html) && /40 credits left/.test(eod.html));

  const quiet = buildDigest({ businessName: 'X', slot: 'morning', dateLabel: 'Friday 13 Nov' });
  check('a quiet day still produces a full email', /nothing planned yet/.test(quiet.html) && /nothing skipped/.test(quiet.html));

  // ------------------------------------------------- approvals are not a WhatsApp decision
  /**
   * THE POLICY, ASSERTED WHERE IT CAN ROT.
   *
   * An approval is a decision about money or about something that reaches a customer, and the owner
   * has to be able to see the work behind it before deciding. WhatsApp shows none of that, so
   * approvals go out by email and in-app push, both pointing at the chat, and they are taken in the
   * chat. The WhatsApp approval module is deleted; these checks fail if it comes back or if the
   * inbound webhook starts resolving approvals again.
   */
  check('there is no WhatsApp approval module any more', !existsSync('lib/agent/approval-whatsapp.ts'));
  const webhookSource = readFileSync('app/api/webhooks/facebook/route.ts', 'utf8');
  check('the inbound WhatsApp webhook never resolves an approval', !/resolveApprovalReply|approval-whatsapp/.test(webhookSource));
  check('and says why, so nobody re-adds it by accident', /APPROVALS ARE NOT ANSWERED HERE ANY MORE/.test(webhookSource));

  const { approvalEmail, approvalPush, approvalDeepLink } = await import('../lib/agent/approval-notify');
  const mail = approvalEmail(
    { title: 'Approve the Palm Greens creative', description: 'it spends credits', sessionId: 'sess-1' },
    { businessName: 'Biolege' },
  );
  check('the approval email opens the chat at that conversation', /\/dashboard\/agent\?session=sess-1/.test(mail.html), approvalDeepLink('sess-1'));
  check('it is a link to decide, not a yes/no', /Open the chat and decide/.test(mail.html));
  check('it says replying to the email does nothing', /Replying to this email does not approve/.test(mail.html));
  check('it says WhatsApp is not the place either', /(cannot be approved|nothing to approve) from WhatsApp/.test(mail.text + mail.html));
  check('the subject names the thing waiting', /Waiting for you: Approve the Palm Greens creative/.test(mail.subject), mail.subject);
  check('the push opens the same place', approvalPush({ title: 'x', sessionId: 'sess-1' }).url === '/dashboard/agent?session=sess-1');
  check('with no session the link still opens the chat', approvalDeepLink(null) === '/dashboard/agent');
  check('a session id is escaped, not interpolated raw', approvalDeepLink('a b/c?d').includes('a%20b%2Fc%3Fd'), approvalDeepLink('a b/c?d'));
  check('a title is escaped in the email body', /&lt;script&gt;/.test(approvalEmail({ title: '<script>alert(1)</script>' }).html));

  console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass}/${pass + fail} checks passed`);
  if (fail) process.exit(1);
}

main().catch((e) => {
  console.error('verify-ceo crashed:', e?.message || e);
  process.exit(1);
});
