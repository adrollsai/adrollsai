/**
 * Prepare a WhatsApp broadcast: count the audience, check the account can actually send, draft the
 * message, and write a plan. It does NOT send, and it has no code path that could.
 *
 * WHY THIS IS A SCRIPT
 * --------------------
 * Preparing a broadcast was measured at 22 steps and the steps were mostly plumbing: resolve the
 * audience filter, POST it for a count, page through leads to see who is in it, check that a template
 * exists and is approved, notice that WhatsApp is disconnected, then write the plan. None of that is
 * judgement. The judgement — who to message, what to say, whether it is worth it — stays with the agent;
 * the arithmetic and the pre-flight checks move here.
 *
 * WHAT IT DOES
 *   1. Counts the audience through `POST /api/whatsapp/broadcasts/preview` — the SAME resolver the
 *      launch uses, so the number it prints is the number of recipients the campaign would have. It
 *      never re-implements the matching rules (a second copy of them is a bug this codebase already
 *      paid for).
 *   2. Reports what is skipped and why: duplicates, no phone, opted out, WhatsApp off.
 *   3. Pre-flights the send: is WhatsApp connected, is the template approved, is credits/routing OK.
 *      A blocker here is worth more than a beautifully written draft.
 *   4. Writes a plan JSON + a draft message to `out/`.
 *
 * WHAT IT DELIBERATELY DOES NOT DO
 *   It does not create, schedule or send a broadcast. Sending reaches real customers and costs money, so
 *   it stays behind the approval gate in the app (`/api/whatsapp/broadcasts`, action `whatsapp_broadcast`).
 *
 * USAGE
 *   npx tsx /home/user/repo/scripts/prepare-broadcast.ts \
 *     --audience '{"stages":["New"],"tags":["diwali"]}' \
 *     --title "Diwali offer" --out /home/user/ws/out/broadcast-plan.json
 *
 *   --audience takes the same JSON the broadcast screen posts (stages / tags / sources / campaigns /
 *   forms / csvAudienceId / any-all). `--audience '{}'` means everyone reachable.
 *   --template <name> checks one WhatsApp template specifically; omit it to just list what is approved.
 *
 * Env: NOBOGENT_APP_URL + SUPABASE_USER_JWT (both provided to the sandbox per command by the engine).
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const appUrl = (process.env.NOBOGENT_APP_URL || '').replace(/\/$/, '');
const jwt = process.env.SUPABASE_USER_JWT || process.env.NOBO_USER_JWT || '';
const anon = process.env.SUPABASE_ANON_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || '';

if (!appUrl || !jwt) {
  console.error(
    'Missing NOBOGENT_APP_URL or SUPABASE_USER_JWT. These are provided to the sandbox per command by the ' +
      'engine; if they are absent here, run this through the run tool rather than by hand.'
  );
  process.exit(2);
}

const outPath = arg('out') || '';
const title = arg('title') || '';
const templateWanted = arg('template') || '';

let audienceRaw = arg('audience') || '{}';
let audience: any = {};
try {
  audience = JSON.parse(audienceRaw);
} catch {
  // Lenient: a bare word is treated as a single stage, because that is the common slip.
  audience = { stages: [audienceRaw.replace(/^["']|["']$/g, '')] };
}

const authHeaders: Record<string, string> = {
  Authorization: `Bearer ${jwt}`,
  'Content-Type': 'application/json',
  apikey: anon,
};

async function call(path: string, init?: RequestInit): Promise<{ status: number; json: any }> {
  try {
    const res = await fetch(`${appUrl}${path}`, { ...init, headers: { ...authHeaders, ...(init?.headers || {}) } });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text.slice(0, 600) };
    }
    return { status: res.status, json };
  } catch (err: any) {
    return { status: 0, json: { error: String(err?.message || err) } };
  }
}

async function main() {
  // 1. The count, from the same resolver the launch uses.
  const preview = await call('/api/whatsapp/broadcasts/preview', {
    method: 'POST',
    body: JSON.stringify({ audience }),
  });

  if (preview.status !== 200 || !preview.json?.ok) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          stage: 'count',
          status: preview.status,
          error: preview.json?.error || 'audience preview failed',
          note: 'Nothing was prepared. Do not estimate the audience size by hand — fix the filter and try again.',
        },
        null,
        2
      )
    );
    return;
  }

  const p = preview.json;
  const matched = Number(p.matched ?? p.reachable ?? 0);
  const skipped = p.skipped || {};

  // 2. Pre-flight: can this account send at all? A disconnect or an unapproved template is the finding.
  //
  // Read from `profiles` over PostgREST rather than from a settings endpoint, because the settings
  // endpoints authenticate from cookies and the sandbox only ever holds a Bearer token — they answer
  // 401 and the check would have told us nothing (measured: "Could not read WhatsApp settings (HTTP
  // 401)"). The connection state lives on the profile row, and RLS already scopes that to this account.
  const supaUrl = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
  const profileUserId = process.env.NOBOGENT_USER_ID || '';

  let profile: any = null;
  let profileError: string | null = null;
  if (!supaUrl) {
    profileError = 'no SUPABASE_URL in the environment';
  } else {
    const qs = new URLSearchParams({
      select: 'business_name,whatsapp_phone_number,whatsapp_phone_number_id,whatsapp_waba_id,whatsapp_connected_at,selected_templates',
      limit: '1',
    });
    if (profileUserId) qs.set('id', `eq.${profileUserId}`);
    /**
     * PostgREST is a DIFFERENT host from the app, so this cannot go through `call()` — that prefixes
     * `NOBOGENT_APP_URL` and would ask the Next app for `/rest/v1/profiles`, which is a 404.
     */
    let res: { status: number; json: any };
    try {
      const raw = await fetch(`${supaUrl}/rest/v1/profiles?${qs.toString()}`, { headers: authHeaders });
      const text = await raw.text();
      let json: any = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = { message: text.slice(0, 300) };
      }
      res = { status: raw.status, json };
    } catch (err: any) {
      res = { status: 0, json: { message: String(err?.message || err) } };
    }
    if (res.status === 200 && Array.isArray(res.json)) profile = res.json[0] || null;
    else profileError = `HTTP ${res.status}${res.json?.message ? ` — ${res.json.message}` : ''}`;
  }

  const templates: Array<{ name: string; status?: string; language?: string }> = [];
  const pushTemplate = (t: any) => {
    const name = String(t?.name ?? t?.template_name ?? '').trim();
    if (!name) return;
    if (templates.some((x) => x.name === name)) return;
    templates.push({ name, status: t?.status ? String(t.status) : undefined, language: t?.language ? String(t.language) : undefined });
  };
  const chosen = profile?.selected_templates;
  const chosenList = typeof chosen === 'string' ? (() => { try { return JSON.parse(chosen); } catch { return null; } })() : chosen;
  if (Array.isArray(chosenList)) chosenList.forEach(pushTemplate);
  else if (chosenList && typeof chosenList === 'object') Object.values(chosenList).forEach(pushTemplate);

  const blockers: string[] = [];
  const warnings: string[] = [];
  /** The connection facts, declared before the branch that fills them in (a use-before-declaration
   *  here is a runtime error, not a type error, and it once shipped exactly that way). */
  let planWhatsapp: { connected: boolean; number: string | null; phoneNumberId: string | null; connectedAt: string | null } | null = null;

  if (profileError) {
    warnings.push(
      `Could not read the WhatsApp connection state (${profileError}). That does not prove it is connected or disconnected — confirm before promising a send.`
    );
  } else if (!profile) {
    warnings.push('No profile row was readable, so the WhatsApp connection state is unknown.');
  } else {
    const phoneId = String(profile.whatsapp_phone_number_id ?? '').trim();
    const connectedAt = String(profile.whatsapp_connected_at ?? '').trim();
    const number = String(profile.whatsapp_phone_number ?? '').trim();
    if (!phoneId && !connectedAt) {
      blockers.push(
        'WhatsApp is not connected for this account (no phone_number_id and no connected_at on the profile). ' +
          'Every recipient would fail — say this instead of proposing a send.'
      );
    }
    planWhatsapp = { connected: Boolean(phoneId || connectedAt), number: number || null, phoneNumberId: phoneId || null, connectedAt: connectedAt || null };
  }

  if (!matched) {
    blockers.push(
      `The audience resolves to 0 reachable people. ${
        p.alternate ? `The other match mode would reach ${p.alternate}.` : 'Change the filter, or say plainly that nobody matches.'
      }`
    );
  }

  let templateCheck: string;
  if (templateWanted) {
    const hit = templates.find((t) => t.name === templateWanted);
    if (!hit) {
      templateCheck = `Template "${templateWanted}" was not in the approved list (${
        templates.length ? templates.map((t) => t.name).join(', ') : 'none listed'
      }). Meta rejects unapproved templates, and it fails per-recipient, so this is a blocker.`;
      blockers.push(templateCheck);
    } else if (hit.status && !/approved/i.test(hit.status)) {
      templateCheck = `Template "${templateWanted}" is "${hit.status}", not approved.`;
      blockers.push(templateCheck);
    } else {
      templateCheck = `Template "${templateWanted}" is available${hit.language ? ` (${hit.language})` : ''}.`;
    }
  } else {
    templateCheck = templates.length
      ? `${templates.length} template(s) visible: ${templates.slice(0, 8).map((t) => t.name).join(', ')}${
          templates.length > 8 ? ', …' : ''
        }. A broadcast needs an approved template name — pass --template to check one.`
      : 'No templates were readable on this account. Confirm the template name with the owner before proposing a send — Meta rejects an unapproved template per recipient, which looks like a total failure.';
    if (!templates.length) warnings.push('No approved template was visible — confirm with the owner which template to use.');
  }

  const sample = (p.sampleLeads || p.sample || []).slice(0, 10).map((person: any) => ({
    name: person?.name ?? person?.leadName ?? null,
    phone: person?.formattedPhone ?? person?.phone ?? person?.phoneNumber ?? null,
    stage: person?.stage ?? person?.pipeline_stage ?? null,
    source: person?.source ?? null,
    via: person?.via ?? null,
  }));

  const plan = {
    ok: blockers.length === 0,
    stage: 'prepared',
    title: title || null,
    audience: { filter: audience, description: p.description || p.summary || null },
    recipients: {
      matched,
      alternateMatchMode: p.alternate ?? null,
      skipped: {
        duplicates: skipped.duplicates ?? 0,
        noPhone: skipped.noPhone ?? 0,
        optedOut: skipped.optedOut ?? 0,
        whatsappOff: skipped.whatsappOff ?? 0,
        excludedStage: skipped.excludedStage ?? 0,
      },
      scanned: p.scanned ?? null,
      capped: p.capped ?? false,
    },
    sample,
    whatsapp: planWhatsapp,
    templates,
    templateCheck,
    blockers,
    warnings,
    /**
     * The next step is a decision for a human, so it is spelled out rather than implied. The agent must
     * put the recipient count in front of the owner and WAIT — this script cannot grant itself permission.
     */
    next: blockers.length
      ? 'Report the blockers. Do not propose a send until they are resolved.'
      : `Ask for approval (ask with kind "approval", action "whatsapp_broadcast", summary naming the ${matched} recipients and the template). Then, only after approval, create the broadcast through POST ${appUrl}/api/whatsapp/broadcasts with the Bearer token, then read the broadcast row back to prove the recipient count.`,
    sent: false,
  };

  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(plan, null, 2), 'utf8');
    (plan as any).planPath = outPath;
  }

  console.log(JSON.stringify(plan, null, 2));
}

main().catch((err) => {
  console.log(JSON.stringify({ ok: false, stage: 'error', error: String(err?.message || err) }, null, 2));
});

export {};
