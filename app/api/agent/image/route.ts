import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { resolveActionCaller } from '@/lib/agent/engine/approval-guard';

export const maxDuration = 300;

const admin = () =>
  createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

/**
 * MAKE A PICTURE WITH AN IMAGE MODEL — the door the agent did not have.
 *
 * THE MEASURED PROBLEM
 * --------------------
 * Asked for "a Diwali greeting image for the brand", the agent produced a genuinely nice poster. It had
 * drawn every element itself: the diyas, the flames, the string lights, the sparkles — vector shapes in
 * code, rendered through the browser. The owner's reaction was immediate and correct: *"it needs to use
 * the image model, not the HTML one"*.
 *
 * It was not cheating and it was not lazy. It could not reach the model. The app generates images through
 * `lib/agent/tools/skills/image` -> KIE (`google/nano-banana-2`, `gpt-image-2-5-flare-text-to-image`) and
 * that needs `KIE_API_KEY`, which the sandbox deliberately does not hold. Hand-drawing was the only road
 * left, so it took it — and a hand-drawn sweep of shapes is exactly what a real image model is for.
 *
 * Same shape as /api/agent/media: the app holds the key, the agent holds its own token, the tenant's
 * credits pay for the render. The skill already owns the credit hold and the run row, so this route does
 * not re-implement billing — it just presents the door, and it does not need an approval because it
 * produces an image, not a spend on the owner's ad account or a message to a customer.
 *
 * WHAT THE AGENT SENDS
 *   { brief, aspectRatio?, referenceUrls? }
 *
 *   brief          what the picture is for, in the owner's words. This is the prompt.
 *   aspectRatio    "1:1" | "3:4" | "4:5" | "9:16" | "16:9" — defaults to the skill's 3:4.
 *   referenceUrls  public https URLs of the REAL subject (their logo, their building). A non-empty list
 *                  routes to the edit model, which is how a creative ends up with the actual logo on it
 *                  instead of a described one.
 *
 * THEY MUST SEND THE FACTS THEY WANT IN THE IMAGE. The skill will not invent a price, a phone number or a
 * project name, so a brief that says "add the price" produces an image without one — by design.
 */
export async function GET() {
  return NextResponse.json({
    ok: true,
    usage: {
      post: '/api/agent/image',
      body: {
        brief: "what the picture is for, in the owner's words",
        aspectRatio: '"1:1" | "3:4" | "4:5" | "9:16" | "16:9" (optional)',
        propertyId: 'a catalogue row id — pulls that project\'s photos AND its real facts automatically',
        referenceUrls: ['https://… their real logo or building photo (optional, routes to the edit model)'],
        facts: { price: '₹1.2 Cr', configuration: '3 BHK', location: 'Zirakpur', phone: '+91 …' },
      },
      returns: { imageUrl: 'public URL of the finished image', model: 'which model made it' },
      note:
        'Generates with a real image model and bills the account in credits. Pass propertyId (or facts) for ' +
        'anything that must carry a real price, configuration or location — the pipeline deliberately leaves ' +
        'out every fact you do not supply, so a brief that mentions a price without a fact produces an image ' +
        'with no price on it.',
    },
  });
}

