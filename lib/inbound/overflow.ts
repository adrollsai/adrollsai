/* eslint-disable @typescript-eslint/no-explicit-any -- profiles.business_info is an untyped JSON blob, matching lib/inbound/receptionist.ts. */
/**
 * INBOUND OVERFLOW: what happens when a call arrives and the AI cannot take it.
 *
 * WHY THIS EXISTS
 * Every inbound path assumed a line was free. A call to the inbound DID was answered,
 * a bidirectional stream was opened at the media bridge, and if the bridge had no
 * capacity for another session the caller got silence — or, when the carrier's own
 * channel pool was exhausted, an error tone. Nothing was saved. From the owner's side
 * that is indistinguishable from "nobody called", and the prospect is gone for good:
 * the one person in the day who phoned US is the hottest lead the business will get.
 *
 * THE CONTRACT THIS MODULE IMPLEMENTS
 *   1. an inbound call ALWAYS becomes a lead, whether or not anything else works;
 *   2. if no AI line is free, the caller is told so out loud in their own language
 *      instead of being left on a dead stream;
 *   3. that lead gets a WhatsApp message immediately — free-form with the three
 *      standard buttons when the 24h service window is open, an approved template
 *      when it is not — saying we will call back and offering the catalogue;
 *   4. the lead is queued so the AI rings THEM the moment a channel frees up, opening
 *      with "you called us", not "you enquired on Facebook".
 *
 * WHY 'scheduled_retry' AND NOT A NEW STATUS
 * `call_cadence_candidates` (the RPC the /api/cron/voice-caller dispatcher reads) only
 * returns `voice_call_status in ('not_called','scheduled_retry')` for a fresh-stage
 * lead. The older concurrency path wrote `'queued'`, which NO query anywhere reads —
 * a call queued that way is never dialled again. Verified against production: 0 rows
 * in 'queued', and the untouched-lead half of the dispatcher requires the column to be
 * NULL. So this module only ever writes a status the engine can see.
 *
 * `created_at` IS SET EXPLICITLY. Inbound leads used to be inserted without it and the
 * column carries no usable default: every historical "Inbound Call (Vobiz)" row has
 * `created_at = null`. The cadence engine builds `new Date(null)` → Invalid Date, and
 * an Invalid Date is never `<= now`, so those leads could never become due. That is the
 * concrete reason a missed inbound call was never called back.
 */

import {
  buildWhatsAppMenu,
  type WhatsAppMenu,
} from '@/lib/automation/whatsapp-button-menu'
import {
  channelCapacity,
  describeCapacity,
  loadVoiceChannels,
} from '@/lib/automation/voice-channels'
import { industryVocabulary } from '@/lib/automation/industry'
// The first button's label is decided in exactly one place for the whole product, so the
// receptionist fallback cannot drift from what every other message offers.
import { defaultProductButtonLabel } from '@/lib/automation/ceo'
import { normaliseDid, parseBusinessInfo } from '@/lib/inbound/receptionist'
import { nextWindowOpen } from '@/lib/automation/calling-cadence'

const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0'

/**
 * The only status the calling engine will pick a lead up from.
 * Mirrors `call_cadence_candidates` in supabase/migrations/20261111160000_automation_policy_layer.sql.
 */
export const INBOUND_QUEUE_STATUS = 'scheduled_retry'

/** A lead in one of these stages stays inside the cadence engine's filter. */
export const INBOUND_FRESH_STAGES = ['New Lead', 'New'] as const

/**
 * Template used when the 24h WhatsApp service window is shut.
 *
 * `lead_welcome_options` is approved on this WABA and already carries exactly the three
 * quick replies the product contract requires (View Properties / Connect with Expert /
 * Book an appointment). An owner can point this at a bespoke template without a deploy
 * via `profiles.business_info.inbound_fallback_template`.
 */
export const DEFAULT_INBOUND_FALLBACK_TEMPLATE = 'lead_welcome_options'

/** Callers are told we will ring back; this is how long we are willing to make them wait. */
export const INBOUND_CALLBACK_DELAY_MINUTES = 2

/** An in-flight call older than this is not really in flight — same rule the dialler uses. */
const STALE_CALL_MS = 7 * 60 * 1000

