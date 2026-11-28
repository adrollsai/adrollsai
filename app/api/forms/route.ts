/**
 * GET  /api/forms — the account's registration forms, with how many people each has brought in.
 * POST /api/forms — create one.
 *
 * Form definitions live in `profiles.business_info.lead_forms`; registrations are ordinary leads
 * tagged with the form, which is what makes them selectable in broadcasts and automations with no
 * extra plumbing. See lib/forms/lead-forms.ts for why.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { readForms, normaliseFormInput, type LeadFormDefinition } from '@/lib/forms/lead-forms';
import { countBySlug, fetchRegistrationLeads } from '@/lib/forms/registrations';
import { randomUUID } from 'crypto';

export const dynamic = 'force-dynamic';

async function loadProfile(supabase: any, userId: string) {
  const { data } = await supabase
    .from('profiles')
    .select('id, business_info')
    .eq('id', userId)
    .maybeSingle();
  return data;
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const profile = await loadProfile(supabase, user.id);
  if (!profile) return NextResponse.json({ forms: [] });

  const forms = readForms(profile.business_info);

  /**
   * How many people each form has actually brought in, counted from leads rather than a cached
   * counter — a number nobody can reconcile with the CRM is worse than no number.
   *
   * Counted on MEMBERSHIP, not equality. A person already on another list who registers gains this
   * form's slug alongside the list they were on (`"dussehra, test"`), which is how every other
   * audience in this codebase reads `csv_audience`. Counting `csv_audience = <slug>` exactly is what
   * made a real registration show as "0 registered".
   *
   * A count that cannot be read is `null`, not 0: the card shows a dash, because "we could not count"
   * and "nobody registered" are different facts and only one of them is good news.
   */
  let registrations: Record<string, number | null> = {};
  try {
    const scan = await fetchRegistrationLeads(supabase, user.id, forms.map((f) => f.slug));
    const counts = countBySlug(scan.rows, forms);
    const unreadable = Boolean(scan.error) && scan.rows.length === 0;
    for (const form of forms) {
      registrations[form.slug] = unreadable ? null : counts[form.slug] ?? 0;
    }
  } catch {
    registrations = Object.fromEntries(forms.map((f) => [f.slug, null]));
  }

  return NextResponse.json({
    forms: forms.map((f) => ({ ...f, registrations: registrations[f.slug] ?? null })),
  });
}

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const profile = await loadProfile(supabase, user.id);
  if (!profile) return NextResponse.json({ error: 'Profile not found' }, { status: 404 });

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }

  const existing = readForms(profile.business_info);
  if (existing.length >= 40) {
    return NextResponse.json({ error: 'This account already has 40 forms — archive one before adding another.' }, { status: 400 });
  }

  const normalised = normaliseFormInput(body, existing.map((f) => f.slug));
  if (!normalised.ok) {
    return NextResponse.json({ error: normalised.problems.join(' '), problems: normalised.problems }, { status: 400 });
  }

  const now = new Date().toISOString();
  const form: LeadFormDefinition = {
    id: randomUUID(),
    ...(normalised.form as any),
    createdAt: now,
    updatedAt: now,
  };

  const bi = typeof profile.business_info === 'string'
    ? (() => { try { return JSON.parse(profile.business_info || '{}'); } catch { return {}; } })()
    : (profile.business_info || {});

  const { error } = await supabase
    .from('profiles')
    .update({ business_info: { ...bi, lead_forms: [form, ...existing] } })
    .eq('id', user.id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ ok: true, form: { ...form, registrations: 0 } });
}