export async function POST(req: NextRequest) {
  const db = admin();
  const caller = await resolveActionCaller(req, db);
  if (!caller) {
    return NextResponse.json(
      { error: 'Unauthorized — send the account token as Authorization: Bearer <SUPABASE_USER_JWT>.' },
      { status: 401 },
    );
  }

  let body: {
    brief?: string;
    aspectRatio?: string;
    referenceUrls?: string[];
    facts?: Record<string, unknown>;
    propertyId?: string;
    idempotencyKey?: string;
  } = {};
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body.' }, { status: 400 });
  }

  const brief = String(body.brief || '').trim();
  if (brief.length < 8) {
    return NextResponse.json(
      {
        error:
          'A brief is required and it is the prompt: say what the image is for, who it is for, and what must ' +
          'appear in it. Anything you do not state will not be invented.',
      },
      { status: 400 },
    );
  }

  /**
   * THE CATALOGUE IS THE POINT OF A REAL-ESTATE CREATIVE.
   *
   * The same gap the video route had: a render with no property and no facts comes back pleasant and
   * anonymous — no building, no price, no configuration — and there is no error, because nothing was
   * handed in. Measured 1 Dec on the owner's own account. So `propertyId` resolves the row (scoped to the
   * caller, so no other tenant's catalogue is reachable) and contributes BOTH the photographs and the
   * verified facts the pipeline is allowed to print.
   */
  const explicitFacts: Record<string, unknown> =
    body.facts && typeof body.facts === 'object' && !Array.isArray(body.facts) ? body.facts : {};

  let propertyRefs: string[] = [];
  let propertyFacts: Record<string, unknown> = {};
  const propertyId = String(body.propertyId || '').trim();
  if (propertyId) {
    const { data: row } = await db
      .from('properties')
      .select('id, title, price, address, images, image_url, configurations, status')
      .eq('id', propertyId)
      .eq('user_id', caller.userId)
      .maybeSingle();
    if (!row) {
      return NextResponse.json(
        { error: `No catalogue row ${propertyId} on this account. Nothing was generated.` },
        { status: 404 },
      );
    }
    const imgs: string[] = Array.isArray((row as any).images) ? (row as any).images : [];
    propertyRefs = [...imgs, (row as any).image_url].filter(
      (u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u),
    );
    propertyFacts = {
      ...(row as any).title ? { project: (row as any).title } : {},
      ...(row as any).price ? { price: (row as any).price } : {},
      ...(row as any).address ? { location: (row as any).address } : {},
    };
  }

  const referenceUrls = [
    ...(Array.isArray(body.referenceUrls) ? body.referenceUrls : []),
    ...propertyRefs,
  ]
    .map((u) => String(u || '').trim())
    .filter((u) => /^https?:\/\//i.test(u))
    .filter((u, i, all) => all.indexOf(u) === i)
    .slice(0, 6);

  const facts = { ...propertyFacts, ...explicitFacts };
  const hasFacts = Object.keys(facts).length > 0;

  /** One render per call. The key is stable across a retry so a double-click cannot bill twice. */
  const runId = `img_${String(body.idempotencyKey || '').trim() || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`}`;

  try {
    const { createImage } = await import('@/lib/agent/tools/skills/image');
    const result = await createImage({
      runId,
      userId: caller.userId,
      input: {
        brief,
        ...(referenceUrls.length ? { referenceUrls } : {}),
        ...(hasFacts ? { facts } : {}),
        ...(body.aspectRatio ? { aspectRatio: String(body.aspectRatio) } : {}),
      },
    });

    console.log(
      `[agent/image] ${result.artefact.model} ${result.artefact.aspectRatio} ${Math.round(result.artefact.bytes / 1024)}KB ` +
        `${result.plan.credits} credits (user ${caller.userId.slice(0, 8)})`,
    );

    return NextResponse.json({
      ok: true,
      imageUrl: result.artefact.url,
      artefactKey: result.artefact.key,
      model: result.artefact.model,
      aspectRatio: result.artefact.aspectRatio,
      bytes: result.artefact.bytes,
      credits: result.plan.credits,
      /** What the pipeline was allowed to print. Empty means it printed no price, phone or project name. */
      factsUsed: hasFacts ? Object.keys(facts) : [],
      referenceCount: referenceUrls.length,
      /** The exact prompt the provider received, so the agent can see what its brief became. */
      promptUsed: result.artefact.prompt,
      note:
        'This is a real generated image at a public URL. Look at it with `see` before you deliver it, and give ' +
        'the owner this URL rather than a path inside your workspace, which does not outlive the sandbox.',
    });
  } catch (err: any) {
    console.error('[agent/image] generation failed:', err?.message);
    return NextResponse.json(
      { error: String(err?.message || err).slice(0, 400), hint: 'Nothing was delivered; the skill refunds its own credit hold when no image lands.' },
      { status: 502 },
    );
  }
}
