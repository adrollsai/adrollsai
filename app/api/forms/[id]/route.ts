/**
 * PATCH  /api/forms/[id] — edit a form (or switch it off).
 * DELETE /api/forms/[id] — archive it.
 *
 * Registrations are never deleted with the form: they are real leads with their own history, and a
 * webinar that already happened still has an audience. Archiving hides the form from the public link
 * and keeps everyone who registered.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { readForms, normaliseFormInput } from '@/lib/forms/lead-forms';

export const dynamic = 'force-dynamic';

export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, business_info')
    .eq('id', user.id)
    .maybeSingle();
  if (!profile) return NextResponse.json({ error: 'Profile not found' }, { status: 404 });

  let body: any;
  try { body = await req.json(); } catch { return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 }); }

  const forms = readForms(profile.business_info);
  const current = forms.find((f) => f.id === id);
  if (!current) return NextResponse.json({ error: 'No such form' }, { status: 404 });

  // "Switch it off" and "rename it" are different intents; only a full definition is re-validated.
  const wantsFullEdit = body?.fields !== undefined || body?.title !== undefined;
  let next = { ...current };

  if (wantsFullEdit) {
    const normalised = normaliseFormInput(
      { ...current, ...body },
      forms.filter((f) => f.id !== id).map((f) => f.slug),
    );
    if (!normalised.ok) {
      return NextResponse.json({ error: normalised.problems.join(' '), problems: normalised.problems }, { status: 400 });
    }
    next = { ...current, ...(normalised.form as any), id: current.id, createdAt: current.createdAt };
  }
  if (body?.isActive !== undefined && !wantsFullEdit) next.isActive = body.isActive === true;
  next.updatedAt = new Date().toISOString();

  const bi = typeof profile.business_info === 'string'
    ? (() => { try { return JSON.parse(profile.business_info || '{}'); } catch { return {}; } })()
    : (profile.business_info || {});

  const { error } = await supabase
    .from('profiles')
    .update({ business_info: { ...bi, lead_forms: forms.map((f) => (f.id === id ? next : f)) } })
    .eq('id', user.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ ok: true, form: next });
}

export async function DELETE(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { data: profile } = await supabase
    .from('profiles')
    .select('id, business_info')
    .eq('id', user.id)
    .maybeSingle();
  if (!profile) return NextResponse.json({ error: 'Profile not found' }, { status: 404 });

  const forms = readForms(profile.business_info);
  const remaining = forms.filter((f) => f.id !== id);
  if (remaining.length === forms.length) return NextResponse.json({ error: 'No such form' }, { status: 404 });

  const bi = typeof profile.business_info === 'string'
    ? (() => { try { return JSON.parse(profile.business_info || '{}'); } catch { return {}; } })()
    : (profile.business_info || {});

  const { error } = await supabase
    .from('profiles')
    .update({ business_info: { ...bi, lead_forms: remaining } })
    .eq('id', user.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({
    ok: true,
    archived: true,
    note: 'The form is gone, but everyone who registered is still a lead in the CRM.',
  });
}
