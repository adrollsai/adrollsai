-- What state is this account's WhatsApp connection actually in?
--
-- WHY
-- ---
-- `whatsapp_connected_at` only records that onboarding finished. It cannot express the three states that
-- actually exist in production, all of which look identical in the app today:
--
--   connected    a real number, app subscribed, can message customers
--   test_number  Meta's shared test number (+1 555 …) — 11 accounts sit on this and believe they are live
--   no_number    a WABA with no usable number (the empty shells repeated signups create)
--   broken       the stored token is expired or lacks permission (2 accounts right now)
--
-- The column is advisory, not a gate: nothing reads it to allow or deny a send. It exists so the app, the
-- agent and an operator can answer "is this account's WhatsApp working?" without calling Meta.

alter table public.profiles
  add column if not exists whatsapp_connection_state text,
  add column if not exists whatsapp_connection_note text;

comment on column public.profiles.whatsapp_connection_state is
  'connected | test_number | no_number | broken — last observed state of this account''s WhatsApp connection.';
comment on column public.profiles.whatsapp_connection_note is
  'Human-readable reason, e.g. "Meta test number — cannot message customers" or "token expired on …".';
