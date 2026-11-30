/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows from untyped tables; the repo's other verify scripts make the same choice. */
/**
 * WHAT HAPPENS WHEN AN INBOUND CALL ARRIVES AND NO AI LINE IS FREE?
 *
 * The owner's requirement, in their words: if every AI calling channel is busy when somebody's
 * phone forwards a call to our inbound number, the lead must still be saved even with no name
 * (the number is the name), a WhatsApp template must go out saying we will get back shortly with
 * the same three buttons every other message carries, and the AI must call them back once a line
 * frees up, opening with "you called us".
 *
 * Two failure modes this file exists to prevent, both of which were real:
 *
 *   1. `created_at` was never set on an inbound lead and the column has no usable default, so the
 *      cadence engine saw `new Date(null)`, compared an Invalid Date against `now` (always false),
 *      and never dialled. Every historical "Inbound Call (Vobiz)" lead has a null timestamp.
 *   2. The older concurrency path queued a lead as `voice_call_status = 'queued'`, which NO query
 *      in the product reads. A call queued that way is never placed again.
 *
 * So the assertions below are mostly about ONE thing: is the callback we just scheduled actually
 * reachable by the dispatcher? That is checked against the RPC's own SQL, read off disk, rather
 * than against a constant this file also defines — otherwise the test would agree with the bug.
 *
 *   npm run verify:inbound-overflow                        # pure layer only
 *   npm run verify:inbound-overflow -- --base=http://localhost:3124   # + the live answer route
 */
import fs from 'node:fs';
import { createClient } from '@supabase/supabase-js';

import {
  DEFAULT_INBOUND_FALLBACK_TEMPLATE,
  INBOUND_FRESH_STAGES,
  INBOUND_QUEUE_STATUS,
  assessInboundCapacity,
  inboundBusySpeech,
  inboundBusyXml,
  inboundCallbackOpening,
  inboundFallbackBody,
  phoneKey,
  speakLanguageCode,
} from '../lib/inbound/overflow';
import { WHATSAPP_MENU_IDS, buildWhatsAppMenu } from '../lib/automation/whatsapp-button-menu';
import {
  INBOUND_LANGUAGES,
  buildReceptionistPrompt,
  defaultReceptionist,
  saveReceptionist,
} from '../lib/inbound/receptionist';

function env(name: string): string {
  const raw = fs.readFileSync('.env.local', 'utf8');
  const m = raw.match(new RegExp('^' + name + '=(.*)$', 'm'));
  if (!m) throw new Error(`missing ${name}`);
  return m[1].trim().replace(/^["']|["']$/g, '');
}
const arg = (name: string, fallback = '') => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const BASE = arg('base', '');
const OWNER = 'bc63c065-9bcc-4793-bedc-f0960406425b';
const PROBE_CALLER = '+919999922222';
const DID = arg('did', '+917965480715');

let pass = 0;
let fail = 0;
let skip = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (ok) {
    pass++;
    console.log(`  ok   ${name}`);
  } else {
    fail++;
    const text = detail === undefined ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail);
    console.log(`  FAIL ${name}${text ? `  — ${String(text).slice(0, 320)}` : ''}`);
  }
};
const skipped = (name: string, why: string) => {
  skip++;
  console.log(`  skip ${name}  — ${why}`);
};