/* ------------------------------------------------------------------ */
/* Language                                                           */
/* ------------------------------------------------------------------ */

/**
 * The tenant's language name -> the BCP-47 tag VobizXML's <Speak> wants.
 *
 * Vobiz defaults <Speak> to `language="en-US"`, which reads an Indian phone number out
 * in an American accent. Not every locale has both voices, so Vobiz falls back to the
 * voice it has — the tag is a request, not a guarantee.
 */
export const SPEAK_LANGUAGE_CODES: Record<string, string> = {
  hinglish: 'hi-IN',
  hindi: 'hi-IN',
  english: 'en-IN',
  punjabi: 'pa-IN',
  kannada: 'kn-IN',
  telugu: 'te-IN',
  tamil: 'ta-IN',
  marathi: 'mr-IN',
  gujarati: 'gu-IN',
  bengali: 'bn-IN',
}

export function speakLanguageCode(language: unknown): string {
  const key = String(language || '').trim().toLowerCase()
  return SPEAK_LANGUAGE_CODES[key] || 'hi-IN'
}

/**
 * "Sorry we missed you" spoken to the caller, in the line's own language.
 *
 * Short on purpose: this plays to somebody who has already decided to ring the business,
 * so every extra second is a reason to hang up before the promise lands.
 */
export function inboundBusySpeech(input: {
  businessName?: string | null
  language?: string | null
}): string {
  const business = String(input.businessName || '').trim()
  const lang = String(input.language || 'hinglish').toLowerCase().trim()

  if (lang === 'english') {
    return `Thank you for calling ${business || 'us'}. All our lines are busy right now. We have your number and we will call you back shortly. You will also get a WhatsApp message with our details.`
  }
  if (lang === 'kannada') {
    return `${business || 'Namaskara'} ge call maadidakkagi dhanyavada. Ellaa line galoo busy aagide. Nimma number nammage sigide, naavu sheeghradalli call maadtEve.`
  }
  if (lang === 'punjabi') {
    return `${business || 'Ji'} nu call karan layi shukriya. Saariyaan lineyaan busy ne. Tuhada number saade kol hai, asi tuhanu jaldi call karaange.`
  }
  if (lang === 'telugu') {
    return `${business || 'Andi'} ki call chesinanduku dhanyavaadalu. Anni line lu busy ga unnayi. Mee number maaku undi, memu tvaralo call chestamu.`
  }
  if (lang === 'tamil') {
    return `${business || 'Vanakkam'} ku call pannadharku nandri. Ella line-um busy-ya irukku. Unga number engalukku irukku, naanga seekiram call panrom.`
  }
  if (lang === 'marathi') {
    return `${business || 'Namaskar'} la call kelyabaddal dhanyavaad. Sarv line busy aahet. Tumcha number aamchyaakade aahe, aamhi lavkarach call karu.`
  }
  if (lang === 'gujarati') {
    return `${business || 'Namaste'} ne call karyabaddal aabhar. Badhi line busy chhe. Tamaro number amaari pase chhe, ame jaldī call karishu.`
  }
  if (lang === 'bengali') {
    return `${business || 'Nomoshkar'} ke call korar jonno dhonnobad. Sob line ekhon busy. Aapnar number aamader kache ache, aamra shiggiri call korbo.`
  }
  if (lang === 'hindi') {
    return `${business || 'Ji'} ko call karne ke liye dhanyavaad. Saari line busy hain. Aapka number humare paas hai, hum aapko thodi der mein call karenge. WhatsApp par bhi details bhej rahe hain.`
  }
  // hinglish — the platform default
  return `${business || 'Ji'} par call karne ke liye dhanyavaad. Abhi saari line busy hain. Aapka number humare paas hai, hum aapko thodi der mein call back karenge. Details WhatsApp par bhej rahe hain.`
}

/** The one VobizXML document the carrier gets when we cannot take the call. */
export function inboundBusyXml(input: {
  businessName?: string | null
  language?: string | null
}): string {
  // <Speak> text must have &, < and > escaped or the document fails to parse and the
  // caller hears nothing at all — the exact failure this whole module exists to avoid.
  const text = inboundBusySpeech(input)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  const language = speakLanguageCode(input.language)
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Response>' +
    `<Speak language="${language}">${text}</Speak>` +
    '<Hangup />' +
    '</Response>'
  )
}

