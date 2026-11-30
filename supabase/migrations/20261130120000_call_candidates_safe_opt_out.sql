-- ============================================================================
-- 20261130120000_call_candidates_safe_opt_out.sql
--
-- THE CALLING DISPATCHER IS CURRENTLY DOWN. This fixes it.
--
-- `call_cadence_candidates` tested the opt-out flag with:
--
--     and not coalesce((public.try_jsonb(l.custom_fields::text) ->> 'opt_out')::boolean, false)
--
-- `->>` returns text, and `::boolean` is a hard cast: it does not return null for a word it
-- does not recognise, it RAISES 22P02 and aborts the query. One lead on the platform carries
-- a human sentence in that field — "Requested number removal from call list" — and a second
-- carries "Requested no further calls". So every invocation of the RPC fails, whatever tenant
-- asks and whatever limit is passed.
--
-- Measured against production before writing this:
--   POST /rest/v1/rpc/call_cadence_candidates  ->  400
--   {"code":"22P02","message":"invalid input syntax for type boolean:
--    \"Requested number removal from call list\""}
--
-- `GET /api/cron/voice-caller` reads this RPC and rethrows on error, so the
-- tenant-automation half of the dialler has been returning 500 on every 5-minute tick. The
-- bulk-campaign pump runs BEFORE the RPC and so survived, which is exactly why this looked
-- like "AI calling is a bit quiet" rather than "the engine is throwing".
--
-- Two changes, in this order:
--
--   1. `opt_out_flag(text)` — a boolean reader for this ONE field that cannot throw. A field
--      where a human typed a sentence about being contacted must fail CLOSED: the safe reading
--      of "Requested no further calls" is true, not null. Note this is deliberately not a
--      general-purpose `try_boolean`; treating arbitrary text as true is only correct for an
--      opt-out, and a helper that did it everywhere would silently suppress other flags.
--
--   2. The matching data repair, so the two rows read `true` rather than relying on the reader.
--
-- The RPC is re-created verbatim from 20261111160100 apart from the opt-out test, so nothing
-- else about the cadence (per-tenant fairness, attempt cap, age cap, fresh stages) moves.
-- ============================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. A boolean reader that cannot throw.
-- ---------------------------------------------------------------------------
create or replace function public.opt_out_flag(t text)
returns boolean
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v text := lower(btrim(coalesce(t, '')));
begin
  -- Nothing recorded is not an opt-out.
  if v = '' or v = 'null' or v = 'none' then
    return false;
  end if;
  -- The only spellings that mean "you may still call".
  if v in ('false', 'f', 'no', 'n', '0', 'off') then
    return false;
  end if;
  -- 'true', 'yes', '1', and any free-text sentence an agent typed into the field all mean the
  -- same thing here: do not ring this person.
  return true;
end;
$$;

comment on function public.opt_out_flag(text) is
  'Reads leads.custom_fields->>opt_out. Never throws: unrecognised text counts as an opt-out, because a note about contact must fail closed.';

revoke execute on function public.opt_out_flag(text) from anon, authenticated;
grant execute on function public.opt_out_flag(text) to service_role;

-- ---------------------------------------------------------------------------
-- 2. Repair the rows that carry prose instead of a boolean.
-- ---------------------------------------------------------------------------
-- leads.custom_fields is TEXT, not jsonb (see the note in 20261111160000), so the value has to
-- go through public.try_jsonb() and come back as text. This is the same helper the RPC already
-- uses, and it returns null for empty or malformed JSON rather than raising.
update public.leads
set custom_fields = (
  jsonb_set(public.try_jsonb(custom_fields), '{opt_out}', 'true'::jsonb, true)
)::text
where jsonb_typeof(public.try_jsonb(custom_fields) -> 'opt_out') = 'string'
  and lower(btrim(public.try_jsonb(custom_fields) ->> 'opt_out'))
      not in ('', 'true', 'false', 't', 'f', 'yes', 'no', 'y', 'n', '1', '0', 'null', 'none', 'off');

-- ---------------------------------------------------------------------------
-- 3. Re-create the candidate query with the safe reader.
-- ---------------------------------------------------------------------------
create or replace function public.call_cadence_candidates(p_limit int default 500)
returns table (
  id uuid, user_id uuid, phone text, name text,
  created_at timestamptz, voice_call_retry_count int,
  voice_call_status text, pipeline_stage text,
  last_call_at timestamptz, scheduled_at timestamptz, custom_fields text
)
language sql
security definer
set search_path = public, pg_temp
as $$
  with eligible as (
    select
      l.id, l.user_id, l.phone, l.name, l.created_at,
      coalesce(l.voice_call_retry_count, 0) as voice_call_retry_count,
      l.voice_call_status, l.pipeline_stage,
      (select max(cl.started_at) from public.call_logs cl where cl.lead_id = l.id) as last_call_at,
      l.voice_call_scheduled_at as scheduled_at,
      l.custom_fields,
      row_number() over (
        partition by l.user_id
        order by l.voice_call_scheduled_at nulls first, l.created_at
      ) as tenant_seq
    from public.leads l
    join public.tenant_automations ta on ta.user_id = l.user_id
    where ta.master_enabled
      and ta.ai_calling
      and coalesce(l.calling_enabled, true)
      and coalesce(l.pipeline_stage, 'New Lead') = any (ta.call_fresh_stages)
      and l.booked_time is null
      and l.phone is not null and length(l.phone) >= 6
      -- only skip a call that is literally in flight
      and coalesce(l.voice_call_status, 'not_called') <> 'calling'
      and coalesce(l.voice_call_retry_count, 0) < ta.call_max_attempts
      and l.created_at > now() - make_interval(days => ta.call_max_age_days)
      and (l.processing_lock_until is null or l.processing_lock_until < now())
      -- SAFE: a sentence in this field must not abort the queue for every tenant.
      and not coalesce(public.opt_out_flag(public.try_jsonb(l.custom_fields::text) ->> 'opt_out'), false)
      and (public.try_jsonb(l.custom_fields::text) ->> 'unsubscribed_at') is null
  )
  select
    id, user_id, phone, name, created_at, voice_call_retry_count,
    voice_call_status, pipeline_stage, last_call_at, scheduled_at, custom_fields
  from eligible
  order by tenant_seq, created_at
  limit greatest(1, least(p_limit, 5000))
$$;

revoke execute on function public.call_cadence_candidates(int) from anon, authenticated;
grant execute on function public.call_cadence_candidates(int) to service_role;

commit;
