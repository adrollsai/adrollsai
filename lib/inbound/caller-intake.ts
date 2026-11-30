/* eslint-disable @typescript-eslint/no-explicit-any -- Supabase rows are untyped (stale generated types). */
/**
 * What happens to the person on the other end of an inbound call.
 *
 * THREE THINGS THIS FIXES, ALL REPORTED FROM A REAL TEST CALL
 * -----------------------------------------------------------
 * 1. A caller who is not already in the CRM left no trace at all. The receptionist answered them,
 *    helped them, and then the call ended — the lead did not exist, so nobody could follow up and the
 *    business paid for a call that produced nothing.
 * 2. When the voice line had no free channel, the call could not be answered and again nothing was
 *    recorded. "We rang and nobody called back" is the complaint that follows.
 * 3. The caller never received anything on WhatsApp, so there was nothing to look at afterwards and
 *    no way to come back to the conversation.
 *
 * The shape of the fix is one lead, created once, with the phone number as the only identity we can
 * honestly claim at that moment — and a WhatsApp message carrying the three buttons every Nobogent
 * message carries, so the caller can look at products, ask for the expert, or book.
 *
 * Pure helpers where the decision is a decision; one small database function where it is a write.
 */

/**
 * The templates that carry the three choices, BEST FIRST.
 *
 * 'lead_welcome_choices' is the generic one (View Products) and is the one we want; it was submitted to
 * Meta and starts life PENDING. 'lead_welcome_options' is already APPROVED but says "View Properties",
 * which is wrong for every industry that is not property. So the send tries the generic template first
 * and falls back to the approved one, which means the wording improves the moment Meta approves it —
 * with no deploy, and no account left unable to reach a caller while it waits.
 */
export const WELCOME_TEMPLATE = 'lead_welcome_choices';
/** Already APPROVED, and still what goes out until the generic one passes review. */
export const WELCOME_TEMPLATE_FALLBACK = 'lead_welcome_options';
export const WELCOME_TEMPLATES = [WELCOME_TEMPLATE, WELCOME_TEMPLATE_FALLBACK] as const;

/**
 * The three buttons every message carries.
 *
 * Deliberately GENERIC: "View Products", not "View Properties". This module serves every industry, and
 * a property word baked into shared code is how the product quietly became a real-estate app — the
 * `verify:industry-neutral` gate exists because that already happened once. A business that sells
 * property sets its own vocabulary in the catalogue; the shared wording stays neutral.
 */
export const WELCOME_BUTTONS = ['View Products', 'Connect with Expert', 'Book an appointment'] as const;

