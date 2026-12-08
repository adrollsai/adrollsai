-- ============================================================================
-- 20261214000000_spend_credits_once.sql
--
-- THE MISSING HALF OF 20261213000100: an IDEMPOTENT DEBIT.
--
-- Exactly what `grant_credits_once` already does for money coming IN, this does for
-- money going OUT. It exists because a debit could be applied twice by the same
-- external event, and we measured it happening:
--
--   * Sarvam retried one call webhook three times, 12 seconds apart. Each delivery
--     wrote a `call_logs` row AND a `credit_transactions` row. 73 duplicate rows in
--     384 (19%) on one account; 37.6% of billable call seconds were phantom.
--   * `app/api/voice/bill-call` takes a `callSid` from the request body and bills it
--     with no receipt check, so any retry is a second charge.
--   * vobiz `status-callback` bills on every delivery carrying a terminal status.
--
-- The ledger already has `credit_transactions.ref` with a unique partial index
-- (20261213000000), so the idempotency key becomes a database constraint rather than
-- a convention every call site has to remember. A ref is *claimed* by inserting the
-- ledger row; the unique index makes exactly one caller win.
--
-- Returns jsonb so a caller can tell the outcomes apart — "already applied" is a
-- success (nothing more to do), "insufficient" is a refusal:
--
--   { "applied": true,  "duplicate": false, "balance": 1234.56 }
--   { "applied": false, "duplicate": true,  "balance": 1234.56 }
--   { "applied": false, "duplicate": false, "reason": "insufficient" }
--
-- ATOMICITY. The claim, the guarded decrement and the balance read happen in one
-- transaction, so a duplicate cannot slip between the check and the write. When the
-- pot cannot cover the charge, the claimed row is removed by the handler and the
-- exception rolls back — no charge, no ledger row, no orphan.
-- ============================================================================

-- The ref column + unique index, repeated defensively: this migration must be safe
-- to apply on a database where 20261213000000 has not run yet.
alter table public.credit_transactions add column if not exists ref text;

create unique index if not exists credit_transactions_ref_uniq
  on public.credit_transactions (ref)
  where ref is not null;

-- Reconciliation queries ask "did this call already get billed?" by user/category.
create index if not exists credit_transactions_category_created_idx
  on public.credit_transactions (user_id, category, created_at desc);

-- ----------------------------------------------------------------------------
-- spend_credits_once — charge a user once, for one external event.
--
--   p_pot    'ai'      -> profiles.credits          (creative, agent, landing pages)
--            'calling' -> profiles.calling_credits  (the locked call wallet)
--   p_ref    the idempotency key. Required: a debit without one cannot be deduped,
--            and every caller has a natural key (call sid, attempt id, run id).
--   p_allow_overdraft
--            when true the debit is applied even if the pot cannot cover it, and the
--            balance is allowed to go negative. Used for metered-but-exempt accounts
--            so the ledger still records what was consumed.
-- ----------------------------------------------------------------------------
create or replace function public.spend_credits_once(
  p_user_id          uuid,
  p_amount           numeric,
  p_category         text,
  p_description      text,
  p_ref              text,
  p_pot              text    default 'ai',
  p_allow_overdraft  boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pot      text := lower(coalesce(p_pot, 'ai'));
  v_balance  numeric;
  v_claimed  boolean := false;
begin
  if p_ref is null or length(btrim(p_ref)) = 0 then
    raise exception 'spend_credits_once: a ref is required (idempotency key)';
  end if;
  if p_amount is null or p_amount < 0 then
    raise exception 'spend_credits_once: amount must be >= 0';
  end if;
  if v_pot not in ('ai', 'calling') then
    raise exception 'spend_credits_once: pot must be ai or calling, got %', p_pot;
  end if;

  -- 0. Already applied? One index probe on the common duplicate path.
  if exists (select 1 from public.credit_transactions where ref = p_ref) then
    if v_pot = 'calling' then
      select coalesce(calling_credits, 0) into v_balance from public.profiles where id = p_user_id;
    else
      select coalesce(credits, 0) into v_balance from public.profiles where id = p_user_id;
    end if;
    return jsonb_build_object('applied', false, 'duplicate', true, 'balance', coalesce(v_balance, 0));
  end if;

  -- 1. Claim the ref. The unique index is the lock: exactly one caller wins.
  begin
    insert into public.credit_transactions (user_id, amount, category, description, ref)
    values (p_user_id, -p_amount, p_category, p_description, p_ref);
    v_claimed := true;
  exception when unique_violation then
    v_claimed := false;
  end;

  if not v_claimed then
    if v_pot = 'calling' then
      select coalesce(calling_credits, 0) into v_balance from public.profiles where id = p_user_id;
    else
      select coalesce(credits, 0) into v_balance from public.profiles where id = p_user_id;
    end if;
    return jsonb_build_object('applied', false, 'duplicate', true, 'balance', coalesce(v_balance, 0));
  end if;

  -- 2. Guarded decrement against the right pot, in one statement.
  if p_amount = 0 then
    if v_pot = 'calling' then
      select coalesce(calling_credits, 0) into v_balance from public.profiles where id = p_user_id;
    else
      select coalesce(credits, 0) into v_balance from public.profiles where id = p_user_id;
    end if;
    return jsonb_build_object('applied', true, 'duplicate', false, 'balance', coalesce(v_balance, 0));
  end if;

  if v_pot = 'calling' then
    update public.profiles
       set calling_credits = coalesce(calling_credits, 0) - p_amount
     where id = p_user_id
       and (coalesce(calling_credits, 0) >= p_amount or p_allow_overdraft)
    returning calling_credits into v_balance;
  else
    update public.profiles
       set credits = coalesce(credits, 0) - p_amount
     where id = p_user_id
       and (coalesce(credits, 0) >= p_amount or p_allow_overdraft)
    returning credits into v_balance;
  end if;

  if v_balance is null then
    -- The pot could not cover it and overdraft is not allowed. Raising rolls the
    -- claimed ledger row back with the rest of the transaction.
    raise exception 'spend_credits_once: insufficient funds in the % pot', v_pot
      using errcode = 'check_violation';
  end if;

  return jsonb_build_object('applied', true, 'duplicate', false, 'balance', v_balance);
exception
  when check_violation then
    -- Insufficient funds, surfaced as a value rather than an error so callers keep
    -- their existing "refused, log it, do not break the request" behaviour.
    return jsonb_build_object('applied', false, 'duplicate', false, 'reason', 'insufficient');
end $$;

comment on function public.spend_credits_once(uuid, numeric, text, text, text, text, boolean) is
  'Idempotent debit: claims credit_transactions.ref, atomically decrements the chosen pot, at most one ledger row per external event. Returns {applied, duplicate, balance|reason}.';

-- Service-role only: a credit write is never a client operation.
revoke all on function public.spend_credits_once(uuid, numeric, text, text, text, text, boolean) from public;
revoke all on function public.spend_credits_once(uuid, numeric, text, text, text, text, boolean) from anon;
revoke all on function public.spend_credits_once(uuid, numeric, text, text, text, text, boolean) from authenticated;
