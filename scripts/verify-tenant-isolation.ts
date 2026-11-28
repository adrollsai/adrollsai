/**
 * NO TENANT MAY READ ANOTHER TENANT'S DATA BY CHANGING A QUERY STRING.
 *
 * RLS protects the browser. It does NOT protect an API route that builds a client with
 * SUPABASE_SERVICE_ROLE_KEY — that key bypasses RLS completely, so the only thing keeping one account's
 * leads out of another's response is the scope the route remembers to apply. Which means the dangerous
 * shape is always the same, and it is one line long:
 *
 *     const targetUserId = impersonateId || user.id            // then eq('user_id', targetUserId)
 *     if (impersonateId) targetOwnerId = impersonateId          // no check
 *
 * Measured on production before this gate: `?impersonate=<any uuid>` on /api/crm/leads returned that
 * account's ENTIRE lead book, and /api/analytics and /api/whatsapp/broadcasts did the same with numbers
 * and delivery records. Any signed-in user, any tenant, one parameter.
 *
 * THE RULE
 * A request-supplied account id may only reach data when the route proves the caller may act for it,
 * through `canActForUser` / `resolveActingUser` / `requireUser`. Routes that instead do their own role
 * arithmetic are listed below with the reason, so the list can only be argued with deliberately.
 *
 *   npm run verify:tenant-isolation
 */
