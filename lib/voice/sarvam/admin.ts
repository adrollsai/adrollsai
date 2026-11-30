/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows and Sarvam payloads are untyped (stale generated types), same choice as utils/voice-helper.ts and lib/automation/test-mode.ts. */
/**
 * Who may touch the Sarvam engine.
 *
 * The switch is super-admin only for now, and that is enforced in TWO places on purpose:
 *
 *   - in the panel, so nobody else sees a control they cannot use;
 *   - in every Sarvam route, because a hidden control is not a permission. The settings route it
 *     hangs off has no field-level authorisation at all — any signed-in account can POST any field
 *     for its own profile — so the guard has to live server-side or the restriction is cosmetic.
 *
 * The `rchopra489@gmail.com` fallback is the convention the rest of the repo already uses for
 * platform-level screens (`app/dashboard/gbp-audit/page.tsx`, `app/dashboard/ai-call-demo/page.tsx`).
 */

import { NextResponse } from 'next/server';
import { requireUser, serviceAdmin, type RouteUser } from '@/utils/route-auth';

export const PLATFORM_OWNER_EMAIL = 'rchopra489@gmail.com';

export interface PlatformAdminContext {
  caller: RouteUser;
  admin: ReturnType<typeof serviceAdmin>;
  /** The caller's own profile row, for scope 403 vs 401 decisions. */
  profile: { id: string; role: string | null; email: string | null; business_info: unknown } | null;
}

export type GuardResult =
  | { ok: true; ctx: PlatformAdminContext }
  | { ok: false; response: NextResponse };

/**
 * Resolve the caller and require platform-admin rights.
 *
 * Returns a ready-to-return response on failure so each route stays a few lines long.
 */
export async function requirePlatformAdmin(req: Request): Promise<GuardResult> {
  const caller = await requireUser(req);
  if (!caller) {
    return { ok: false, response: NextResponse.json({ error: 'Unauthorized' }, { status: 401 }) };
  }

  const admin = serviceAdmin();
  let profile: PlatformAdminContext['profile'] = null;
  try {
    const { data } = await admin
      .from('profiles')
      .select('id, role, email, business_info')
      .eq('id', caller.id)
      .maybeSingle();
    profile = (data as any) || null;
  } catch {
    profile = null;
  }

  const role = String(profile?.role || '').toLowerCase();
  const email = String(profile?.email || caller.email || '').toLowerCase();
  const allowed = role === 'super_admin' || email === PLATFORM_OWNER_EMAIL;

  if (!allowed) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error:
            'Only a Super Admin can change the voice engine. The Sarvam switch is restricted while it is being evaluated.',
        },
        { status: 403 },
      ),
    };
  }

  return { ok: true, ctx: { caller, admin, profile } };
}

/** Is this caller a platform admin? Used for rendering decisions, never for authorisation. */
export function isPlatformAdminEmail(email: string | null | undefined): boolean {
  return String(email || '').toLowerCase() === PLATFORM_OWNER_EMAIL;
}
