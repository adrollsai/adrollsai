/**
 * An "Approve" that publishes must never be a guess.
 *
 * The daily creative goes out over WhatsApp as a template (it has to, outside the 24-hour window), and a
 * template quick reply carries no payload — so when the owner taps Approve, all the webhook receives is the
 * word "Approve". Everything after that used to be *the newest asset in pending_approval | editing | Draft*,
 * and approving PUBLISHES to Facebook, Instagram and LinkedIn.
 *
 * Measured 1 Dec on the owner's account: 25 creatives were waiting — today's video, and 24 dating from
 * 13 Sep to 31 Oct. The guess was right that day. Being wrong means a three-week-old Halloween creative
 * going out on a client's live page because somebody replied "Approve" to something else.
 *
 * So: an interactive button (payload carries the id) always wins, a short code resolves by prefix, and a
 * bare "Approve" only publishes when exactly one creative was made in the last 48 hours. Every other case
 * asks, with the codes in the question.
 *
 *   npm run verify:creative-approval
 */
import fs from 'node:fs';
import { chooseAssetToApprove, FRESH_WINDOW_MS } from '../utils/creative-approval-handler';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}${detail ? `  — ${detail}` : ''}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}${detail ? `  — ${detail}` : ''}`);
  }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 54 - t.length))}`);

const now = Date.parse('2026-12-01T10:00:00Z');
const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString();
const asset = (id: string, h: number, caption = 'a creative') => ({ id, caption, created_at: hoursAgo(h), type: 'image' });

head('what a bare "Approve" may publish');

{
  const today = asset('4514d5a6-aaaa-bbbb-cccc-000000000001', 2, 'Happy Diwali from Palm Grove');
  const one = chooseAssetToApprove([today], now);
  check('one fresh creative is approved', one.asset?.id === today.id, one.ask || one.asset?.id?.slice(0, 8));

  // The measured case: today's creative plus two dozen from September and October.
  const stale = Array.from({ length: 24 }, (_, i) => asset(`0000${i}-aaaa-bbbb-cccc-00000000000${i % 10}`, 24 * (40 + i), `old campaign ${i}`));
  const withStale = chooseAssetToApprove([today, ...stale], now);
  check('two dozen stale ones do not create doubt', withStale.asset?.id === today.id, withStale.ask || 'the fresh one');

  const two = [today, asset('9999aaaa-bbbb-cccc-dddd-000000000002', 5, 'a second creative from this morning')];
  const ambiguous = chooseAssetToApprove(two, now);
  check('two fresh creatives are NOT guessed between', !ambiguous.asset && /2 creatives waiting/i.test(ambiguous.ask), ambiguous.ask.split('\n')[0]);
  check('and the question carries the codes', /\(4514d5a6\)/.test(ambiguous.ask) && /\(9999aaaa\)/.test(ambiguous.ask));
  check('and it says how to answer', /APPROVE <code>/i.test(ambiguous.ask));

  const ancient = [asset('deadbeef-aaaa-bbbb-cccc-000000000003', 24 * 60, 'Halloween month-end offer')];
  const onlyStale = chooseAssetToApprove(ancient, now);
  check('a stale creative alone is NOT published', !onlyStale.asset, 'silence would publish it');
  check('it names the date and the code instead', /Halloween/.test(onlyStale.ask) && /APPROVE deadbeef/i.test(onlyStale.ask), onlyStale.ask.split('\n')[0]);
  check('and it explains why it did not act', /have not published|going out by accident/i.test(onlyStale.ask));

  const none = chooseAssetToApprove([], now);
  check('nothing waiting says so, plainly', !none.asset && /couldn't find a pending creative/i.test(none.ask));

  check('the freshness window is 48 hours', FRESH_WINDOW_MS === 48 * 3600_000);
}

head('what the code paths actually do');

{
  const handler = fs.readFileSync('utils/creative-approval-handler.ts', 'utf8');
  check('an explicit id is still honoured', /assetQuery = assetQuery\.eq\('id', assetId\)/.test(handler));
  check('a short code resolves by prefix, scoped to the owner', /ilike\('id', `\$\{code\}%`\)/.test(handler) && /\.eq\('user_id', userId\)\s*\n\s*\.in\('status'/.test(handler));
  check('the ambiguous branch asks instead of publishing', /chooseAssetToApprove\(/.test(handler) && /if \(!choice\.asset\)/.test(handler));
  check('the interactive button payload still carries the id', /approve_creative_\$\{resolvedAssetId\}/.test(handler));

  const webhook = fs.readFileSync('app/api/webhooks/facebook/route.ts', 'utf8');
  check('the webhook parses "APPROVE <code>"', /\^\(\?:approve\|approved\|publish\)\\s\+\(\[0-9a-f\]\{6,8\}\)\$/.test(webhook));
  check('a coded reply routes to the approval with that id', /handleCreativeApproval\(\{\s*\n?\s*userId: \(byCode as any\)\.user_id,\s*\n?\s*assetId: \(byCode as any\)\.id/.test(webhook));
  check('an unknown code gets a plain answer, not a publish', /couldn't find a waiting creative with the code/.test(webhook));
  check('the second handler (Nobogent WABA) also passes the code', /assetIdFromCode/.test(webhook));
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