/* ------------------------------------------------------------------ */
/* Capacity                                                           */
/* ------------------------------------------------------------------ */

export interface InboundCapacityVerdict {
  /** True when there is no room for another AI conversation right now. */
  busy: boolean
  /** Total simultaneous calls this tenant's channels allow. */
  capacity: number
  /** Calls the dialler believes are in progress. */
  active: number
  channels: number
  source: 'env' | 'tenant' | 'fallback'
  /** Readable, for the log and the lead's history. */
  detail: string
}

/**
 * Is there a line free for this call?
 *
 * Deliberately the same arithmetic `triggerVobizOutboundCall` uses, so an inbound call
 * and an outbound one compete for the SAME slots. Two independent caps would let a
 * busy campaign starve inbound, which is precisely the outage being fixed.
 */
export async function assessInboundCapacity(
  db: any,
  opts: {
    userId: string
    /** Escape hatch for a deliberate test call: answer it whatever the load. */
    force?: boolean
    now?: Date
  }
): Promise<InboundCapacityVerdict> {
  const now = opts.now ?? new Date()

  const { data: profile } = await db
    .from('profiles')
    .select('voice_vobiz_number, voice_concurrency_limit, business_info')
    .eq('id', opts.userId)
    .maybeSingle()

  const bi = parseBusinessInfo(profile?.business_info)
  const registry = loadVoiceChannels({
    profileNumber: profile?.voice_vobiz_number,
    businessInfo: bi,
    concurrencyLimit: profile?.voice_concurrency_limit,
  })
  const capacity = channelCapacity(registry.channels)

  const { data: inFlight } = await db
    .from('leads')
    .select('id, voice_call_scheduled_at, created_at')
    .eq('user_id', opts.userId)
    .eq('voice_call_status', 'calling')

  let active = 0
  for (const row of (inFlight || []) as any[]) {
    const stamp = row?.voice_call_scheduled_at || row?.created_at
    const at = stamp ? new Date(stamp).getTime() : 0
    // A row that never got a usable timestamp can never look old, so it would hold a
    // slot forever. Same recovery the outbound path performs.
    if (!at || Number.isNaN(at) || now.getTime() - at >= STALE_CALL_MS) continue
    active += 1
  }

  const busy = !opts.force && active >= capacity
  return {
    busy,
    capacity,
    active,
    channels: registry.channels.length,
    source: registry.source,
    detail: busy
      ? `no free AI line: ${active} of ${capacity} in use (${describeCapacity(registry.channels, registry.source)})`
      : `${active} of ${capacity} lines in use (${describeCapacity(registry.channels, registry.source)})`,
  }
}

/* ------------------------------------------------------------------ */
/* The lead                                                           */
/* ------------------------------------------------------------------ */

/** Phone numbers are stored in several shapes in this table; compare the subscriber part. */
export function phoneKey(raw: unknown): string {
  const normalised = normaliseDid(raw)
  return normalised.replace(/\D/g, '').slice(-10)
}

export interface EnsuredInboundLead {
  leadId: string | null
  created: boolean
  /** Why there is no lead, when there is none. */
  error?: string
}

/**
 * Make sure this caller exists in the CRM. Always.
 *
 * The name IS the number when we have nothing better: an empty or invented name makes
 * the lead unfindable by the person who has to ring them back, and `humanName()` in the
 * journey copy already refuses to greet a phone number as a person.
 */
