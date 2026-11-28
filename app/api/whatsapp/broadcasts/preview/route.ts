/**
 * POST /api/whatsapp/broadcasts/preview — how many people this audience reaches, and who they are.
 *
 * THE BUG THIS FIXES
 * This route had its own copy of the matching rules, and the copy disagreed with the one that built
 * the campaign. It ignored lead-form ads entirely (`forms` was never read), it treated every category
 * as AND so "campaign + stage" matched nobody, and it counted a lead as reachable when
 * `custom_fields.whatsapp_number` existed — a field the create path never read. The screen could
 * therefore promise a number, refuse to launch, or launch with a different audience than the one
 * shown.
 *
 * It now resolves through the same function the launch uses, so the number under the button is the
 * number of recipients the campaign will have. Not "similar": identical, because it is the same call.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { describeAudience, readAudience, resolveBroadcastAudience } from '@/lib/whatsapp/audience';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createAdminClient(url, key, { auth: { persistSession: false } });
}

export async function POST(req: Request) {
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const body = await req.json().catch(() => ({} as any));

    /**
     * IMPERSONATION IS A PERMISSION, NOT A PARAMETER. Taking the id straight out of the request body
     * and using it as the audience scope let any signed-in user preview — and therefore enumerate —
     * another account's leads.
     */
    let targetUserId = user.id;
    const requested = body?.impersonate ?? body?.impersonateId;
    if (requested && requested !== 'null' && requested !== 'undefined' && requested !== user.id) {
      const { canActForUser } = await import('@/utils/route-auth');
      if (!(await canActForUser(user.id, String(requested)))) {
        return NextResponse.json({ error: 'Forbidden: you cannot view this account.' }, { status: 403 });
      }
      targetUserId = String(requested);
    }

    const db = admin();
    if (!db) return NextResponse.json({ error: 'Not configured' }, { status: 500 });

    // One shape, from either the new audience object or the legacy filter fields.
    const audience = readAudience(body?.audience ?? body?.audienceFilter ?? body);

    const resolution = await resolveBroadcastAudience(db, targetUserId, audience, { sampleSize: 50 });

    return NextResponse.json({
      ok: true,
      // The number under the launch button.
      matched: resolution.matched,
      reachable: resolution.matched,
      description: describeAudience(audience),
      summary: resolution.summary,
      notes: resolution.notes,
      sample: resolution.sample,
      /**
       * What the OTHER match mode would reach.
       *
       * Ticking fifteen campaigns under "must match all" reaches nobody, because no person is in all
       * fifteen. Returning the alternate figure lets the screen say "0 — but 306 would match if you
       * switched to any" instead of leaving a zero on the button.
       */
      alternate: resolution.alternate ?? null,
      skipped: {
        duplicates: resolution.duplicates,
        noPhone: resolution.skippedNoPhone,
        optedOut: resolution.skippedOptedOut,
        whatsappOff: resolution.skippedWhatsappOff,
        excludedStage: resolution.skippedStage,
      },
      manual: resolution.manual,
      picked: resolution.picked,
      scanned: resolution.scanned,
      capped: resolution.capped,
      // Kept for older callers that read these names.
      totalMatching: resolution.matched,
      validPhoneCount: resolution.matched,
      missingPhoneCount: resolution.skippedNoPhone,
      sampleLeads: resolution.sample.map((person) => ({
        id: person.leadId,
        name: person.name,
        phone: person.rawPhone || person.phone,
        formattedPhone: person.phone,
        hasValidPhone: true,
        stage: person.stage,
        source: person.source,
        campaign: person.campaign,
        via: person.via,
      })),
    });
  } catch (error: any) {
    console.error('[AUDIENCE PREVIEW ERROR]', error);
    return NextResponse.json({ error: String(error?.message ?? error) }, { status: 500 });
  }
}
