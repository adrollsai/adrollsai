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

  // Read one page of the account's leads and count in memory: the numbers that matter here are per-stage
  // and per-form, and a head-count per value would be a dozen round trips instead of one read.
  const { data: leads, error } = await db
    .from('leads')
    .select('pipeline_stage, status, csv_audience, phone, whatsapp_enabled, opted_out')
    .eq('user_id', userId)
    .limit(5_000);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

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

    const slug = String(lead.csv_audience || '').trim();
    if (slug) {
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
    truncated: (leads?.length || 0) >= 5_000,
  });
}
