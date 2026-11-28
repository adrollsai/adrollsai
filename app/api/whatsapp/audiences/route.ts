/**
 * GET /api/whatsapp/audiences — what can actually be broadcast to, with counts.
 *
 * The composer used to offer a hardcoded list of stages ("New Lead, Contacted, Qualified, Site Visit,
 * Booked, Lost") that had nothing to do with the account's real stages and could not see a webinar
 * audience at all. An owner who had three categories of lead and two registration forms saw six options,
 * five of them empty.
 *
 * So this reports the truth for THIS account:
 *   - the pipeline stages that actually have leads in them, with counts;
 *   - the registration forms that actually have registrants, with counts;
 * Anything with zero is not offered, because a filter that selects nobody is not an audience.
 *
 * Scoped to the caller's account, with the same authorisation rule as every other route that accepts an
 * `impersonate` parameter.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { readForms } from '@/lib/forms/lead-forms';
import { scanAll } from '@/lib/supabase/paged';

export const dynamic = 'force-dynamic';

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createAdminClient(url, key, { auth: { persistSession: false } });
}

export async function GET(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const db = admin();
  if (!db) return NextResponse.json({ error: 'Not configured' }, { status: 500 });

  const url = new URL(req.url);
  const impersonate = url.searchParams.get('impersonate');

  let userId = user.id;
  if (impersonate && impersonate !== 'null' && impersonate !== 'undefined' && impersonate !== user.id) {
    const { canActForUser } = await import('@/utils/route-auth');
    if (!(await canActForUser(user.id, impersonate))) {
      return NextResponse.json({ error: 'Forbidden: you cannot view this account.' }, { status: 403 });
    }
    userId = impersonate;
  }

  /**
   * Read EVERY lead, not the first page.
   *
   * This used `.limit(5_000)`. PostgREST's max-rows is 1000 and it answers 200 regardless, so on a
   * real account the composer was counting one page and offering the owner a set of audiences built
   * from a tenth of their book — measured live: 1,000 rows read, the newer audience buckets present
   * and the older ones (including the registration form) simply missing, so they could not be
   * broadcast to at all. Same fault as the WhatsApp campaign runner and `org_lead_report`; same fix.
   */
  const scan = await scanAll<any>(
    () =>
      db
        .from('leads')
        .select('pipeline_stage, status, csv_audience, phone, whatsapp_enabled, opted_out')
        .eq('user_id', userId),
    { cap: 60_000 },
  );
  if (scan.error && scan.rows.length === 0) {
    return NextResponse.json({ error: scan.error }, { status: 500 });
  }
  const leads = scan.rows;

  const categories = new Map<string, { count: number; reachable: number }>();
  const forms = new Map<string, { count: number; reachable: number }>();
  let reachableTotal = 0;
  let total = 0;

  for (const lead of (leads as any[]) || []) {
    total++;
    const reachable =
      Boolean(String(lead.phone || '').replace(/\D/g, '')) &&
      lead.whatsapp_enabled !== false &&
      lead.opted_out !== true;
    if (reachable) reachableTotal++;

    const stage = String(lead.pipeline_stage || lead.status || '').trim();
    if (stage) {
      const entry = categories.get(stage) || { count: 0, reachable: 0 };
      entry.count++;
      if (reachable) entry.reachable++;
      categories.set(stage, entry);
    }

    /**
     * `csv_audience` IS A COMMA LIST, NOT ONE VALUE.
     *
     * Everywhere else in this codebase reads it that way (`groupsOf`, `matchesAudienceTarget`,
     * the broadcast resolver, the voice campaign filter). Counting the whole string as one name is
     * what made a person who registered while already on an imported list show up as an audience
     * called "dussehra, test" — matching neither the webinar nor the list they were on, so both
     * looked smaller than they were.
     */
    for (const part of String(lead.csv_audience || '').split(',')) {
      const slug = part.trim();
      if (!slug) continue;
      const entry = forms.get(slug) || { count: 0, reachable: 0 };
      entry.count++;
      if (reachable) entry.reachable++;
      forms.set(slug, entry);
    }
  }

  // Registration forms get their human title; anything else in csv_audience (an imported list) keeps its name,
  // because the owner may well want to broadcast to a CSV list too.
  let leadForms: any[] = [];
  try {
    const { data: profile } = await db.from('profiles').select('business_info').eq('id', userId).maybeSingle();
    leadForms = readForms(profile?.business_info);
  } catch { /* forms are optional here */ }
  const titleBySlug = new Map(leadForms.map((f) => [f.slug, f.title]));

  return NextResponse.json({
    total,
    reachableTotal,
    // Only what actually has people in it: a filter that selects nobody is not an audience.
    categories: [...categories.entries()]
      .filter(([, v]) => v.count > 0)
      .map(([name, v]) => ({ name, ...v }))
      .sort((a, b) => b.count - a.count),
    forms: [...forms.entries()]
      .filter(([, v]) => v.count > 0)
      .map(([slug, v]) => ({
        slug,
        title: titleBySlug.get(slug) || slug,
        isRegistrationForm: titleBySlug.has(slug),
        ...v,
      }))
      .sort((a, b) => Number(b.isRegistrationForm) - Number(a.isRegistrationForm) || b.count - a.count),
    truncated: scan.capped,
  });
}
