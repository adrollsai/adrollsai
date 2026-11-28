-- 22_broadcast_variable_mappings.sql
--
-- WHAT THIS IS FOR
-- A WhatsApp template can carry placeholders ({{1}}, {{2}}, {{3}}) that have to be filled per
-- recipient at send time. The composer let the owner choose what each placeholder should contain —
-- a name, a project, a price — and then threw that choice away, because there was nowhere to store
-- it. The worker filled {{1}} with the name, {{2}} with the project title and {{3}} with the business
-- name no matter what had been chosen, so any template whose second placeholder was an offer or a
-- price sent the wrong sentence to every recipient.
--
-- This adds the column the mapping needs. NULL means "no mapping was chosen", and the worker falls
-- back to the historical defaults (name, project, business name), so rows written before this
-- migration keep behaving exactly as they did.
--
-- SHAPE
--   { "1": "name", "2": "property_title", "3": "business_name" }
-- The keys are the placeholder numbers as strings; the values are one of the fields the worker can
-- read from a lead: name, phone, email, property_title, business_name, csv_audience, pipeline_stage.
-- It is jsonb rather than a text column so a future placeholder field can be added without parsing.

ALTER TABLE public.whatsapp_broadcasts
  ADD COLUMN IF NOT EXISTS variable_mappings JSONB;

COMMENT ON COLUMN public.whatsapp_broadcasts.variable_mappings IS
  'Per-placeholder field mapping for the template body, e.g. {"1":"name","2":"property_title"}. NULL = the legacy defaults.';