async function main() {
  // ---------------------------------------------------------------- 1. contract
  console.log('\n▸ the queued callback must be reachable by the dispatcher');
  /**
   * Read the RPC's own WHERE clause off disk — from the NEWEST migration that defines it, not a
   * constant this file also declares. Otherwise the test would agree with the bug.
   */
  const migrationDir = 'supabase/migrations';
  const defining = fs
    .readdirSync(migrationDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .filter((f) => /create or replace function public\.call_cadence_candidates/i.test(fs.readFileSync(`${migrationDir}/${f}`, 'utf8')));
  const sqlPath = defining.length ? `${migrationDir}/${defining[defining.length - 1]}` : '';
  check('the candidates RPC definition can be found to test against', !!sqlPath, defining.join(', '));
  const sql = sqlPath ? fs.readFileSync(sqlPath, 'utf8') : '';

  // The filter moved from a whitelist of statuses to "anything except a call in flight".
  const excludesCallingOnly = /coalesce\(\s*l\.voice_call_status[^)]*\)\s*<>\s*'calling'/i.test(sql);
  const statusWhitelist = (sql.match(/coalesce\(\s*l\.voice_call_status[^)]*\)\s+in\s*\(([^)]*)\)/i) || [])[1] || '';
  // Widen to string on purpose: these comparisons must survive somebody changing the constant
  // to a value the RPC would ignore, which is exactly the regression being guarded against.
  const queueStatus: string = INBOUND_QUEUE_STATUS
  check(
    `the status we write ('${INBOUND_QUEUE_STATUS}') passes the candidates RPC`,
    excludesCallingOnly ? queueStatus !== 'calling' : statusWhitelist.includes(`'${INBOUND_QUEUE_STATUS}'`),
    excludesCallingOnly ? 'the RPC now excludes only a call in flight' : statusWhitelist || 'could not locate the status filter',
  );
  check(
    'and it is NOT the dead \'queued\' state nothing reads',
    queueStatus !== 'queued',
    'queued is written by the old concurrency path and returned by no query',
  );

  // Fresh stages are per-tenant (tenant_automations.call_fresh_stages). The column and its
  // default live in an earlier migration than the newest RPC definition, so search all of them.
  const corpus = fs
    .readdirSync(migrationDir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => fs.readFileSync(`${migrationDir}/${f}`, 'utf8'))
    .filter((s) => /call_fresh_stages|call_cadence_candidates/i.test(s))
    .join('\n');
  const stageDefault = (corpus.match(/call_fresh_stages text\[\][\s\S]{0,120}?default array\[([^\]]*)\]/i) || [])[1]
    || (corpus.match(/pipeline_stage[^)]*\)\s+in\s*\(([^)]*)\)/i) || [])[1]
    || '';
  check(
    'every stage we keep the lead in is a fresh stage by default',
    INBOUND_FRESH_STAGES.every((s) => stageDefault.includes(`'${s}'`)),
    `${INBOUND_FRESH_STAGES.join(', ')} vs ${stageDefault || '(not found)'}`,
  );

  /**
   * THE OPT-OUT CAST — this one took the whole dispatcher down in production.
   *
   * `(custom_fields->>'opt_out')::boolean` throws 22P02 the moment one lead carries a human
   * sentence in that field ("Requested number removal from call list"), and because the error is
   * raised while evaluating a WHERE clause, EVERY tenant's queue fails, not just that lead's.
   * Measured on production: the RPC returned HTTP 400 for every call. Two real leads carry such
   * a value. A queued callback is only reachable if this query actually runs.
   */
  const safeCast = /opt_out_flag\s*\(/i.test(sql) || /try_boolean\s*\(/i.test(sql);
  check(
    'the opt-out test cannot throw on a free-text value',
    safeCast,
    sql ? 'still casts (custom_fields->>\'opt_out\')::boolean directly' : 'no SQL found',
  );

  // ---------------------------------------------------------------- 2. the caller is told, in their language
  console.log('\n▸ the caller is spoken to, not left on a dead line');
  const busyXml = inboundBusyXml({ businessName: 'Blue Square Infra', language: 'hinglish' });
  check('the overflow answer speaks', /<Speak\b/.test(busyXml), busyXml.slice(0, 160));
  check('and then hangs up', /<Hangup\s*\/>/.test(busyXml));
  check(
    'it does NOT open a media stream we cannot serve',
    !/<Stream\b/.test(busyXml),
    'a stream with no free session is the silence this flow replaces',
  );
  check(
    'the spoken language is the line\'s own, not Vobiz\'s en-US default',
    /language="hi-IN"/.test(busyXml),
    (busyXml.match(/language="([^"]+)"/) || [])[1],
  );
  check(
    'ampersands in the copy cannot break the XML',
    (() => {
      const xml = inboundBusyXml({ businessName: 'J&K Properties <Mohali>', language: 'hinglish' });
      return !/&(?!amp;|lt;|gt;|quot;|#)/.test(xml.replace(/\?>/, '')) && /&amp;/.test(xml);
    })(),
    'an unescaped & makes the document unparseable and the caller hears nothing',
  );

  const hinglish = inboundBusySpeech({ businessName: 'Blue Square Infra', language: 'hinglish' });
  const english = inboundBusySpeech({ businessName: 'Blue Square Infra', language: 'english' });
  const punjabi = inboundBusySpeech({ businessName: 'Blue Square Infra', language: 'punjabi' });
  check('the apology names the business', hinglish.includes('Blue Square Infra'));
  check('and promises the callback', /call back|call karenge/i.test(hinglish), hinglish.slice(0, 80));
  check('each language gets its own copy', new Set([hinglish, english, punjabi]).size === 3);
  check(
    'every configured language has a speech and a speak code',
    INBOUND_LANGUAGES.every(
      (l) => inboundBusySpeech({ businessName: 'X', language: l }).length > 40 && speakLanguageCode(l) !== 'hi-IN'
        ? true
        : l === 'hindi' || l === 'hinglish'
          ? speakLanguageCode(l) === 'hi-IN'
          : /-IN$/.test(speakLanguageCode(l)),
    ),
    INBOUND_LANGUAGES.map((l) => `${l}:${speakLanguageCode(l)}`).join(' '),
  );
  check('an unknown language falls back to the platform default', speakLanguageCode('klingon') === 'hi-IN');

  // ---------------------------------------------------------------- 3. the callback says "you called us"
  console.log('\n▸ the callback must not read like the outbound script');
  for (const language of INBOUND_LANGUAGES) {
    const opening = inboundCallbackOpening({ businessName: 'Blue Square Infra', language });
    check(
      `[${language}] opens with the fact that THEY called`,
      /call(ed)?|call kiya|call kiti|call ches|call pann|call kel|call karyo|call korech|call maadid/i.test(opening),
      opening.slice(0, 90),
    );
    check(
      `[${language}] and never mentions an advertisement or a form`,
      !/facebook|instagram|enquir|advert|enquiry ki thi/i.test(opening),
      opening.slice(0, 90),
    );
  }

  // the campaign the bridge reads its greeting from
  const receptionist = defaultReceptionist({ businessName: 'Blue Square Infra', industry: 'real_estate' });
  const prompt = buildReceptionistPrompt({
    config: { ...receptionist, language: 'hinglish' },
    businessName: 'Blue Square Infra',
    industry: 'real_estate',
  });
  check(
    'the receptionist prompt tells the model to follow the caller\'s language',
    /switch/i.test(prompt) && /last sentence/i.test(prompt),
    'a prompt that only names one language is how an inbound caller gets answered in the wrong one',
  );
  check(
    'and lists the languages it may switch into',
    ['Hindi', 'Punjabi', 'English', 'Tamil'].every((l) => prompt.includes(l)),
    prompt.match(/Supported:[^\n]*/)?.[0]?.slice(0, 120),
  );

  // ---------------------------------------------------------------- 4. the WhatsApp fallback
  console.log('\n▸ the WhatsApp fallback carries the same three buttons as every other message');
  const menu = buildWhatsAppMenu({ industryLabel: 'View Properties' });
  check('exactly three buttons', menu.buttons.length === 3, menu.buttons.map((b) => b.title).join(' | '));
  check(
    'with the ids the webhook keys on, in order',
    menu.buttons.map((b) => b.id).join(',') === WHATSAPP_MENU_IDS.join(','),
    menu.buttons.map((b) => b.id).join(','),
  );
  check(
    'an owner cannot shrink the menu by configuring one button',
    buildWhatsAppMenu({ ownerButtons: [{ text: 'View Courses' }] }).buttons.length === 3,
    'the reported production bug: a one-entry config sent a one-button message',
  );
  const fallbackEn = inboundFallbackBody({ businessName: 'Blue Square Infra', industry: 'real_estate', language: 'english' });
  const fallbackHi = inboundFallbackBody({ businessName: 'Blue Square Infra', industry: 'real_estate', language: 'hinglish' });
  check('the copy says the call was missed', /missed your call/i.test(fallbackEn), fallbackEn);
  check('and promises a callback', /call you back/i.test(fallbackEn), fallbackEn);
  check('and points at the catalogue', /listings/i.test(fallbackEn), fallbackEn);
  check('the Hinglish variant says the same in the caller\'s words', /call aayi thi/i.test(fallbackHi) && /call back/i.test(fallbackHi), fallbackHi);
  check(
    'a phone number stored as a name is never greeted as a person',
    !inboundFallbackBody({ businessName: 'X', language: 'english', leadName: '+919876543210' }).includes('+91'),
    'the lead is named after its number, so this path is the common one',
  );
  check(
    'and the default template is a real, approved one',
    DEFAULT_INBOUND_FALLBACK_TEMPLATE === 'lead_welcome_options',
    'lead_welcome_options is APPROVED on WABA 1961706644524866 with View Properties / Connect with Expert / Book an appointment',
  );

  // ---------------------------------------------------------------- 5. numbers
  console.log('\n▸ the same caller is one lead, however the carrier writes the number');
  check('+91 99999 22222 and 099999 22222 are the same person', phoneKey('+91 99999 22222') === phoneKey('099999 22222'), phoneKey('099999 22222'));
  check('and so is the bare subscriber number', phoneKey('9999922222') === phoneKey('+919999922222'));
  check('an empty caller number is not a lead', phoneKey('') === '');

  // ---------------------------------------------------------------- 6. live
  if (!BASE) {
    skipped('the live answer route', 'pass --base=http://localhost:PORT to exercise the webhook');
  } else {
    const admin = createClient(env('NEXT_PUBLIC_SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { persistSession: false },
    });

    const { data: before } = await admin.from('profiles').select('business_info').eq('id', OWNER).maybeSingle();
    const originalInfo = (before as any)?.business_info ?? null;
    const saturated: string[] = [];
    let callbackCampaignId: string | null = null;

    try {
      /**
       * Claim the DID first, so the call takes the REAL path (dialled number -> business ->
       * receptionist config) rather than the legacy "whichever super-admin is first" fallback
       * in the answer route. The overflow behaviour has to hold on the path a customer uses.
       */
      console.log('\n▸ every line busy: the call arrives anyway');
      const baseConfig = defaultReceptionist({
        businessName: 'Blue Square Infra',
        industry: 'real_estate',
        language: 'hinglish',
      });
      await saveReceptionist(admin, OWNER, {
        ...baseConfig,
        did: DID,
        language: 'hinglish',
        greeting: 'Namaste, Blue Square Infra se baat kar rahe hain.',
      });

      // The gate counts leads in 'calling', exactly as the dialler does, so saturate it that way.
      const { data: profile } = await admin
        .from('profiles')
        .select('voice_concurrency_limit, voice_vobiz_number')
        .eq('id', OWNER)
        .maybeSingle();
      const capacity = Number((profile as any)?.voice_concurrency_limit) || 3;

      for (let i = 0; i < capacity; i++) {
        const { data: row } = await admin
          .from('leads')
          .insert({
            user_id: OWNER,
            name: `verify-overflow-busy-${i}`,
            phone: `+9199999000${String(i).padStart(2, '0')}`,
            source: 'verify-inbound-overflow',
            pipeline_stage: 'New Lead',
            created_at: new Date().toISOString(),
            voice_call_status: 'calling',
            voice_call_scheduled_at: new Date().toISOString(),
          })
          .select('id')
          .single();
        if (row?.id) saturated.push(row.id);
      }

      const verdict = await assessInboundCapacity(admin, { userId: OWNER });
      check(
        `the capacity check reports busy at ${verdict.active}/${verdict.capacity} lines`,
        verdict.busy === true,
        verdict.detail,
      );

      const form = new URLSearchParams({
        From: PROBE_CALLER,
        To: DID,
        CallUUID: `verify-overflow-${Date.now().toString(36)}`,
        CallStatus: 'in-progress',
        Direction: 'inbound',
        Event: 'StartApp',
      });
      const res = await fetch(`${BASE}/api/voice/vobiz/xml`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      });
      const xml = await res.text();
      console.log('   answer XML:', xml.replace(/\s+/g, ' ').slice(0, 300));

      check('the answer webhook accepts the call', res.ok, res.status);
      check('the caller is spoken to instead of being left silent', /<Speak\b/.test(xml), xml.slice(0, 200));
      check('and released', /<Hangup\s*\/>/.test(xml));
      check('no stream that nothing can serve', !/<Stream\b/.test(xml), xml.slice(0, 160));

      await new Promise((r) => setTimeout(r, 1500));

      const { data: leads } = await admin
        .from('leads')
        .select('id, user_id, name, phone, source, pipeline_stage, voice_call_status, voice_call_scheduled_at, created_at, voice_campaign_id')
        .eq('user_id', OWNER)
        .eq('phone', PROBE_CALLER)
        .order('created_at', { ascending: false })
        .limit(3);
      const lead = (leads ?? [])[0] as any;
      callbackCampaignId = lead?.voice_campaign_id ?? null;

      check('the unknown caller is now a lead in the CRM', !!lead, leads?.length);
      check('named after the number, because we have nothing else', /9999922222/.test(String(lead?.name || '')), lead?.name);
      check('tagged as an inbound call', /inbound/i.test(String(lead?.source || '')), lead?.source);
      check(
        'with a created_at the cadence engine can do arithmetic on',
        !!lead?.created_at && !Number.isNaN(new Date(lead.created_at).getTime()),
        'a null here is why the old inbound leads were never rung back',
      );
      check(
        `queued in a state the dispatcher reads ('${INBOUND_QUEUE_STATUS}')`,
        lead?.voice_call_status === INBOUND_QUEUE_STATUS,
        lead?.voice_call_status,
      );
      check(
        'with a due time set',
        !!lead?.voice_call_scheduled_at && !Number.isNaN(new Date(lead.voice_call_scheduled_at).getTime()),
        lead?.voice_call_scheduled_at,
      );
      check(
        'and left in a stage the candidates RPC returns',
        INBOUND_FRESH_STAGES.includes(String(lead?.pipeline_stage || '') as any),
        lead?.pipeline_stage,
      );
      check('pointed at a callback campaign so it opens with "you called us"', !!lead?.voice_campaign_id, lead?.voice_campaign_id);

      if (lead?.voice_campaign_id) {
        const { data: camp } = await admin
          .from('voice_campaigns')
          .select('name, audience_filter')
          .eq('id', lead.voice_campaign_id)
          .maybeSingle();
        check(
          'the campaign is marked as a callback, not a receptionist line',
          (camp as any)?.audience_filter?.is_inbound_callback === true,
          JSON.stringify((camp as any)?.audience_filter).slice(0, 200),
        );
        check(
          'and its greeting says they called us',
          /call(ed)?|call aayi|call kiya/i.test(String((camp as any)?.audience_filter?.greeting || '')),
          String((camp as any)?.audience_filter?.greeting || '').slice(0, 120),
        );
      }

      // Does the engine SEE it? This is the whole point of the queue state.
      const { data: candidates, error: candErr } = await admin.rpc('call_cadence_candidates', { p_limit: 2000 });
      if (candErr) {
        check('the candidates RPC answered', false, candErr.message);
      } else {
        const visible = (candidates ?? []).some((c: any) => c.id === lead?.id);
        const hasAutomation = (await admin
          .from('tenant_automations')
          .select('user_id')
          .eq('user_id', OWNER)
          .maybeSingle()).data;
        if (!hasAutomation) {
          skipped(
            'the dispatcher can see the queued lead',
            'this test tenant has no tenant_automations row, so the RPC inner-joins it away — provision one to prove it end to end',
          );
        } else {
          check('the dispatcher can actually see the queued lead', visible, `${(candidates ?? []).length} candidates returned`);
        }
      }

      // The history row has to explain the whole thing to the person who opens the lead.
      const { data: history } = await admin
        .from('lead_history')
        .select('description')
        .eq('lead_id', lead?.id as string)
        .order('created_at', { ascending: false })
        .limit(3);
      const remark = String((history ?? [])[0]?.description || '');
      check('the lead carries a remark explaining the missed call', /inbound call could not be answered/i.test(remark), remark.slice(0, 160));
      check(
        'including whether the WhatsApp and the callback actually happened',
        /WhatsApp/i.test(remark) && /callback/i.test(remark),
        remark.slice(0, 220),
      );

      // ---- force=true must still answer the call (a deliberate test line)
      console.log('\n▸ ?force=true answers even when every line is busy');
      const forced = await fetch(`${BASE}/api/voice/vobiz/xml?force=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ From: '+919999933333', To: DID, CallUUID: `verify-overflow-force-${Date.now().toString(36)}` }).toString(),
      });
      const forcedXml = await forced.text();
      check('the forced call reaches the AI', /<Stream\b[^>]*bidirectional="true"/.test(forcedXml), forcedXml.replace(/\s+/g, ' ').slice(0, 200));
    } finally {
      if (saturated.length) await admin.from('leads').delete().in('id', saturated);
      await admin.from('leads').delete().eq('user_id', OWNER).eq('phone', PROBE_CALLER);
      await admin.from('leads').delete().eq('user_id', OWNER).eq('phone', '+919999933333');
      if (callbackCampaignId) {
        const { data: camp } = await admin.from('voice_campaigns').select('name').eq('id', callbackCampaignId).maybeSingle();
        if (String((camp as any)?.name || '').startsWith('Inbound callback -')) {
          await admin.from('voice_campaigns').delete().eq('id', callbackCampaignId);
        }
      }
      await admin.from('profiles').update({ business_info: originalInfo }).eq('id', OWNER);
    }
  }

  console.log(`\n${'='.repeat(64)}\n${pass} passed, ${fail} failed${skip ? `, ${skip} skipped` : ''}`);
  if (fail) process.exitCode = 1;
}

main().catch((e) => {
  console.error('verify:inbound-overflow failed:', e?.stack || e?.message || e);
  process.exitCode = 1;
});
