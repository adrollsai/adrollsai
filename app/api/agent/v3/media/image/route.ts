/**
 * The sanctioned way to make a real (vendor-generated) image.
 *
 * WHY THIS EXISTS
 * ---------------
 * The agent can already compose a poster locally with `sharp` — free, no keys, and that is the right
 * default for anything mostly type-and-shape. But for photoreal imagery it has no path at all: the
 * sandbox deliberately holds no vendor keys, so the only route to KIE is through this app.
 *
 * Without a single named endpoint for that, two bad things happened. The agent improvised — importing
 * `createImage` directly, or hunting for `KIE_API_KEY` — and neither could work. And the cost story was
 * muddled: an image generated that way would either fail or, if some other path succeeded, be spent
 * without anything guaranteeing it was paid for.
 *
 * So: one endpoint, which is the only way to reach the vendor, and which charges before it calls.
 *
 * THE THREE GUARANTEES
 *   1. A Bearer caller must hold an approval for `create_asset`. A browser session is the owner
 *      clicking, and passes on its own — the same rule as every other action endpoint.
 *   2. Credits are checked BEFORE the vendor call, so an account that cannot afford an image is told so
 *      rather than being allowed to spend what it does not have.
 *   3. The charge itself is `createImage`'s own credit hold, which is idempotent on `runId` — a retry of
 *      the same request cannot double-charge.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActionCaller, requireApprovalFor, consumeApproval } from '@/lib/agent/engine/approval-guard';
import { estimateMediaCredits } from '@/lib/agent/usage';
import { availableCredits } from '@/utils/credits';

export const maxDuration = 300;
export const preferredRegion = 'sin1';

interface Body {
  brief?: string;
  aspectRatio?: string;
  referenceUrls?: string[];
  facts?: Record<string, unknown>;
  /** Optional idempotency key; generated when absent so a retry is still safe. */
  runId?: string;
}

export async function POST(req: Request) {
  try {
    const admin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
      { auth: { persistSession: false } }
    );

    const caller = await resolveActionCaller(req, admin);
    if (!caller) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const approval = await requireApprovalFor(admin, caller, 'create_asset');
    if (!approval.ok) {
      return NextResponse.json(
        { error: approval.reason, approvalRequired: true, actionType: 'create_asset' },
        { status: 403 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as Body;
    const brief = String(body.brief || '').trim();
    if (brief.length < 8) {
      return NextResponse.json(
        { error: 'brief is required — describe what the image is FOR, in the business\'s own words.' },
        { status: 400 }
      );
    }

    const needed = estimateMediaCredits('image', 1);
    const balance = await availableCredits(admin, caller.userId).catch(() => null);
    if (balance !== null && balance < needed) {
      return NextResponse.json(
        {
          error: `Not enough credits: an image costs about ${needed} and the balance is ${balance}.`,
          creditsNeeded: needed,
          creditsAvailable: balance,
        },
        { status: 402 }
      );
    }

    const runId = String(body.runId || `agent-img-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`);

    const { createImage } = await import('@/lib/agent/tools/skills/image');
    const result = await createImage({
      runId,
      userId: caller.userId,
      input: {
        brief,
        facts: (body.facts || {}) as any,
        referenceUrls: Array.isArray(body.referenceUrls) ? body.referenceUrls.filter((u) => /^https?:\/\//i.test(String(u))) : [],
        ...(body.aspectRatio ? { aspectRatio: String(body.aspectRatio) } : {}),
      },
    });

    const artefact: any = (result as any)?.artefact || {};
    const url = artefact.url || artefact.publicUrl || artefact.imageUrl || null;

    /**
     * Spend the grant. An approval is consent for ONE image, not a standing licence to generate — and
     * `createImage` is only idempotent on the `runId` it is given, so without this a single approval
     * would authorise an unbounded series of new images with new ids, each charged.
     */
    await consumeApproval(admin, caller.userId, approval.actionId);

    return NextResponse.json({
      ok: true,
      runId,
      url,
      credits: (result as any)?.plan?.credits ?? needed,
      aspectRatio: artefact.aspectRatio ?? body.aspectRatio ?? null,
      next: 'Look at the returned url before delivering it. If the image is wrong, say what is wrong rather than shipping it.',
    });
  } catch (err: any) {
    // The vendor call failing must not look like a successful spend. `createImage` refunds its hold on
    // a hard failure; this surfaces the reason.
    return NextResponse.json(
      { ok: false, error: String(err?.message || err).slice(0, 400) },
      { status: 500 }
    );
  }
}
