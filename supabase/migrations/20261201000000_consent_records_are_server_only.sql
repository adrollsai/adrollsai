-- CONSENT RECORDS MUST BE SERVER-ONLY.
--
-- Measured 1 Dec with the same credentials the agent's sandbox holds (user JWT + the anon key that
-- ships in the browser): it could insert an `agent_events` row with status 'approved', insert an
-- `agent_pending_deliveries` row with status 'approved', and rewrite its own `automations` row. So the
-- approval system could be satisfied by the thing it is supposed to constrain, and a message could be
-- injected straight past the queue.
--
-- The cause is one line, repeated:
--
--   CREATE POLICY "Service role access for agent_events"
--     ON public.agent_events FOR ALL USING (true) WITH CHECK (true);
--
-- A policy with no `TO` clause applies to PUBLIC, which includes `anon` and `authenticated`. A policy
-- named after the service role was in fact granting everybody.
--
-- This migration keeps exactly what the product needs and nothing else:
--   * service_role: full access (every server path already uses it);
--   * authenticated: SELECT of their OWN rows (the approval dock and the deliveries screen read with the
--     user's token, scoped to user_id = auth.uid());
--   * anon: no access at all.
--
-- It deliberately does NOT try to fix tenant isolation across the whole schema here — that is a larger
-- piece of work with its own blast radius. It fixes the two tables where a row IS a permission.

-- ── agent_events: an approval row is consent. Only the server may write one.
ALTER TABLE public.agent_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role access for agent_events" ON public.agent_events;
DROP POLICY IF EXISTS "agent_events_service_only" ON public.agent_events;
DROP POLICY IF EXISTS "agent_events_owner_read" ON public.agent_events;

CREATE POLICY "agent_events_service_only" ON public.agent_events
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY "agent_events_owner_read" ON public.agent_events
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- ── agent_pending_deliveries: a row here is a message to a customer.
ALTER TABLE public.agent_pending_deliveries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role access for agent_pending_deliveries" ON public.agent_pending_deliveries;
DROP POLICY IF EXISTS "agent_pending_deliveries_service_only" ON public.agent_pending_deliveries;
DROP POLICY IF EXISTS "agent_pending_deliveries_owner_read" ON public.agent_pending_deliveries;

CREATE POLICY "agent_pending_deliveries_service_only" ON public.agent_pending_deliveries
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY "agent_pending_deliveries_owner_read" ON public.agent_pending_deliveries
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- ── flow_settings.auto_send exists in the code and never in the schema.
--
-- `queue-step.ts` reads it, could not find it, and its catch treats an unreadable switch as "send" — so
-- the account-level switch silently did nothing and every flow auto-sent. The column now exists, with the
-- default the code assumes; an owner can turn it off.
ALTER TABLE public.flow_settings
  ADD COLUMN IF NOT EXISTS auto_send boolean NOT NULL DEFAULT true;

ALTER TABLE public.flow_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "flow_settings_service_only" ON public.flow_settings;
DROP POLICY IF EXISTS "flow_settings_owner_read" ON public.flow_settings;

CREATE POLICY "flow_settings_service_only" ON public.flow_settings
  FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY "flow_settings_owner_read" ON public.flow_settings
  FOR SELECT TO authenticated USING (user_id = auth.uid());