export async function ensureInboundLead(
  db: any,
  input: {
    userId: string
    phone: string
    callUuid?: string | null
    toNumber?: string | null
    now?: Date
  }
): Promise<EnsuredInboundLead> {
  const now = input.now ?? new Date()
  const phone = normaliseDid(input.phone)
  const key = phoneKey(input.phone)
  if (!key) return { leadId: null, created: false, error: 'the carrier sent no caller number' }

  // A number can be stored with or without the country code, so match on the last ten
  // digits rather than guessing a shape.
  const { data: existing } = await db
    .from('leads')
    .select('id, phone, name')
    .eq('user_id', input.userId)
    .ilike('phone', `%${key}%`)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (existing?.id) return { leadId: existing.id, created: false }

  const customFields = JSON.stringify({
    inbound: true,
    inbound_first_call_at: now.toISOString(),
    inbound_last_call_at: now.toISOString(),
    ...(input.callUuid ? { inbound_call_uuid: input.callUuid } : {}),
    ...(input.toNumber ? { inbound_dialled: normaliseDid(input.toNumber) } : {}),
  })

  const { data: created, error } = await db
    .from('leads')
    .insert({
      user_id: input.userId,
      // The number is the name until somebody learns who they are.
      name: phone || String(input.phone),
      phone: phone || String(input.phone),
      source: 'Inbound Call',
      status: 'New Lead',
      pipeline_stage: 'New Lead',
      // EXPLICIT: the column has no usable default and a null here makes the lead
      // permanently undiallable by the cadence engine.
      created_at: now.toISOString(),
      last_call_at: now.toISOString(),
      last_call_status: 'inbound',
      calling_enabled: true,
      custom_fields: customFields,
    })
    .select('id')
    .single()

  if (error) {
    // The lead is the one thing that must not be lost, so try once more without the
    // optional columns rather than reporting failure.
    const retry = await db
      .from('leads')
      .insert({
        user_id: input.userId,
        name: phone || String(input.phone),
        phone: phone || String(input.phone),
        source: 'Inbound Call',
        pipeline_stage: 'New Lead',
        created_at: now.toISOString(),
      })
      .select('id')
      .single()
    if (retry.error) return { leadId: null, created: false, error: retry.error.message }
    return { leadId: retry.data?.id ?? null, created: true }
  }

  return { leadId: created?.id ?? null, created: true }
}

/* ------------------------------------------------------------------ */
/* The callback the AI places when a line frees up                     */
/* ------------------------------------------------------------------ */

/**
 * The opening line for a callback.
 *
 * It must NOT be the outbound script. "You enquired about our projects on Facebook" is
 * wrong when the truth is that they rang us — and it is the kind of wrong that makes a
 * warm caller hang up.
 */
export function inboundCallbackOpening(input: {
  businessName?: string | null
  language?: string | null
}): string {
  const business = String(input.businessName || '').trim() || 'our team'
  const lang = String(input.language || 'hinglish').toLowerCase().trim()

  if (lang === 'english') {
    return `Hello, this is ${business}. You called us a short while ago and all our lines were busy — I'm sorry about that. Is now a good time to speak?`
  }
  if (lang === 'kannada') {
    return `Namaskara, naanu ${business} inda maatadtha iddini. Neevu thoda hotthu munche call maadiddri, aaga ellaa line busy itthu — kshamisi. Eega maatadokk maatukollabahudaa?`
  }
  if (lang === 'punjabi') {
    return `Sat Sri Akal, main ${business} ton bol rahi haan. Tussi thodi der pehla call kiti si, odo saariyaan lineyaan busy si — maaf karni. Hun gall kar sakde haan?`
  }
  if (lang === 'telugu') {
    return `Namaskaram, nenu ${business} nunchi matladutunnanu. Meeru konchem sepatlo call chesaru, appudu anni line lu busy ga unnayi — kshaminchandi. Ippudu matladataama?`
  }
  if (lang === 'tamil') {
    return `Vanakkam, naan ${business} lirundhu pesaren. Neenga konjam munnaadi call pannineenga, appo ella line-um busy-ya irundhuchu — mannikavum. Ippo pesalaamaa?`
  }
  if (lang === 'marathi') {
    return `Namaskar, mee ${business} madhun bolat aahe. Tumhi thodya velapoorvi call kela hota, tevha sarva line busy hotya — maaf kara. Aata boluya ka?`
  }
  if (lang === 'gujarati') {
    return `Namaste, hu ${business} mathi vaat karu chhu. Tame thodi vaar pehla call karyo hato, tyare badhi line busy hati — maaf karsho. Have vaat kariye?`
  }
  if (lang === 'bengali') {
    return `Nomoshkar, ami ${business} theke bolchi. Aapni ektu kkhon age call korechilen, tokhon sob line busy chilo — dukkhito. Ekhon kotha bolte paren?`
  }
  if (lang === 'hindi') {
    return `Namaste, main ${business} se baat kar rahi hoon. Aapne thodi der pehle call kiya tha, tab saari line busy thi — maaf kijiye. Ab baat kar sakte hain?`
  }
  return `Namaste, main ${business} se baat kar rahi hoon. Aapne abhi call kiya tha, tab saari line busy thi — sorry. Ab baat kar sakte hain?`
}

