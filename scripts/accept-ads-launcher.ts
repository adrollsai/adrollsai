/**
 * ACCEPTANCE TEST — drive the REAL ads launcher against a REAL ad account.
 *
 * Every other ads gate proves a planner or a payload builder in isolation, which is why the
 * launcher could be green while a live launch died on `optimization_goal: QUALITY_LEAD`
 * (1815169) and while "higher intent" was never applied to the form. This one launches.
 *
 * It is deliberately NOT in the gate suite, because it writes to Meta.
 *
 * What it does, in order:
 *   1. resolves the real launch context for one account (token, ad account, Page),
 *   2. launches the "High-intent leads" instant-form campaign — the exact path that failed —
 *      with `startPaused: true`, so nothing spends while it runs,
 *   3. asks Meta what actually got created: the campaign's status, the ad set's
 *      `optimization_goal`, and the lead form's `is_optimized_for_quality`,
 *   4. archives the campaign so the account is left as it was found.
 *
 *   npm run accept:ads-launcher -- --account "Nobogent"
 *
 * Exits non-zero on the first thing that does not match, so it can be run before a release.
 */
import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
import { createClient } from '@supabase/supabase-js';

const GRAPH = 'https://graph.facebook.com/v20.0';

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}`); }
  else { fail++; console.log(`FAIL  ${name}${detail ? `  — ${detail}` : ''}`); }
};
const head = (t: string) => console.log(`\n── ${t} ${'─'.repeat(Math.max(0, 60 - t.length))}`);

(async () => {
  const argAccount = process.argv.includes('--account')
    ? process.argv[process.argv.indexOf('--account') + 1]
    : 'Nobogent';

  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false },
  });

  const { data: profile } = await sb
    .from('profiles')
    .select('id, business_name, ad_account_id, selected_page_id')
    .ilike('business_name', `%${argAccount}%`)
    .not('ad_account_id', 'is', null)
    .not('selected_page_id', 'is', null)
    .limit(1)
    .maybeSingle();

  if (!profile) {
    console.error(`No account matching "${argAccount}" with both an ad account and a Page.`);
    process.exit(1);
  }
  const userId = String(profile.id);
  console.log(`account: ${profile.business_name} (${profile.ad_account_id}, page ${profile.selected_page_id})`);

  head('1. Resolve the real launch context');
  const { resolveLaunchContext, launchCampaignAsAgent } = await import('../lib/ads/launch-service');
  const ctx = await resolveLaunchContext(sb, userId);
  if (!ctx.ok || !ctx.ctx) {
    check('the launch context resolves', false, String(ctx.error || ctx.missing?.join('; ') || ''));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(1);
  }
  const context = ctx.ctx;
  check('the launch context resolves', true, `${context.adAccountId} in ${context.currency}, page ${context.pageId}`);

  head('2. A creative to launch with');
  // The business's own logo is a real, hosted image and is always present for an account that
  // can launch — better than depending on the asset library having something square.
  const { data: assets } = await sb
    .from('assets')
    .select('url, file_url, asset_url')
    .eq('user_id', userId)
    .limit(20);
  const fromAssets = (assets ?? [])
    .map((a: any) => a.url || a.file_url || a.asset_url)
    .find((u: string) => typeof u === 'string' && /^https?:\/\//.test(u) && /\.(png|jpe?g|webp)/i.test(u));
  const imageUrl = fromAssets || context.logoUrl || undefined;
  check('an image was found to advertise', !!imageUrl, String(imageUrl || '').slice(0, 70));
  if (!imageUrl) {
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(1);
  }

  head('3. LAUNCH — the exact path that failed, paused so nothing spends');
  const request = {
    campaignName: `Nobogent launcher acceptance ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    campaignType: 'instant_form' as const,
    campaignGoal: 'quality_leads',
    dailyBudget: Number(process.env.ACCEPT_DAILY_BUDGET || 100),
    locations: [{ key: 'IN', name: 'India', type: 'country', countryCode: 'IN' }] as any,
    gender: 'all',
    ageMin: 25,
    ageMax: 55,
    creativeUrls: [imageUrl],
    leadFormFields: ['FULL_NAME', 'PHONE', 'CITY'],
    adCopy: {
      headline: 'Acceptance test — not a real campaign',
      primary_text: 'Created by accept:ads-launcher to prove the pipeline runs. Archived immediately.',
      description: 'Acceptance test',
    },
    startPaused: true,
  };

  let outcome: any;
  try {
    outcome = await launchCampaignAsAgent(sb, userId, request as any);
  } catch (e: any) {
    check('the launcher did not throw', false, String(e?.message || e).slice(0, 300));
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(1);
  }
  check('the launcher did not throw', true);
  check('it reported success', outcome?.ok === true, String(outcome?.error || outcome?.message || '').slice(0, 220));

  const campaignId = outcome?.campaignId;
  check('a campaign id came back', !!campaignId, String(campaignId || '(none)'));

  if (!outcome?.ok || !campaignId) {
    console.log(`\n${pass} passed, ${fail} failed — nothing was created, nothing to clean up.`);
    process.exit(1);
  }

  head('4. What Meta actually created');
  const camp: any = await (await fetch(
    `${GRAPH}/${campaignId}?fields=id,name,status,effective_status,objective&access_token=${context.token}`,
  )).json();
  check('Meta has the campaign', !camp?.error, String(camp?.error?.message || camp?.name || ''));

  // PAUSED proves startPaused was honoured — a live campaign here would mean we just spent money.
  check(
    'the campaign is PAUSED, not spending (startPaused honoured)',
    String(camp?.status || '').toUpperCase() === 'PAUSED',
    `status=${camp?.status}`,
  );
  check('the objective is a lead campaign', String(camp?.objective || '').includes('LEADS'), String(camp?.objective));

  const sets: any = await (await fetch(
    `${GRAPH}/${campaignId}/adsets?fields=id,name,status,optimization_goal,destination_type,promoted_object&access_token=${context.token}`,
  )).json();
  const adSet = (sets?.data ?? [])[0];
  check('an ad set was created', !!adSet, String(adSet?.name || sets?.error?.message || ''));
  check(
    'the ad set optimises for LEAD_GENERATION, never QUALITY_LEAD',
    String(adSet?.optimization_goal || '').toUpperCase() === 'LEAD_GENERATION',
    String(adSet?.optimization_goal || adSet?.optimization_goal),
  );
  check('the ad set is paused too', String(adSet?.status || '').toUpperCase() === 'PAUSED', String(adSet?.status));

  // The creative points at a form; read that form's intent flag. `lead_gen_form_id` is not a
  // field on the creative edge — it lives inside object_story_spec.link_data.call_to_action.value,
  // so the creative is fetched and the id dug out of the story spec.
  const ads: any = await (await fetch(
    `${GRAPH}/${campaignId}/ads?fields=id,name,status,creative{id}&access_token=${context.token}`,
  )).json();
  const ad = (ads?.data ?? [])[0];
  check('an ad was created', !!ad, String(ad?.name || ads?.error?.message || ''));
  check('the ad is paused like the rest', String(ad?.status || '').toUpperCase() === 'PAUSED', String(ad?.status));

  let formId: string | undefined;
  if (ad?.creative?.id) {
    const creative: any = await (await fetch(
      `${GRAPH}/${ad.creative.id}?fields=object_story_spec&access_token=${context.token}`,
    )).json();
    formId = creative?.object_story_spec?.link_data?.call_to_action?.value?.lead_gen_form_id;
    check('the ad carries a lead form id', !!formId, String(formId || creative?.error?.message || '(none)'));
  }

  if (formId) {
    const form: any = await (await fetch(
      `${GRAPH}/${formId}?fields=name,status,is_optimized_for_quality&access_token=${context.token}`,
    )).json();
    check(
      'THE FORM IS ACTUALLY HIGHER INTENT',
      form?.is_optimized_for_quality === true,
      `"${String(form?.name).slice(0, 44)}" is_optimized_for_quality=${JSON.stringify(form?.is_optimized_for_quality)}`,
    );
  }

  head('5. Leave the account as it was found');
  const arch = await fetch(`${GRAPH}/${campaignId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'ARCHIVED', access_token: context.token }),
  });
  check('the test campaign is archived', arch.ok, arch.ok ? campaignId : 'archive failed');

  if (formId) {
    // The form is a real object on the Page; archive it so the picker does not fill with tests.
    const formArch = await fetch(`${GRAPH}/${formId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'ARCHIVED', access_token: context.token }),
    });
    console.log(`      (form ${formId} archive: ${formArch.ok ? 'requested' : 'refused'})`);
  }

  console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
})().catch((e) => {
  console.error('acceptance run crashed:', e?.message || e);
  process.exit(1);
});
