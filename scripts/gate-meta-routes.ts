/**
 * Gates the four remaining Meta action routes that have irregular indentation.
 *
 * The two previous attempts at these failed for instructive reasons — a byte-exact `replace` cannot
 * match across CRLF, and it cannot match when one route indents with 2 spaces and another with 8.
 * Working line-by-line against the anchor `supabase.auth.getUser()` and the 401 on the following line
 * handles both, and preserves each file's own line endings so a six-line change stays a six-line diff.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const guardBlock = (indent: string, action: string): string[] => [
  `${indent}const { createClient: createAdminClient } = await import('@supabase/supabase-js');`,
  `${indent}const adminClient = createAdminClient(`,
  `${indent}    process.env.NEXT_PUBLIC_SUPABASE_URL!,`,
  `${indent}    process.env.SUPABASE_SERVICE_ROLE_KEY!,`,
  `${indent}    { auth: { persistSession: false } }`,
  `${indent});`,
  `${indent}const { resolveActionCaller, requireApprovalFor } = await import('@/lib/agent/engine/approval-guard');`,
  `${indent}const caller = await resolveActionCaller(request, adminClient);`,
  `${indent}if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });`,
  `${indent}`,
  `${indent}// A browser session is the owner clicking; a Bearer caller (the agent) must hold a grant.`,
  `${indent}// Without this, the route was cookie-only: the agent could not pause a campaign or change a`,
  `${indent}// budget even WITH approval, while anything holding a cookie could.`,
  `${indent}const approval = await requireApprovalFor(adminClient, caller, '${action}');`,
  `${indent}if (!approval.ok) {`,
  `${indent}  return NextResponse.json(`,
  `${indent}    { error: approval.reason, approvalRequired: true, actionType: '${action}' },`,
  `${indent}    { status: 403 },`,
  `${indent}  );`,
  `${indent}}`,
  `${indent}const user = { id: caller.userId } as { id: string };`,
];

interface Patch {
  file: string;
  indent: string;
  action: 'ad_spend' | 'delete_data';
}

const patches: Patch[] = [
  { file: 'app/api/meta-ads/update-status/route.ts', indent: '  ', action: 'ad_spend' },
  { file: 'app/api/meta-ads/delete-campaign/route.ts', indent: '        ', action: 'delete_data' },
  { file: 'app/api/meta-ads/push-optimized-ads/route.ts', indent: '        ', action: 'ad_spend' },
  { file: 'app/api/meta-ads/create-pixel/route.ts', indent: '        ', action: 'ad_spend' },
];

let gated = 0;
const misses: string[] = [];

for (const p of patches) {
  const src = readFileSync(p.file, 'utf8');
  if (src.includes('resolveActionCaller')) continue;

  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes('supabase.auth.getUser()'));
  if (start < 0) {
    misses.push(`${p.file} (no auth.getUser line)`);
    continue;
  }

  let end = -1;
  for (let i = start; i < Math.min(start + 4, lines.length); i++) {
    if (lines[i].includes('status: 401')) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    misses.push(`${p.file} (no 401 within 3 lines of the auth call)`);
    continue;
  }

  lines.splice(start, end - start + 1, ...guardBlock(p.indent, p.action));
  writeFileSync(p.file, lines.join(eol), 'utf8');
  gated++;
  console.log(`  gated  ${p.file.replace('app/api/meta-ads/', '')}  [${p.action}]  lines ${start + 1}-${end + 1}`);
}

console.log(`\n${gated} route(s) gated${misses.length ? `, ${misses.length} need a human` : ''}.`);
if (misses.length) {
  for (const m of misses) console.log(`  ${m}`);
  process.exit(1);
}