/**
 * One `voice_campaigns` row per tenant describing the callback, updated in place.
 *
 * The bridge takes its opening line from the campaign linked to the lead
 * (`campaign.audience_filter.greeting`), so the callback needs its own campaign or it
 * would inherit the receptionist's greeting — or the outbound "you enquired on
 * Facebook" script, which is the wrong thing to say to somebody who rang us.
 */
export async function ensureInboundCallbackCampaign(
  db: any,
  input: {
    userId: string
    businessName?: string | null
    industry?: string | null
    language?: string | null
    voiceName?: string | null
  }
): Promise<{ campaignId: string | null; error?: string }> {
  try {
    const vocab = industryVocabulary(input.industry || null)
    const greeting = inboundCallbackOpening({
      businessName: input.businessName,
      language: input.language,
    })
    const name = `Inbound callback - ${input.businessName || 'business'}`
    const settings = {
      audience_filter: {
        voice_name: input.voiceName || undefined,
        is_inbound_callback: true,
        language: String(input.language || 'hinglish').toLowerCase(),
        greeting,
        callback_source: 'inbound_missed_call',
      },
      custom_prompt: [
        '--- INBOUND CALLBACK ---',
        'This person RANG THE BUSINESS and no agent could take the call. They did not fill a form and they were not called out of the blue; they reached out first.',
        `Say the opening line exactly, then find out what they wanted when they called and help with it. Their interest is in our ${vocab.productNounPlural}.`,
        'Do not ask how they found us and do not mention any advertisement — the business is answering a call it missed.',
        'Offer one next step only: a site visit, a colleague calling back, or details on WhatsApp.',
        'Keep every reply under 40 spoken words. Never invent prices, availability or approvals. Never claim to be a human being.',
        'If the caller switches language, switch with them on the very next turn.',
      ].join(' '),
      status: 'running',
    }

    const { data: existing } = await db
      .from('voice_campaigns')
      .select('id')
      .eq('user_id', input.userId)
      .eq('name', name)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    if (existing?.id) {
      const { error } = await db.from('voice_campaigns').update(settings).eq('id', existing.id)
      return error ? { campaignId: existing.id, error: error.message } : { campaignId: existing.id }
    }

    const { data: created, error } = await db
      .from('voice_campaigns')
      .insert({ user_id: input.userId, name, ...settings })
      .select('id')
      .single()
    if (error) return { campaignId: null, error: error.message }
    return { campaignId: created?.id ?? null }
  } catch (e: any) {
    return { campaignId: null, error: e?.message || 'could not prepare the inbound callback campaign' }
  }
}

export interface QueueInboundCallbackResult {
  queued: boolean
  dueAt: string | null
  campaignId: string | null
  error?: string
}

/**
 * Put the lead in front of the dialler for the next free line.
 *
 * Written into the states the engine actually reads:
 *   voice_call_status      = 'scheduled_retry'  (call_cadence_candidates accepts it)
 *   voice_call_scheduled_at = now + delay       (evaluateCadence treats an explicit
 *                                                schedule as authoritative)
 *   pipeline_stage          = a fresh stage     (otherwise the RPC's stage filter drops it)
 */
