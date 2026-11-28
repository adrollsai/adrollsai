/**
 * REPAIR: registrations that were saved but never counted.
 *
 * Every registration written before the fix has its answers and its form slug in `custom_fields`, but
 * the slug was NOT appended to `csv_audience` when the person already had a list — so the Forms card
 * said 0, and a broadcast to "everyone who registered" would not have contained them. The code is
 * fixed; the rows written in the meantime still need the membership they should have had.
 *
 * WHAT IT DOES, EXACTLY
 * For every lead whose `custom_fields` records a registration, append each registered form slug to the
 * comma list in `csv_audience` using the same helper every other audience uses (`tagForGroup`), and
 * keep `custom_fields.audience_groups` in step. Nothing is removed, nothing is overwritten, and a row
 * that is already correct is not touched.
 *
 *   npm run repair:form-registrations             dry run: prints what it would change
 *   npm run repair:form-registrations -- --apply  writes it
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
const { tagForGroup, customFieldsOf } = await import('../lib/audiences/filters');
const { readForms } = await import('../lib/forms/lead-forms');
const { registeredSlugs } = await import('../lib/forms/registrations');

const admin = createClient(url, serviceKey, { auth: { persistSession: false } });

// Every account's form slugs: a csv entry only counts as a registration when it IS one of these.
const { data: profiles, error: profileError } = await admin
  .from('profiles')
  .select('id, business_name, business_info')
  .limit(2000);
if (profileError) {
  console.error('profiles could not be read:', profileError.message);
  process.exit(1);
}

const slugsByUser = new Map<string, string[]>();
for (const row of profiles ?? []) {
  const forms = readForms((row as any).business_info).map((form) => form.slug);
  if (forms.length) slugsByUser.set(String((row as any).id), forms);
}
console.log(`${slugsByUser.size} account(s) with registration forms\n`);

let examined = 0;
let repaired = 0;
let alreadyFine = 0;
let failed = 0;

for (const [userId, slugs] of slugsByUser) {
  // The same superset prefilter the app uses: the marker every registration writes.
  const { data: leads, error } = await admin
    .from('leads')
    .select('id, name, csv_audience, custom_fields')
    .eq('user_id', userId)
    .ilike('custom_fields', '%registration_answers%')
    .limit(5000);
  if (error) {
    console.log(`  ${userId.slice(0, 8)}: could not read leads — ${error.message}`);
    failed++;
    continue;
  }

  for (const lead of leads ?? []) {
    examined++;
    const fields = customFieldsOf(lead as any);
    const registered = registeredSlugs(fields as Record<string, any>, (lead as any).csv_audience, slugs);
    const missing = registered.filter((slug) => {
      const current = String((lead as any).csv_audience ?? '')
        .split(',')
        .map((part) => part.trim().toLowerCase());
      return !current.includes(slug.toLowerCase());
    });

    if (!missing.length) {
      alreadyFine++;
      continue;
    }

    // One slug at a time through the shared helper, so the result is byte-identical to what a
    // registration written by the fixed code would have produced.
    let csv = String((lead as any).csv_audience ?? '');
    let fieldsNext = { ...fields } as Record<string, any>;
    for (const slug of missing) {
      const tagged = tagForGroup({ id: String((lead as any).id), csv_audience: csv, custom_fields: fieldsNext }, slug);
      if (!tagged) continue;
      csv = tagged.csv_audience;
      fieldsNext = tagged.custom_fields;
    }

    if (!apply) {
      console.log(`  would tag ${String((lead as any).id).slice(0, 8)} "${String((lead as any).name ?? '').slice(0, 24)}": "${String((lead as any).csv_audience ?? '')}" -> "${csv}"`);
      repaired++;
      continue;
    }

    const { error: writeError } = await admin
      .from('leads')
      .update({ csv_audience: csv, custom_fields: fieldsNext })
      .eq('id', (lead as any).id)
      .eq('user_id', userId);
    if (writeError) {
      console.log(`  FAILED ${String((lead as any).id).slice(0, 8)}: ${writeError.message}`);
      failed++;
      continue;
    }
    console.log(`  tagged ${String((lead as any).id).slice(0, 8)}: "${String((lead as any).csv_audience ?? '')}" -> "${csv}"`);
    repaired++;
  }
}

console.log(
  `\n${examined} registration lead(s) examined, ${repaired} ${apply ? 'repaired' : 'would be repaired'}, ` +
    `${alreadyFine} already correct, ${failed} failed.`,
);
if (!apply && repaired > 0) console.log('Nothing was written. Re-run with --apply to write it.');
