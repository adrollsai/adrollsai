-- Delivery status for every outbound WhatsApp message, not just broadcasts.
--
-- WHY
-- ---
-- "Meta accepted it" is not "it arrived". A Cloud API send returns a `wamid` and `message_status:
-- accepted`; delivery, read and failure each arrive LATER on the webhook as a `statuses` event. The app
-- only recorded those for broadcast recipients, so a one-off template send left no trace of what happened
-- next — and the agent (correctly, from the data it had) could only ever say "accepted".
--
-- Measured 2026-11-29: a template with an image was accepted (`wa_id` present, so the recipient is a real
-- WhatsApp account), the owner received nothing, and there was nowhere to look for the reason. The answer
-- was in a `console.error` in a serverless log that had already rotated.
--
-- `meta_message_id` is the join key: without storing the wamid, a status callback cannot be attributed to
-- the message it describes.

alter table public.whatsapp_messages
  add column if not exists meta_message_id text,
  add column if not exists delivery_status text,
  add column if not exists delivery_error text,
  add column if not exists delivery_at timestamptz;

create index if not exists whatsapp_messages_meta_message_id_idx
  on public.whatsapp_messages (meta_message_id);

comment on column public.whatsapp_messages.delivery_status is
  'accepted | sent | delivered | read | failed — from Meta webhook statuses, matched by meta_message_id.';
comment on column public.whatsapp_messages.delivery_error is
  'Meta error code and reason when delivery_status = failed (e.g. 131049 marketing frequency cap).';
