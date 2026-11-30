import type { SupabaseClient } from '@supabase/supabase-js';
import type { InternalAction } from './scheduling';
import { readJsonObject } from './json-column';
import { sendAdminMultiChannelNotification } from '@/utils/notification-helper';

/**
 * Flow steps that touch the CRM and nobody else.
 *
 * "Transfer to a human" is the case that forced this module to exist: the node was declared
 * unsupported, so a flow whose whole purpose was "hand this to a person" could be built, saved and
 * never run. A handoff does not need approval because it messages no customer and costs nothing —
 * but it still has to actually happen.
 *
 * Everything here writes to a record the owner already owns. Nothing here can reach a customer, so
 * nothing here is behind the approval gate. That is the line.
 */

export interface InternalOutcome {
  ok: boolean;
  detail: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Write one internal action against a lead, and say plainly what was written. */
export async function applyInternalAction(
  supabase: SupabaseClient,
  input: { userId: string; leadId: string; flowId?: string | null; internal: InternalAction }
): Promise<InternalOutcome> {
  const { userId, leadId, internal } = input;
  const value = String(internal.value ?? '').trim();
  const tag = input.flowId ? ` (flow ${input.flowId.slice(0, 8)})` : '';

  if (internal.kind === 'assign') {
    if (!value || !UUID.test(value)) {
      // An agent name is not an id. Assigning is only honest when we know who to assign to, so the
      // step degrades into a note that names the problem instead of writing a broken row.
      return note(supabase, leadId, `A human needs to take this conversation over. The flow asked to assign "${value || 'nobody'}", which is not an agent id.${tag}`);
    }
    const { error } = await supabase.from('leads').update({ assigned_to: value }).eq('id', leadId).eq('user_id', userId);
    if (error) return { ok: false, detail: `could not assign the lead: ${error.message}` };
    return { ok: true, detail: `assigned the lead to agent ${value}` };
  }

  if (internal.kind === 'stage') {
    if (!value) return { ok: false, detail: 'the step asked for a stage but named none' };
    const { error } = await supabase.from('leads').update({ pipeline_stage: value }).eq('id', leadId).eq('user_id', userId);
    if (error) return { ok: false, detail: `could not move the lead to "${value}": ${error.message}` };
    return { ok: true, detail: `moved the lead to stage "${value}"` };
  }

  if (internal.kind === 'tag') {
    if (!value) return { ok: false, detail: 'the step asked for a tag but named none' };
    const { data } = await supabase.from('leads').select('custom_fields').eq('id', leadId).eq('user_id', userId).maybeSingle();
    /**
     * `custom_fields` is a TEXT column holding JSON, so the row hands back a STRING.
     *
     * This used to be `(row.custom_fields ?? {}) as Record<string, unknown>` and then
     * `{ ...existing, tags }`. Spreading a string spreads its CHARACTERS, so tagging one lead
     * rewrote the column as `{"0":"{","1":"\"",…,"tags":["hot"]}` — every field the lead already had,
     * deleted, by a step whose only job was to add a tag. The write succeeded and nothing logged an
     * error, which is what made it survive this long.
     */
    const existing = readJsonObject((data as any)?.custom_fields);
    const tags = Array.isArray(existing.tags) ? (existing.tags as string[]) : [];
    if (!tags.includes(value)) tags.push(value);
    const { error } = await supabase
      .from('leads')
      .update({ custom_fields: { ...existing, tags } })
      .eq('id', leadId)
      .eq('user_id', userId);
    if (error) return { ok: false, detail: `could not tag the lead: ${error.message}` };
    return { ok: true, detail: `tagged the lead "${value}"` };
  }

  if (internal.kind === 'untag') {
    if (!value) return { ok: false, detail: 'the step asked to remove a tag but named none' };
    const { data } = await supabase.from('leads').select('custom_fields').eq('id', leadId).eq('user_id', userId).maybeSingle();
    const existing = readJsonObject((data as any)?.custom_fields);
    const tags = Array.isArray(existing.tags) ? (existing.tags as string[]) : [];
    if (!tags.includes(value)) return { ok: true, detail: `the lead did not have the tag "${value}"` };
    // Everything else on the lead is preserved: this removes one tag, not the record's memory.
    const { error } = await supabase
      .from('leads')
      .update({ custom_fields: { ...existing, tags: tags.filter((t) => t !== value) } })
      .eq('id', leadId)
      .eq('user_id', userId);
    if (error) return { ok: false, detail: `could not remove the tag: ${error.message}` };
    return { ok: true, detail: `removed the tag "${value}"` };
  }

  /**
   * `action_follow_up`: the schema documents this node as writing the lead's follow-up schedule so
   * the follow-up engine picks it up. It was listed as executable and mapped to nothing, so the
   * documented behaviour never happened.
   */
  if (internal.kind === 'follow_up') {
    const minutes = Number(internal.meta?.afterMinutes ?? 0);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      return { ok: false, detail: 'the follow-up step named no delay, so there is no time to schedule' };
    }
    const dueAt = new Date(Date.now() + minutes * 60_000);
    const existing = readJsonObject(
      (await supabase.from('leads').select('custom_fields').eq('id', leadId).eq('user_id', userId).maybeSingle()).data
        ?.custom_fields,
    );
    const { error } = await supabase
      .from('leads')
      .update({
        next_action_due_at: dueAt.toISOString(),
        custom_fields: { ...existing, next_followup: dueAt.toISOString(), ...(value ? { next_followup_note: value } : {}) },
      })
      .eq('id', leadId)
      .eq('user_id', userId);
    if (error) return { ok: false, detail: `could not schedule the follow-up: ${error.message}` };
    return { ok: true, detail: `follow-up scheduled for ${dueAt.toISOString()}` };
  }