export async function queueInboundCallback(
  db: any,
  input: {
    leadId: string
    userId: string
    businessName?: string | null
    industry?: string | null
    language?: string | null
    voiceName?: string | null
    /** Minutes from now. Defaults to INBOUND_CALLBACK_DELAY_MINUTES. */
    delayMinutes?: number
    now?: Date
  }
): Promise<QueueInboundCallbackResult> {
  const now = input.now ?? new Date()
  const delay = Number.isFinite(input.delayMinutes as number)
    ? Number(input.delayMinutes)
    : INBOUND_CALLBACK_DELAY_MINUTES
  const raw = new Date(now.getTime() + delay * 60_000)

  /**
   * Ring inside THIS tenant's calling window.
   *
   * /api/cron/voice-caller skips a tenant entirely when `now` is outside its window, so a
   * callback queued for 2 a.m. would not be dialled — and by the time the window opened the
   * lead would be a day colder. `nextWindowOpen` pushes it to the next opening instead.
   */
  let windowStart = 9
  let windowEnd = 19
  let timezone = 'Asia/Kolkata'
  try {
    const { data: automation } = await db
      .from('tenant_automations')
      .select('call_window_start, call_window_end, timezone')
      .eq('user_id', input.userId)
      .maybeSingle()
    if (automation) {
      if (Number.isFinite(Number(automation.call_window_start))) windowStart = Number(automation.call_window_start)
      if (Number.isFinite(Number(automation.call_window_end))) windowEnd = Number(automation.call_window_end)
      if (automation.timezone) timezone = String(automation.timezone)
    }
  } catch {
    /* the default window is a safe fallback; a lookup failure must not strand the callback */
  }

  const dueAt = nextWindowOpen(raw, windowStart, windowEnd, timezone)

  const campaign = await ensureInboundCallbackCampaign(db, {
    userId: input.userId,
    businessName: input.businessName,
    industry: input.industry,
    language: input.language,
    voiceName: input.voiceName,
  })

  const update = await db
    .from('leads')
    .update({
      voice_call_status: INBOUND_QUEUE_STATUS,
      voice_call_scheduled_at: dueAt.toISOString(),
      voice_call_retry_count: 0,
      calling_enabled: true,
      ...(campaign.campaignId ? { voice_campaign_id: campaign.campaignId } : {}),
    })
    .eq('id', input.leadId)

  if (update.error) {
    return { queued: false, dueAt: null, campaignId: campaign.campaignId, error: update.error.message }
  }

  return { queued: true, dueAt: dueAt.toISOString(), campaignId: campaign.campaignId }
}

/* ------------------------------------------------------------------ */
/* The WhatsApp fallback                                              */
/* ------------------------------------------------------------------ */

/** The copy the owner asked for, in the caller's language. */
export function inboundFallbackBody(input: {
  businessName?: string | null
  industry?: string | null
  language?: string | null
  leadName?: string | null
}): string {
  const business = String(input.businessName || '').trim() || 'us'
  const vocab = industryVocabulary(input.industry || null)
  const lang = String(input.language || 'hinglish').toLowerCase().trim()
  const rawName = String(input.leadName || '').trim()
  // A phone number is not a name and must never be greeted as one.
  const name = rawName && !/^\+?\d[\d\s-]{6,}$/.test(rawName) ? rawName.split(/\s+/)[0] : ''
  const hi = name ? `${name}, ` : ''

  if (lang === 'english') {
    return `Hi${name ? ` ${name}` : ''}! 👋 We just missed your call to ${business}. Our team will call you back shortly. Meanwhile, you can explore our ${vocab.productNounPlural}.`
  }
  return `${hi}Namaste! 👋 ${business} par aapki call aayi thi — hum aapko thodi der mein call back karenge. Tab tak aap hamare ${vocab.productNounPlural} dekh sakte hain.`
}

export interface InboundWhatsAppResult {
  ok: boolean
  /** 'interactive' inside the 24h window, 'template' outside it, 'none' when it could not send. */
  mode: 'interactive' | 'template' | 'none'
  error?: string
}

/**
 * Tell the caller we are coming, and give them something to do while they wait.
 *
 * THE 24-HOUR RULE IS NOT OPTIONAL. WhatsApp only allows a free-form (including
 * interactive-button) message within 24 hours of the CUSTOMER'S last message. An
 * inbound phone call does not open that window — so the common case here is a template,
 * and trying to be clever with an interactive message would simply be rejected by Meta
 * with a re-engagement error. `leads.whatsapp_window_expires_at` is the authority.
 */
