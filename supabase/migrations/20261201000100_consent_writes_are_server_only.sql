-- The first pass dropped the policy named after the service role. The database still said ALLOWED,
-- because a SECOND policy was doing the work:
--
--   CREATE POLICY "tenant_isolation" ON public.agent_events
--     FOR ALL TO authenticated USING (is_same_tenant(user_id)) WITH CHECK (is_same_tenant(user_id));
--
-- `is_same_tenant` is satisfied by the agent's own token for its own account, so an ALL policy still let
-- it write `status = 'approved'`. Policies are OR-ed, so one permissive policy is enough to open the table.
--
-- Measured after the first pass: inserting an approved `agent_events` row, inserting an approved delivery
-- row, and stamping its own `automations` row were all still ALLOWED.
--
-- This pass makes the two consent tables write-by-server-only, and keeps exactly the read the product
-- needs (a signed-in owner reading their own rows). `agent_events` is the permission the whole review gate
-- reads; `agent_pending_deliveries` is a message to a real customer. Neither may be written by a token.

-- ── agent_events
DROP POLICY IF EXISTS "tenant_isolation" ON public.agent_events;
DROP POLICY IF EXISTS "agent_events_owner_read" ON public.agent_events;
CREATE POLICY "agent_events_owner_read" ON public.agent_events
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- ── agent_pending_deliveries
DROP POLICY IF EXISTS "tenant_isolation" ON public.agent_pending_deliveries;
DROP POLICY IF EXISTS "agent_pending_deliveries_owner_read" ON public.agent_pending_deliveries;
CREATE POLICY "agent_pending_deliveries_owner_read" ON public.agent_pending_deliveries
  FOR SELECT TO authenticated USING (user_id = auth.uid());

-- ── flow_settings: the switch itself is the owner's, so it is read-only to the client and written by the
--    server. A permissive `flow_settings_owner_all` (TO public, auth.uid() = user_id) let the agent turn
--    its own automations' auto-send on, which is a decision the owner makes.
DROP POLICY IF EXISTS "flow_settings_owner_all" ON public.flow_settings;
DROP POLICY IF EXISTS "flow_settings_owner_read" ON public.flow_settings;
CREATE POLICY "flow_settings_owner_read" ON public.flow_settings
  FOR SELECT TO authenticated USING (user_id = auth.uid());
