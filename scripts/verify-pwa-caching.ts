/**
 * The service worker must never touch API traffic.
 *
 * WHAT THIS EXISTS FOR
 * Clicking "Distribute" in GNR Lead Management failed with
 *
 *   FetchEvent.respondWith received an error: no-response
 *
 * That message names the SERVICE WORKER, not the database — and it was literally true. The
 * PWA config makes same-origin pages and `/api/` NetworkOnly, but every cross-origin request
 * fell through to next-pwa's default: NetworkFirst with `networkTimeoutSeconds: 10`. A
 * Supabase query IS cross-origin, so a 1,000-row lead fetch with `custom_fields` on a weak
 * mobile connection was abandoned at ten seconds, had no cached copy to fall back to (each
 * query URL is unique), and surfaced as no-response — hiding the real cause.
 *
 * Two rules, both proven here:
 *   1. Supabase is an authenticated, per-user API and is NetworkOnly, like `/api/`.
 *   2. A respondWith handler must always resolve to a real Response. Resolving to null is
 *      what the browser reports as "no-response".
 *
 *   npm run verify:pwa-caching
 */
import fs from 'node:fs';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 58 - t.length))}`);

const config = fs.readFileSync('next.config.ts', 'utf8');

head('1. Data is never cached and never time-boxed');

check(
  'same-origin /api/ is NetworkOnly',
  /url\.pathname\.startsWith\('\/api\/'\)/.test(config) && /cacheName: 'apis'/.test(config),
);
check(
  'Supabase is routed explicitly',
  /cacheName: 'supabase'/.test(config),
  'cross-origin was falling through to the default NetworkFirst',
);
check(
  'the Supabase route is NetworkOnly, not NetworkFirst',
  (() => {
    const i = config.indexOf("cacheName: 'supabase'");
    if (i < 0) return false;
    const window = config.slice(Math.max(0, i - 900), i);
    return /handler: 'NetworkOnly'/.test(window);
  })(),
  'NetworkFirst is what killed the 10-second query',
);
check(
  'it matches the configured project origin',
  /NEXT_PUBLIC_SUPABASE_URL/.test(config),
  'so the exact project host is matched, not just the platform',
);
check(
  'and keeps a hostname fallback for any supabase host',
  /supabase/.test(config) && /co\|in/.test(config),
  'a missing env var must not silently disable the rule',
);
check(
  'images and fonts on other origins keep their caching',
  !/handler: 'NetworkOnly'[\s\S]{0,200}static-image-assets/.test(config),
  'the fix must not turn the installed app into a network-only shell',
);

head('2. A respondWith handler always answers with a Response');

const customSw = fs.readFileSync('public/custom-sw.js', 'utf8');

check(
  'custom-sw.js never resolves respondWith with null',
  !/return\s+cachedResponse\s*\|\|\s*null/.test(customSw),
  'resolving with null is what the browser reports as "no-response"',
);
check(
  'it falls back to a real Response when the network and the cache both miss',
  /new Response\(/.test(customSw),
  'so a failure reads as a 504, not as a service-worker crash',
);
check(
  'it still serves a cached icon immediately when it has one',
  /event\.waitUntil\(networkFetch\)/.test(customSw),
  'stale-while-revalidate is unchanged',
);

head('3. "Distribute unassigned leads" only touches unassigned leads');

const distribute = fs.readFileSync('components/GroupLeadDistributionModal.tsx', 'utf8');

check(
  'the query asks the database for unassigned leads only',
  /\.is\('assigned_to',\s*null\)/.test(distribute),
  'the control is titled "Batch distribute unassigned leads"; the query filtered nothing',
);
check(
  'and a client-side guard refuses an assigned lead too',
  /!l\.assigned_to\s*&&\s*matchesGroup\(l\)/.test(distribute),
  'so a later edit to the query cannot silently reassign a colleague\'s leads',
);
check(
  'the empty result explains that the leads are already assigned',
  /already assigned — there is nothing unassigned to distribute/.test(distribute),
  '"No leads found" is true and useless when every lead is spoken for',
);

head('4. The custom worker is still the one that gets installed');
check(
  'the generated worker imports custom-sw.js',
  /importScripts: \['\/custom-sw\.js'\]/.test(config),
  'a handler in a file nothing loads protects nothing',
);
check(
  'the stale duplicate is excluded from the precache',
  /'!sw-v2\.js'/.test(config),
);

console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
