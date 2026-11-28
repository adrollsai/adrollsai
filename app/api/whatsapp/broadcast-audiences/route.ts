/**
 * GET /api/whatsapp/broadcast-audiences — everything the audience builder can pick from, with counts.
 *
 * WHY A NEW ENDPOINT
 * The composer was reading `/api/crm/audiences/metadata`, which was written for the CRM filter and
 * mixes five different things in one flat list: Meta ad names, instant-form names, lead sources, CSV
 * lists and pipeline stages. An owner looking for "the leads from my Diwali campaign" was shown 51
 * entries of which some were campaigns, some were the ADS inside them, and some were the FORMS the
 * leads were captured on — with no way to tell which was which.
 *
 * So the catalogue is grouped the way a person thinks about their own marketing:
 *
 *   campaigns     the Meta campaign the lead came from, with how many leads it brought
 *   leadFormAds   the ads that use an instant form, named as "campaign → form", kept separate
 *   leadForms     the instant forms themselves, because that is what "the leads from my form" means
 *   savedAudiences  audience groups the owner already built
 *   lists         imported CSV lists
 *   sources       where the lead came from (Facebook Ads, portal, inbound call, …)
 *   stages        the account's REAL pipeline stages, never a hardcoded list
 *   projects      the catalogue items a lead is interested in
 *
 * Every option carries `leads` and `reachable`. `reachable` is the number that can actually be
 * messaged (a usable number, not opted out, WhatsApp not switched off) — the figure the owner needs,
 * because "28 leads" that yield 0 messages is how a campaign gets created and delivers nothing.
 *
 * `?q=` adds a live search over the account's people, so a single contact can be added by name or
 * number instead of being fished out of a segment.
 */
import { NextResponse } from 'next/server';
import { createClient } from '@/utils/supabase/server';
import { createClient as createAdminClient } from '@supabase/supabase-js';
import { campaignNameOf, customFieldsOf, groupsOf } from '@/lib/audiences/filters';
import { normaliseWhatsAppPhone } from '@/lib/whatsapp/audience';
import { readForms } from '@/lib/forms/lead-forms';
import { scanAll } from '@/lib/supabase/paged';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function admin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return createAdminClient(url, key, { auth: { persistSession: false } });
}

/** Is this lead somebody we could actually message? The one definition used by the counts. */
function reachableLead(lead: any): boolean {
  if (lead?.opted_out === true) return false;
  if (lead?.whatsapp_enabled === false) return false;
  const fields = customFieldsOf(lead);
  return Boolean(normaliseWhatsAppPhone(lead?.phone ?? fields?.whatsapp_number ?? fields?.phone_number));
}

const bump = (map: Map<string, { leads: number; reachable: number }>, key: string, reachable: boolean) => {
  const name = String(key ?? '').trim();
  if (!name) return;
  const entry = map.get(name) ?? { leads: 0, reachable: 0 };
  entry.leads += 1;
  if (reachable) entry.reachable += 1;
  map.set(name, entry);
};

const toList = (map: Map<string, { leads: number; reachable: number }>) =>
  [...map.entries()]
    .map(([name, counts]) => ({ name, ...counts }))
    .sort((a, b) => b.leads - a.leads || a.name.localeCompare(b.name));