export async function sendInboundFallbackWhatsApp(
  db: any,
  input: {
    userId: string
    leadId: string
    phone: string
    businessName?: string | null
    industry?: string | null
    language?: string | null
    leadName?: string | null
    now?: Date
  }
): Promise<InboundWhatsAppResult> {
  const now = input.now ?? new Date()
  const to = String(input.phone || '').replace(/\D/g, '')
  if (to.length < 10) return { ok: false, mode: 'none', error: 'no dialable WhatsApp recipient' }

  const { data: profile } = await db
    .from('profiles')
    .select('whatsapp_access_token, whatsapp_phone_number_id, whatsapp_buttons, whatsapp_catalogue_button_text, industry, business_info')
    .eq('id', input.userId)
    .maybeSingle()

  const token = profile?.whatsapp_access_token
  const phoneId = profile?.whatsapp_phone_number_id
  // The tenant's own number only. Nobogent's line must never carry someone else's lead.
  if (!token || !phoneId) {
    return { ok: false, mode: 'none', error: 'the tenant has not connected a WhatsApp Business number' }
  }

  const bi = parseBusinessInfo(profile?.business_info)
  const industry = input.industry || profile?.industry || null
  // Always the three contract ids; only the first LABEL follows the industry.
  const menu: WhatsAppMenu = buildWhatsAppMenu({
    ownerButtons: profile?.whatsapp_buttons,
    catalogueLabel: profile?.whatsapp_catalogue_button_text,
    industryLabel: defaultProductButtonLabel(industry),
  })

  const { data: lead } = await db
    .from('leads')
    .select('whatsapp_window_expires_at')
    .eq('id', input.leadId)
    .maybeSingle()
  const windowExpires = lead?.whatsapp_window_expires_at
    ? new Date(lead.whatsapp_window_expires_at).getTime()
    : 0
  const windowOpen = windowExpires > now.getTime()

  const body = inboundFallbackBody({
    businessName: input.businessName,
    industry: input.industry || profile?.industry,
    language: input.language,
    leadName: input.leadName,
  })

  const buttons = menu.buttons.slice(0, 3).map((b) => ({
    type: 'reply',
    reply: { id: b.id, title: b.title },
  }))

  const templateName =
    String(bi?.inbound_fallback_template || '').trim() ||
    String(process.env.INBOUND_FALLBACK_TEMPLATE || '').trim() ||
    DEFAULT_INBOUND_FALLBACK_TEMPLATE
  const templateLanguage =
    String(bi?.inbound_fallback_template_language || '').trim() || 'en_US'

  const payload: any = windowOpen
    ? {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'interactive',
        interactive: { type: 'button', body: { text: body }, action: { buttons } },
      }
    : {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'template',
        template: {
          name: templateName,
          language: { code: templateLanguage },
          components: [
            {
              type: 'body',
              // `lead_welcome_options` is "Hi {{1}}! Welcome to {{2}}…". A name we do not
              // have yet falls back to a neutral greeting rather than a phone number.
              parameters: [
                { type: 'text', text: input.leadName && !/^\+?\d/.test(input.leadName) ? input.leadName.split(/\s+/)[0] : 'there' },
                { type: 'text', text: String(input.businessName || 'us') },
              ],
            },
            { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: menu.buttons[0].id }] },
            { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: menu.buttons[1].id }] },
            { type: 'button', sub_type: 'quick_reply', index: '2', parameters: [{ type: 'payload', payload: menu.buttons[2].id }] },
          ],
        },
      }

  const mode: InboundWhatsAppResult['mode'] = windowOpen ? 'interactive' : 'template'

  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const json: any = await res.json().catch(() => ({}))
    if (!res.ok || json?.error) {
      const error = json?.error?.message || `Meta responded ${res.status}`
      console.warn(`[inbound] fallback WhatsApp (${mode}) failed for lead ${input.leadId}: ${error}`)
      return { ok: false, mode: 'none', error }
    }
    return { ok: true, mode }
  } catch (e: any) {
    return { ok: false, mode: 'none', error: String(e?.message || e) }
  }
}

/* ------------------------------------------------------------------ */
/* Orchestration                                                      */
/* ------------------------------------------------------------------ */