/** The last 10 digits: what survives +91, spaces, dashes and a trunk zero. */
export function phoneKey(raw: unknown): string {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

/** A number a carrier can dial back, or '' when it is not one. */
export function dialableE164(raw: unknown): string {
  const key = phoneKey(raw);
  if (key.length !== 10) return '';
  // An Indian mobile starts 6-9. Anything else is a landline, a short code or a trunk artefact, and
  // dialling it back would fail in front of the customer.
  if (!/^[6-9]/.test(key)) return '';
  return `+91${key}`;
}

/**
 * What to call this lead when we have only the number.
 *
 * The owner's instruction, and it is the right one: store the number as the name. A blank name makes
 * the CRM show an empty row that nobody recognises, and inventing one ("Inbound Caller") makes every
 * such lead look like the same person.
 */
export function callerLeadName(phone: unknown, knownName?: string | null): string {
  const name = String(knownName ?? '').trim();
  if (name) return name.slice(0, 120);
  const e164 = dialableE164(phone);
  return e164 || String(phone ?? '').trim().slice(0, 120) || 'Unknown caller';
}

export interface InboundLeadResult {
  leadId: string | null;
  created: boolean;
  /** The number we stored, in E.164, or '' when the caller id was unusable. */
  phone: string;
  detail: string;
}

/**
 * Find or create the lead for an inbound caller.
 *
 * Idempotent on purpose: a customer who rings three times is one lead, not three. The lookup compares
 * the last ten digits, because the CRM stores numbers in every format the team has ever typed.
 *
 * Never throws: this runs inside a webhook the carrier is waiting on, and a failure here must not cost
 * the caller their call. A failure is reported in `detail` instead.
 */
export async function ensureInboundLead(
  db: any,
  input: { userId: string; phone: unknown; callerName?: string | null; source?: string },
): Promise<InboundLeadResult> {
  const phone = dialableE164(input.phone);
  if (!input.userId) return { leadId: null, created: false, phone, detail: 'no business was resolved for this call' };
  if (!phone) {
    return {
      leadId: null,
      created: false,
      phone: '',
      detail: `the caller id "${String(input.phone ?? '')}" is not a dialable Indian mobile, so no lead was created`,
    };
  }

  try {
    const key = phoneKey(phone);
    const { data: existing } = await db
      .from('leads')
      .select('id, name')
      .eq('user_id', input.userId)
      .like('phone', `%${key}`)
      .limit(1)
      .maybeSingle();

    if (existing?.id) {
      return {
        leadId: String(existing.id),
        created: false,
        phone,
        detail: `this caller is already in the CRM as ${String((existing as any).name || phone)}`,
      };
    }

    const { data: inserted, error } = await db
      .from('leads')
      .insert({
        user_id: input.userId,
        name: callerLeadName(phone, input.callerName),
        phone,
        source: String(input.source || 'Inbound Call'),
        pipeline_stage: 'New Lead',
        status: 'New',
        whatsapp_enabled: true,
      })
      .select('id')
      .maybeSingle();

    if (error || !inserted?.id) {
      return { leadId: null, created: false, phone, detail: `could not save the caller: ${error?.message || 'unknown error'}` };
    }

    return { leadId: String(inserted.id), created: true, phone, detail: `saved a new lead from the incoming call` };
  } catch (err: any) {
    return { leadId: null, created: false, phone, detail: `could not save the caller: ${err?.message || err}` };
  }
}

/**
 * The WhatsApp message that follows an inbound call.
 *
 * Sent for every caller we can reach, not only the ones we could not help: the three buttons are how
 * a conversation that started as a phone call continues somewhere the owner can see it.
 */
export function welcomeMessagePlan(input: { phone: unknown; businessName?: string | null }): {
  to: string | null;
  template: string;
  buttons: readonly string[];
  reason: string;
} {
  const to = dialableE164(input.phone);
  const who = String(input.businessName ?? 'the business').trim();
  if (!to) {
    return { to: null, template: WELCOME_TEMPLATE, buttons: WELCOME_BUTTONS, reason: 'the caller id is not a dialable number, so nothing can be sent' };
  }
  return {
    to,
    template: WELCOME_TEMPLATE,
    buttons: WELCOME_BUTTONS,
    reason: `thank ${who}'s caller on WhatsApp with the three choices`,
  };
}

/**
 * Put the three choices in front of the caller, on WhatsApp.
 *
 * Sent after the call, not during it: the receptionist is talking and a send has no business holding
 * that up. The template is the approved `lead_welcome_options`, whose buttons are
 * View Products / Connect with Expert / Book an appointment.
 *
 * Best-effort and never throws. A caller we cannot reach is reported, not retried forever — the lead
 * row already exists, so the team can still ring them.
 */
export async function sendCallerWelcome(
  supabase: any,
  input: { userId: string; phone: unknown; languageCode?: string },
): Promise<{ sent: boolean; to: string | null; detail: string }> {
  const to = dialableE164(input.phone);
  if (!to) return { sent: false, to: null, detail: 'the caller id is not a dialable number, so nothing was sent' };
  try {
    const { sendWhatsAppTemplate } = await import('@/lib/agent/tools/outbound');
    let lastError = '';
    for (const templateName of WELCOME_TEMPLATES) {
      const result: any = await sendWhatsAppTemplate({
        supabase,
        userId: input.userId,
        phone: to,
        templateName,
        languageCode: input.languageCode || 'en_US',
      });
      const sent = Boolean(result?.success ?? result?.ok ?? result?.messageId);
      if (sent) return { sent: true, to, detail: `sent "${templateName}" — the three choices — to ${to}` };
      lastError = String(result?.error || 'Meta refused it');
      // Only fall through when the template is not usable; a refusal about the RECIPIENT is final.
      if (!/not (found|approved)|unknown template|PENDING|REJECTED/i.test(lastError)) break;
    }
    return { sent: false, to, detail: `could not send to ${to}: ${lastError}` };
  } catch (err: any) {
    return { sent: false, to, detail: `could not send to ${to}: ${err?.message || err}` };
  }
}

/**
 * "We missed you — we will call you back."
 *
 * For the call the line could not take: no free channel, or the call dropped before the receptionist
 * answered. Rather than leaving a caller with nothing, the lead gets a due callback and a note that
 * says plainly why, so whoever rings them knows the story.
 *
 * The note is the record, not decoration: a callback with no reason is a task nobody understands.
 */
export async function scheduleCallerCallback(
  supabase: any,
  input: { userId: string; leadId: string | null; phone: unknown; minutesFromNow?: number; reason?: string },
): Promise<{ scheduled: boolean; dueAt: string | null; detail: string }> {
  const minutes = Math.max(1, Number(input.minutesFromNow ?? 15));
  const dueAt = new Date(Date.now() + minutes * 60_000).toISOString();
  const phone = dialableE164(input.phone);
  const why = String(input.reason || 'they called us and we could not answer').trim();

  if (!input.leadId) {
    return { scheduled: false, dueAt: null, detail: 'no lead was saved for this call, so there is nobody to call back' };
  }

  try {
    const { error } = await supabase
      .from('leads')
      .update({
        next_action_due_at: dueAt,
        notes: `Missed call from ${phone || 'this number'} — ${why}. Ring them back.`,
      })
      .eq('id', input.leadId)
      .eq('user_id', input.userId);
    if (error) return { scheduled: false, dueAt: null, detail: `could not schedule the callback: ${error.message}` };
  } catch (err: any) {
    return { scheduled: false, dueAt: null, detail: `could not schedule the callback: ${err?.message || err}` };
  }

  // The history row is what the team actually reads on the lead.
  try {
    await supabase.from('lead_history').insert({
      lead_id: input.leadId,
      action_type: 'REMARK',
      description: `Missed call from ${phone || 'this number'} — ${why}. Callback due ${dueAt}.`,
    });
  } catch {
    /* the due date is already written; the note is a courtesy */
  }

  return { scheduled: true, dueAt, detail: `callback scheduled for ${dueAt}` };
}