export async function GET(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const db = admin();
  if (!db) return NextResponse.json({ error: 'Not configured' }, { status: 500 });

  const url = new URL(req.url);
  const impersonate = url.searchParams.get('impersonate');
  const query = String(url.searchParams.get('q') ?? '').trim();

  let userId = user.id;
  if (impersonate && impersonate !== 'null' && impersonate !== 'undefined' && impersonate !== user.id) {
    const { canActForUser } = await import('@/utils/route-auth');
    if (!(await canActForUser(user.id, impersonate))) {
      return NextResponse.json({ error: 'Forbidden: you cannot view this account.' }, { status: 403 });
    }
    userId = impersonate;
  }

  // ── a live person search, for "add this one person" ───────────────────────────────────────────
  if (query) {
    const digits = query.replace(/\D/g, '');
    const scan = await scanAll<any>(
      () => {
        let builder = db
          .from('leads')
          .select('id, name, phone, email, source, ad_name, form_name, pipeline_stage, custom_fields, whatsapp_enabled, opted_out, created_at')
          .eq('user_id', userId);
        if (digits.length >= 3) builder = builder.ilike('phone', `%${digits.slice(-10)}%`);
        else builder = builder.or(`name.ilike.%${query}%,email.ilike.%${query}%`);
        return builder.order('created_at', { ascending: false });
      },
      { cap: 200 },
    );
    const people = scan.rows.map((lead: any) => {
      const fields = customFieldsOf(lead);
      const phone = normaliseWhatsAppPhone(lead.phone ?? fields?.whatsapp_number);
      return {
        id: String(lead.id),
        name: String(lead.name ?? '').trim() || 'Unnamed contact',
        phone,
        rawPhone: String(lead.phone ?? ''),
        email: String(lead.email ?? ''),
        source: String(lead.source ?? ''),
        campaign: String(campaignNameOf(lead) ?? ''),
        stage: String(lead.pipeline_stage ?? ''),
        reachable: Boolean(phone) && lead.opted_out !== true && lead.whatsapp_enabled !== false,
        why: !phone
          ? 'no usable phone number'
          : lead.opted_out === true
            ? 'opted out'
            : lead.whatsapp_enabled === false
              ? 'WhatsApp switched off'
              : '',
      };
    });
    return NextResponse.json({ ok: true, query, results: people, scanned: scan.scanned });
  }

  const [leadScan, profileRow, groupRows, propertyRows] = await Promise.all([
    scanAll<any>(
      () =>
        db
          .from('leads')
          .select('id, name, phone, ad_name, form_name, source, csv_audience, pipeline_stage, status, property_id, custom_fields, whatsapp_enabled, opted_out')
          .eq('user_id', userId),
      { cap: 60_000 },
    ),
    db.from('profiles').select('business_info').eq('id', userId).maybeSingle(),
    db.from('automations').select('id, title, description, stats').eq('user_id', userId).ilike('title', 'Audience-Group:%'),
    db.from('properties').select('id, title').eq('user_id', userId).order('title', { ascending: true }),
  ]);

  const leads = leadScan.rows ?? [];
  const campaigns = new Map<string, { leads: number; reachable: number }>();
  const leadFormAds = new Map<string, { leads: number; reachable: number; form: string; campaign: string }>();
  const forms = new Map<string, { leads: number; reachable: number }>();
  const sources = new Map<string, { leads: number; reachable: number }>();
  const stages = new Map<string, { leads: number; reachable: number }>();
  const lists = new Map<string, { leads: number; reachable: number }>();
  const properties = new Map<string, { leads: number; reachable: number }>();
  const savedGroups = new Map<string, { leads: number; reachable: number }>();

  let reachableTotal = 0;

  for (const lead of leads) {
    const reachable = reachableLead(lead);
    if (reachable) reachableTotal++;

    const campaign = campaignNameOf(lead);
    const form = String(lead.form_name ?? '').trim();

    /**
     * CAMPAIGN OR LEAD-FORM AD? The distinction the owner asked for.
     *
     * A lead captured by an instant form carries `form_name`; a lead that clicked through to a page
     * carries only the campaign. So an attribution that has forms under it is shown as a lead-form
     * ad pair ("campaign → form"), and one that does not is a plain campaign. The identifier stored
     * is still the campaign name, which is what the matcher reads — the grouping is for the human.
     */
    if (campaign) {
      const name = String(campaign).trim();
      if (form) {
        const key = `${name} → ${form}`;
        const entry = leadFormAds.get(key) ?? { leads: 0, reachable: 0, form, campaign: name };
        entry.leads += 1;
        if (reachable) entry.reachable += 1;
        leadFormAds.set(key, entry);
      } else {
        bump(campaigns, name, reachable);
      }
    }
    if (form) bump(forms, form, reachable);
    if (lead.source) bump(sources, String(lead.source), reachable);
    const stage = String(lead.pipeline_stage || lead.status || '').trim();
    if (stage) bump(stages, stage, reachable);
    if (lead.property_id) bump(properties, String(lead.property_id), reachable);
    for (const part of String(lead.csv_audience ?? '').split(',')) bump(lists, part, reachable);
    for (const group of groupsOf(lead)) bump(savedGroups, group, reachable);
  }

  const leadForms = readForms((profileRow as any)?.data?.business_info);

  return NextResponse.json({
    ok: true,
    userId,
    totals: {
      leads: leads.length,
      reachable: reachableTotal,
      /** Read ceiling reached: the counts below are a floor, not the total. */
      capped: leadScan.capped,
    },
    campaigns: toList(campaigns).map((entry) => ({ ...entry, kind: 'campaign' as const })),
    leadFormAds: [...leadFormAds.entries()]
      .map(([name, entry]) => ({ name, ...entry, kind: 'campaign' as const }))
      .sort((a, b) => b.leads - a.leads),
    leadForms: toList(forms).map((entry) => ({ ...entry, kind: 'form' as const })),
    sources: toList(sources).map((entry) => ({ ...entry, kind: 'source' as const })),
    stages: toList(stages).map((entry) => ({ ...entry, kind: 'stage' as const })),
    lists: toList(lists).map((entry) => ({ ...entry, kind: 'csv' as const })),
    savedAudiences: toList(savedGroups).map((entry) => ({ ...entry, kind: 'group' as const })),
    projects: toList(
      new Map(
        (propertyRows.data ?? [])
          .map((property: any) => [String(property.id), { leads: 0, reachable: 0 }] as const)
          .map(([id, counts]) => [id, { ...counts, ...(properties.get(id) ?? {}) }] as const),
      ),
    ).map((entry) => ({
      ...entry,
      name: (propertyRows.data ?? []).find((property: any) => String(property.id) === entry.name)?.title || entry.name,
      propertyId: entry.name,
      kind: 'property' as const,
    })),
    registrationForms: leadForms.map((form) => ({ id: form.id, slug: form.slug, title: form.title, kind: 'csv' as const })),
    audienceGroups: (groupRows.data ?? []).map((row: any) => {
      const [description, stats] = [row.description, row.stats].map((value) => {
        try {
          return typeof value === 'string' ? JSON.parse(value || '{}') : value || {};
        } catch {
          return {};
        }
      });
      return {
        id: row.id,
        name: String(row.title ?? '').replace(/^Audience-Group:\s*/i, '').trim(),
        leadCount: stats?.lead_count ?? description?.leadCount ?? 0,
        kind: 'group' as const,
      };
    }),
  });
}
