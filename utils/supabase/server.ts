import { createServerClient } from '@supabase/ssr'
import { createClient as createSupabaseClient } from '@supabase/supabase-js'
import { cookies, headers } from 'next/headers'

/**
 * The server Supabase client, for BOTH kinds of caller.
 *
 * ## Why this file is the fix, and not the 97 route files
 *
 * Every API route in this app authenticates through this one function. The web
 * app arrives with a dashboard **cookie**, so the cookie-based client was all
 * that was ever needed. The native Flutter client has no cookie jar — it sends
 * `Authorization: Bearer <supabase access token>` — and until now that token was
 * simply ignored here, so every route that had not been hand-patched answered
 * 401. On the phone that surfaced as "no campaigns", "not connected", or an
 * empty list, because the read had failed rather than returned nothing.
 *
 * Patching 97 route files would have been the wrong fix twice over: it is
 * unmaintainable, and routes that DID accept a Bearer token still read their data
 * through this cookie client, so they authenticated correctly and then returned
 * empty results under RLS. One choke point fixes the identity for every route at
 * once, and the data reads that follow it are then made as the real user.
 *
 * ## What it does
 *
 * When the incoming request carries a Bearer token:
 *
 *  1. the token is attached to every PostgREST/GoTrue call as `Authorization`,
 *     so row-level security applies as that user — no service-role bypass;
 *  2. `auth.getUser()` and `auth.getSession()` are answered from the verified
 *     token, because supabase-js resolves those from the cookie session and would
 *     otherwise report "no user" even though the header is present.
 *
 * With no Bearer header — every browser request — this behaves exactly as before.
 * That is the important property: the web app cannot be affected by this change.
 *
 * ## Why the token is verified with an admin client
 *
 * A Bearer token is attacker-controlled input. It is verified with GoTrue
 * (`auth.getUser(token)`) rather than decoded, so an expired or forged token
 * yields no user and the route answers 401 exactly as it used to. No claim is
 * trusted without verification, and the service-role key is only used to *check*
 * identity, never for the route's own data access.
 */

/** Reads the Bearer token off the incoming request, or '' when absent. */
function bearerFromHeaders(headerStore: { get(name: string): string | null }): string {
  const raw = headerStore.get('authorization') || headerStore.get('Authorization') || ''
  return raw.toLowerCase().startsWith('bearer ') ? raw.slice(7).trim() : ''
}

export async function createClient() {
  const cookieStore = await cookies()
  const headerStore = await headers()
  const bearer = bearerFromHeaders(headerStore)

  const client = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll()
        },
        setAll(cookiesToSet) {
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            )
          } catch {
            // The `setAll` method was called from a Server Component.
            // This can be ignored if you have middleware refreshing
            // user sessions.
          }
        },
      },
      // Applied to every request this client makes, so RLS sees the native
      // caller's own token rather than an anonymous one.
      global: bearer ? { headers: { Authorization: `Bearer ${bearer}` } } : undefined,
    }
  )

  if (!bearer) return client

  // Verify the token before trusting anything about it.
  let verifiedUser: { id: string; email?: string | null } | null = null
  try {
    const verifier = createSupabaseClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      { auth: { persistSession: false, autoRefreshToken: false } }
    )
    const { data, error } = await verifier.auth.getUser(bearer)
    if (!error && data?.user?.id) {
      verifiedUser = { id: data.user.id, email: data.user.email ?? null }
    }
  } catch {
    // A bad token is not an exception here: it simply leaves `verifiedUser` null
    // so the route answers 401 through its existing check.
    verifiedUser = null
  }

  if (!verifiedUser) return client

  // supabase-js reads `getUser()`/`getSession()` from the cookie session, which a
  // native caller does not have. Answer them from the token we just verified, so
  // every route's existing `const { data: { user } } = await supabase.auth
  // .getUser()` keeps working untouched.
  const user = verifiedUser
  const originalGetUser = client.auth.getUser.bind(client.auth)
  const originalGetSession = client.auth.getSession.bind(client.auth)

  client.auth.getUser = (async (jwt?: string) => {
    // An explicit argument means the caller is verifying *someone else's* token
    // (e.g. an admin check); leave that path alone.
    if (jwt) return originalGetUser(jwt)
    return { data: { user }, error: null }
  }) as typeof client.auth.getUser

  client.auth.getSession = (async () => {
    return {
      data: { session: { access_token: bearer, user } },
      error: null,
    }
  }) as typeof client.auth.getSession

  return client
}