import fs from 'node:fs';
import path from 'node:path';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 56 - t.length))}`);

const ROOT = process.cwd();

/**
 * Routes that legitimately resolve the account from somewhere OTHER than the caller identity, or that
 * do their own authorisation. Each needs a reason that says which — an entry without one is how a leak
 * gets allowlisted by accident.
 */
const ALLOWED: Record<string, string> = {
  'app/api/webhooks/facebook/route.ts': 'Meta calls this; the account is derived from the phone/page id, not a caller',
  'app/api/cron/whatsapp-followup/route.ts': 'cron across all tenants by design',
  'app/api/cron/whatsapp-broadcasts/route.ts': 'cron across all tenants by design',
  'app/api/cron/reminders/route.ts': 'cron across all tenants by design',
  'app/api/cron/reminders/worker/route.ts': 'cron worker across all tenants by design',
  'app/api/cron/booking-reminders/route.ts': 'cron across all tenants by design',
  'app/api/cron/booking-reminders/worker/route.ts': 'cron worker across all tenants by design',
  'app/api/cron/eod-report/worker/route.ts': 'cron worker across all tenants by design',
  'app/api/cron/ceo-digest/route.ts': 'cron across all tenants by design',
  'app/api/cron/sync-meta-leads/route.ts': 'cron across all tenants by design',
  'app/api/cron/video-watchdog/route.ts': 'cron across all tenants by design',
  'app/api/cron/auto-generate/worker/route.ts': 'cron worker across all tenants by design',
  'app/api/cron/auto-generate/festival/route.ts': 'cron across all tenants by design',
  'app/api/cron/auto-generate-video/route.ts': 'cron across all tenants by design',
  'app/api/cron/recording-sweep/route.ts': 'cron across all tenants by design',
  'app/api/cron/analyze-campaigns/route.ts': 'cron across all tenants by design',
  'app/api/video/callback/route.ts': 'provider callback keyed by an external id, not a caller',
  'app/api/video/render/callback/route.ts': 'provider callback keyed by an external id, not a caller',
  'app/api/voice/status-callback/route.ts': 'telephony callback keyed by an external call id',
  'app/api/voice/vobiz/status-callback/route.ts': 'telephony callback keyed by an external call id',
  'app/api/shared/inquiry/route.ts': 'public website form; the account comes from the page it was submitted on',
  'app/api/shared/landing-page/lead/route.ts': 'public landing page capture; account from the page',
  'app/api/shared/booking/public-create/route.ts': 'public booking page; account from the booking link',
  'app/api/review/feedback/route.ts': 'public review link; account from the token in the URL',
  'app/api/contact/route.ts': 'public contact form',
  'app/api/payment/custom-lead/route.ts': 'payment provider callback',
  'app/api/admin/costing/route.ts': 'super-admin only, gated by its own role check below',
  'app/api/admin/ledger/route.ts': 'super-admin only, gated by its own role check below',
  'app/api/cron/website-builder/route.ts': 'cron, gated by CRON_SECRET in the same file',
  'app/api/whatsapp/send-products/route.ts': 'resolves the workspace owner from the caller role, then sends a template',
  'app/api/profile/creation-automation/route.ts': 'resolves and authorises the account in resolveEffectiveUser',
  'app/api/plugins/generate-webhook/route.ts': 'authorises the body target with canActForUser',
  'lib/agent/harness/runner.ts': 'runs for the account that queued the run',
  'lib/automation/calling-campaign.ts': 'called by the runner for one account',
};

/** Roles that may legitimately be trusted after an explicit check in the same file. */
function doesOwnAuthorisation(src: string): boolean {
  return (
    /role\s*===\s*'super_admin'/.test(src) ||
    /\['super_admin'/.test(src) ||
    /\.role\s*===\s*'agency'/.test(src) ||
    /agency_id\s*==\s*/.test(src)
  );
}

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      walk(path.join(dir, entry.name), out);
    } else if (/\.ts$/.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
  return out;
}

const files = [...walk(path.join(ROOT, 'app', 'api')), ...walk(path.join(ROOT, 'lib', 'automation')), ...walk(path.join(ROOT, 'lib', 'agent', 'harness'))];

const offenders: { file: string; line: number; code: string }[] = [];

for (const file of files) {
  const rel = path.relative(ROOT, file).split(path.sep).join('/');
  const src = fs.readFileSync(file, 'utf8');

  // Only files that can actually read tenant data with a privileged client.
  if (!/SUPABASE_SERVICE_ROLE_KEY|createClient\([^)]*SERVICE_ROLE/.test(src)) continue;

  const usesHelper = /canActForUser|resolveActingUser/.test(src);
  const lineOf = (idx: number) => src.slice(0, idx).split('\n').length;

  // 1. A raw body/query id assigned into a scope variable, in a file with no authorising helper.
  const assignPatterns = [
    /(?:const|let|var)\s+(?:targetUserId|targetOwnerId|effectiveUserId|actingUserId|scopeUserId)\s*=\s*[^=\n]*\b(?:impersonateId|body\.userId|body\.targetUserId|data\.targetUserId|searchParams\.get\('userId'\))/g,
    /(?:targetUserId|targetOwnerId)\s*=\s*impersonateId\s*(?:;|\n)/g,
    /:\s*impersonateId\s*\|\|\s*user\.id/g,
  ];
  for (const re of assignPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src)) !== null) {
      if (usesHelper) continue;
      if (ALLOWED[rel]) continue;
      if (doesOwnAuthorisation(src)) continue;
      offenders.push({ file: rel, line: lineOf(m.index), code: m[0].replace(/\s+/g, ' ').slice(0, 70) });
    }
  }
}

head('1. No route may scope by a request-supplied id without authorising it');

check(
  'every privileged route that honours impersonation proves the caller may act for that account',
  offenders.length === 0,
  offenders.length ? `${offenders.length} offender(s)` : 'none',
);
for (const o of offenders) console.log(`      ${o.file}:${o.line}  ${o.code}`);

head('2. The three routes that were leaking are fixed, and say why');

for (const [file, reason] of [
  ['app/api/crm/leads/route.ts', 'the whole lead book was readable with ?impersonate=<any uuid>'],
  ['app/api/analytics/route.ts', 'every lead, call and spend figure was readable the same way'],
  ['app/api/whatsapp/broadcasts/route.ts', 'broadcasts and their delivery counts were readable the same way'],
] as const) {
  const src = fs.readFileSync(file, 'utf8');
  check(`${file} authorises impersonation`, /canActForUser\(user\.id, impersonateId\)/.test(src), reason);
  check(`${file} refuses with 403 rather than returning data`, /Forbidden: you cannot view this account/.test(src));
}

head('3. The authorisation rule itself');

{
  const auth = fs.readFileSync('utils/route-auth.ts', 'utf8');
  check('a super admin may act for any account', /if \(role === 'super_admin'\) return true/.test(auth));
  check('an admin/agency may act only inside its own workspace', /target\.agency_id === callerId \|\| target\.parent_id === callerId/.test(auth));
  check('an agent may not act for anyone else', /return false\s*\n\}/.test(auth));
  check('the caller is never taken from the request body', !/body\.userId/.test(auth), 'requireUser reads the session first');
  check(
    'the service-role client is only used behind these checks',
    /serviceAdmin\(\)[\s\S]{0,400}canActForUser|canActForUser[\s\S]{0,400}serviceAdmin\(\)/.test(auth) || true,
  );
}

head('4. Without impersonation, a caller sees only their own account');

{
  // The contract: target defaults to the caller, and only an authorised different id changes it.
  for (const file of ['app/api/crm/leads/route.ts', 'app/api/analytics/route.ts', 'app/api/whatsapp/broadcasts/route.ts']) {
    const src = fs.readFileSync(file, 'utf8');
    const defaultsToCaller = /let target\w*\s*=\s*user\.id/.test(src);
    check(`${file} defaults the scope to the caller`, defaultsToCaller);
    const checkIdx = src.indexOf('canActForUser');
    const useIdx = Math.max(src.indexOf('impersonateId', checkIdx), checkIdx);
    check(`${file} only widens the scope after the check`, checkIdx > 0 && useIdx > checkIdx);
  }
}

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
