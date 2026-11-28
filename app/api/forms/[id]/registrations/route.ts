/**
 * GET /api/forms/[id]/registrations — everyone who registered, as people, not as a number.
 *
 * "0 registered" is a number an owner cannot act on. The question behind the tap is "who actually
 * signed up, and can I reach them" — so this returns names, contacts, when they registered, what they
 * answered, and the lead id the CRM already holds, which is what makes the follow-up one click away.
 *
 * WHO MAY READ THIS
 * The signed-in account, scoped by `user_id` in the query itself. A form belongs to one business, and
 * the registrants are that business's leads: the id in the URL is matched against the caller's OWN
 * form list before anything is read, so a guessed id belonging to somebody else returns 404 rather
 * than their customer list.
 *
 * PAGING
 * The list is capped per response and says how many there are in total, so a webinar with 900
 * registrants does not send 900 rows to a phone and does not silently imply there are only 100.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { readForms } from '@/lib/forms/lead-forms';
import { fetchRegistrationLeads, registrantsFor } from '@/lib/forms/registrations';

export const dynamic = 'force-dynamic';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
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
  const form = forms.find((entry) => entry.id === id);
  if (!form) return NextResponse.json({ error: 'No such form' }, { status: 404 });

  const url = new URL(req.url);
  const limit = Math.min(MAX_LIMIT, Math.max(1, Number(url.searchParams.get('limit')) || DEFAULT_LIMIT));
  const offset = Math.max(0, Number(url.searchParams.get('offset')) || 0);

  const scan = await fetchRegistrationLeads(supabase, user.id, forms.map((entry) => entry.slug));
  const all = registrantsFor(scan.rows, form, forms.map((entry) => entry.slug));
  const page = all.slice(offset, offset + limit);

  return NextResponse.json({
    ok: true,
    form: { id: form.id, slug: form.slug, title: form.title, isActive: form.isActive },
    total: all.length,
    limit,
    offset,
    hasMore: offset + page.length < all.length,
    registrants: page,
    // Say when the answer is partial rather than presenting a slice as the whole book.
    ...(scan.capped ? { note: 'This account has more registrations than can be counted in one pass; the total may be short.' } : {}),
    ...(scan.error && scan.rows.length === 0 ? { error: `Could not read the registrations: ${scan.error}` } : {}),
  });
}