export interface InboundOverflowReport {
  capacity: InboundCapacityVerdict
  lead: EnsuredInboundLead
  whatsapp: InboundWhatsAppResult
  callback: QueueInboundCallbackResult | null
  /** Everything that went wrong, so the caller to this function can log one line. */
  problems: string[]
}

/**
 * The whole overflow, in the one order that cannot lose the lead.
 *
 * Lead first, then WhatsApp, then the queue: if the process dies after any step, the
 * step that matters most has already happened.
 *
 * NEVER THROWS. This runs on a webhook the carrier is waiting on — an exception here
 * means the caller hears a dead line and we have no idea it happened.
 */
export async function handleInboundOverflow(
  db: any,
  input: {
    userId: string
    phone: string
    toNumber?: string | null
    callUuid?: string | null
    businessName?: string | null
    industry?: string | null
    language?: string | null
    voiceName?: string | null
    force?: boolean
    now?: Date
  }
): Promise<InboundOverflowReport> {
  const problems: string[] = []
  const now = input.now ?? new Date()

  let capacity: InboundCapacityVerdict
  try {
    capacity = await assessInboundCapacity(db, { userId: input.userId, force: input.force, now })
  } catch (e: any) {
    // If we cannot tell whether a line is free, assume it is not: a spoken apology and a
    // guaranteed callback beats a silent stream.
    capacity = {
      busy: true,
      capacity: 0,
      active: 0,
      channels: 0,
      source: 'fallback',
      detail: `capacity check failed: ${e?.message || e}`,
    }
  }

  let lead: EnsuredInboundLead
  try {
    lead = await ensureInboundLead(db, {
      userId: input.userId,
      phone: input.phone,
      callUuid: input.callUuid,
      toNumber: input.toNumber,
      now,
    })
  } catch (e: any) {
    lead = { leadId: null, created: false, error: e?.message || 'lead insert threw' }
  }
  if (!lead.leadId) problems.push(`lead not saved: ${lead.error || 'unknown'}`)

  let whatsapp: InboundWhatsAppResult = { ok: false, mode: 'none', error: 'skipped: no lead' }
  if (lead.leadId) {
    try {
      whatsapp = await sendInboundFallbackWhatsApp(db, {
        userId: input.userId,
        leadId: lead.leadId,
        phone: input.phone,
        businessName: input.businessName,
        industry: input.industry,
        language: input.language,
        now,
      })
    } catch (e: any) {
      whatsapp = { ok: false, mode: 'none', error: e?.message || 'whatsapp send threw' }
    }
    if (!whatsapp.ok) problems.push(`WhatsApp not sent: ${whatsapp.error}`)
  }

  let callback: QueueInboundCallbackResult | null = null
  if (lead.leadId) {
    try {
      callback = await queueInboundCallback(db, {
        leadId: lead.leadId,
        userId: input.userId,
        businessName: input.businessName,
        industry: input.industry,
        language: input.language,
        voiceName: input.voiceName,
        now,
      })
      if (!callback.queued) problems.push(`callback not queued: ${callback.error}`)
    } catch (e: any) {
      problems.push(`callback queue threw: ${e?.message || e}`)
      callback = null
    }
  }

  // One history row that explains the whole thing, readable by a human on the lead.
  if (lead.leadId) {
    const lines = [
      '📵 Inbound call could not be answered by the AI —',
      `${capacity.detail}.`,
      whatsapp.ok
        ? `WhatsApp sent (${whatsapp.mode === 'template' ? 'approved template' : 'interactive message'}) with View / Connect with Expert / Book an appointment.`
        : `WhatsApp NOT sent: ${whatsapp.error}.`,
      callback?.queued
        ? `AI callback queued for ${new Date(callback.dueAt as string).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} (opens with "you called us").`
        : `Callback NOT queued: ${callback?.error || 'unknown'}.`,
    ]
    try {
      await db.from('lead_history').insert({
        lead_id: lead.leadId,
        user_id: input.userId,
        action_type: 'REMARK',
        description: lines.join(' '),
      })
    } catch (e: any) {
      problems.push(`history not written: ${e?.message || e}`)
    }
  }

  return { capacity, lead, whatsapp, callback, problems }
}
