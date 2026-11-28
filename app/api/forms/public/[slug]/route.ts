/**
 * The PUBLIC registration endpoint — no session, because the people registering do not have accounts.
 *
 * GET  /api/forms/public/[slug]        -> the form definition, for the registration page
 * POST /api/forms/public/[slug]        -> submit a registration
 *
 * Two things this deliberately does NOT expose: the account's id, and anything about the form's other
 * registrants. The response says the registration is in and nothing else, so a shared link cannot be
 * used to enumerate a business's audience.
 *
 * A registration is written as a real LEAD (see lib/forms/record-registration.ts), which is what puts
 * it in the CRM, in the WhatsApp broadcast audience picker and in every automation trigger that reads
 * `csv_audience` — with no extra wiring anywhere.
 */
import { NextResponse } from 'next/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { findFormBySlug } from '@/lib/forms/lead-forms';
import { collectAnswers, recordRegistration } from '@/lib/forms/record-registration';

export const dynamic = 'force-dynamic';

/** Registration writes are service-role: the visitor has no session, and RLS must not decide this. */
function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createAdminClient(url, key, { auth: { persistSession: false } });
}

async function resolveForm(slug: string) {
  const db = admin();
  if (!db) return { error: 'not_configured' as const };
  // Find the account that owns this slug. A slug is unique per account, and the public URL carries no
  // account, so the search is by slug and the FIRST active match wins — an ambiguity is refused below.
  const { data: profiles } = await db
    .from('profiles')
    .select('id, business_name, business_info, logo_url, brand_color')
    .not('business_info', 'is', null)
    .limit(2_000);
  const matches: { profile: any; form: any }[] = [];
  for (const p of (profiles as any[]) || []) {
    const form = findFormBySlug(p.business_info, slug);
    if (form) matches.push({ profile: p, form });
  }
  if (matches.length === 0) return { error: 'not_found' as const };
  if (matches.length > 1) {
    // Two businesses picked the same slug. Do not guess whose audience this is.
    return { error: 'ambiguous' as const, count: matches.length };
  }
  return { profile: matches[0].profile, form: matches[0].form };
}

export async function GET(_req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const found = await resolveForm(slug);
  if ('error' in found) {
    const status = found.error === 'not_configured' ? 500 : found.error === 'ambiguous' ? 409 : 404;
    return NextResponse.json({ error: found.error === 'ambiguous' ? 'This link matches more than one business. Ask the organiser for a direct link.' : 'This registration form was not found.' }, { status });
  }
  const { profile, form } = found as { profile: any; form: any };
  if (!form.isActive) {
    return NextResponse.json({ error: 'This registration is closed.' }, { status: 410 });
  }
  return NextResponse.json({
    form: {
      slug: form.slug,
      title: form.title,
      description: form.description ?? '',
      fields: form.fields,
      submitLabel: form.submitLabel ?? 'Register',
      successTitle: form.successTitle ?? "You're registered",
      successMessage: form.successMessage ?? '',
      redirectUrl: form.redirectUrl ?? '',
    },
    business: {
      name: profile.business_name || '',
      logoUrl: profile.logo_url || '',
      brandColor: profile.brand_color || '',
    },
  });
}

export async function POST(req: Request, ctx: { params: Promise<{ slug: string }> }) {
  const { slug } = await ctx.params;
  const found = await resolveForm(slug);
  if ('error' in found) {
    return NextResponse.json({ error: 'This registration form was not found.' }, { status: found.error === 'ambiguous' ? 409 : 404 });
  }
  const { profile, form } = found as { profile: any; form: any };
  if (!form.isActive) return NextResponse.json({ error: 'This registration is closed.' }, { status: 410 });

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }

  const collected = collectAnswers(form, body?.answers || body || {});
  if (!collected.ok) {
    return NextResponse.json({ error: 'Please check the form.', problems: collected.problems }, { status: 400 });
  }

  const db = admin();
  if (!db) return NextResponse.json({ error: 'Registration is not available right now.' }, { status: 500 });

  const result = await recordRegistration(db, {
    userId: String(profile.id),
    form,
    answers: collected.answers,
    name: collected.name,
    phone: collected.phone,
    email: collected.email,
    sourceUrl: typeof body?.sourceUrl === 'string' ? body.sourceUrl.slice(0, 400) : undefined,
  });

  if (!result.ok) {
    console.error(`[forms] registration failed for ${slug}: ${result.problems.join('; ')}`);
    return NextResponse.json({ error: 'We could not save your registration. Please try again.' }, { status: 500 });
  }

  console.log(
    `[forms] ${slug}: registration from ${collected.name || '(no name)'} ` +
      `${collected.phone ? `(${collected.phone})` : ''} -> lead ${String(result.leadId || '').slice(0, 8)}${result.merged ? ' (existing lead, merged)' : ''}`,
  );

  return NextResponse.json({
    ok: true,
    successTitle: form.successTitle ?? "You're registered",
    successMessage: form.successMessage ?? '',
    redirectUrl: form.redirectUrl ?? '',
    alreadyRegistered: result.merged === true,
  });
}