  /**
   * `notifyNode`: tell the owner's team. Push and email only — never a customer channel — because
   * this is a message about the owner's own business, not to a lead.
   */
  if (internal.kind === 'notify') {
    const title = String(internal.meta?.title ?? '').trim() || 'A lead needs your attention';
    const body = value || title;
    try {
      await sendAdminMultiChannelNotification({
        ownerUserId: userId,
        title,
        body,
        url: String(internal.meta?.url ?? '/dashboard/crm'),
        type: 'lead_event',
      });
      return { ok: true, detail: `notified the team: "${title}"` };
    } catch (err: any) {
      return { ok: false, detail: `could not notify the team: ${err?.message || err}` };
    }
  }

  if (internal.kind === 'webhook') {
    const url = String(value ?? '').trim();
    // Owner-supplied URL, so it is validated rather than trusted: https only, and no local host.
    if (!/^https:\/\//i.test(url)) {
      return { ok: false, detail: `"${url || '(none)'}" is not an https URL, so the webhook was not called` };
    }
    if (/^https:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url)) {
      return { ok: false, detail: 'a webhook cannot target this machine' };
    }
    const method = String(internal.meta?.method ?? 'POST').toUpperCase();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: JSON.stringify({ lead_id: leadId, flow_id: input.flowId ?? null }) }),
        signal: controller.signal,
      });
      if (!res.ok) return { ok: false, detail: `the webhook answered ${res.status}` };
      return { ok: true, detail: `called ${method} ${url} — ${res.status}` };
    } catch (err: any) {
      return { ok: false, detail: `could not call the webhook: ${err?.message || err}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 'questions': attach the qualifying question set to the lead, in the shape the WhatsApp runner
   * already looks for ('pending_qualification'), so the next message asks them. The node validated
   * and planned nothing before this, so "ask them the qualifying questions" was a silent no-op.
   */
  if (internal.kind === 'questions') {
    const wantedId = String(value ?? '').trim();
    let questionSet: any = null;
    if (wantedId) {
      const { data } = await supabase
        .from('whatsapp_question_flows')
        .select('id, name, questions')
        .eq('id', wantedId)
        .maybeSingle();
      questionSet = data;
    }
    if (!questionSet) {
      // No id given: use the account's active set, exactly as the WhatsApp runner does.
      const { data } = await supabase
        .from('whatsapp_question_flows')
        .select('id, name, questions')
        .eq('user_id', userId)
        .eq('is_active', true)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      questionSet = data;
    }
    const questions = Array.isArray(questionSet?.questions) ? questionSet.questions : [];
    if (!questions.length) {
      return { ok: false, detail: 'no qualifying question set is configured, so there is nothing to ask' };
    }
    const current = await supabase.from('leads').select('custom_fields').eq('id', leadId).eq('user_id', userId).maybeSingle();
    const existing = readJsonObject((current as any)?.data?.custom_fields);
    const { error } = await supabase
      .from('leads')
      .update({
        custom_fields: {
          ...existing,
          pending_qualification: {
            flow_id: questionSet.id,
            flow_name: questionSet.name ?? null,
            questions,
            answers: {},
            started_at: new Date().toISOString(),
          },
        },
      })
      .eq('id', leadId)
      .eq('user_id', userId);
    if (error) return { ok: false, detail: `could not attach the qualifying questions: ${error.message}` };
    return { ok: true, detail: `queued ${questions.length} qualifying question(s) for the lead` };
  }

  return note(supabase, leadId, value || `A human needs to take this conversation over.${tag}`);
}

async function note(supabase: SupabaseClient, leadId: string, description: string): Promise<InternalOutcome> {
  const { error } = await supabase.from('lead_history').insert({
    lead_id: leadId,
    action_type: 'REMARK',
    description,
  });
  if (error) return { ok: false, detail: `could not write the note: ${error.message}` };
  return { ok: true, detail: description };
}
