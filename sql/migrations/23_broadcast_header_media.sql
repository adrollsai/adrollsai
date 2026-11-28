-- 23_broadcast_header_media.sql
--
-- WHAT THIS IS FOR
-- A WhatsApp template with an IMAGE, VIDEO or DOCUMENT header REQUIRES that media at send time. The
-- composer let the owner pick the picture, sent it in the request — and the create route read it into a
-- variable it never used. Nothing stored it, so the sender had to guess, and its guesses were:
--
--   1. the most recent `whatsapp_messages.media_url` whose text mentioned the template name, with NO
--      user filter — another tenant's picture could be attached to this tenant's campaign;
--   2. the header image of a saved flow for that template;
--   3. a hardcoded Nobogent artwork URL, or the account avatar.
--
-- Measured on production: an owner selected the AI CEO webinar poster, launched 1,336 messages, and
-- every one of them went out with a robot illustration from the fallback instead. A wrong picture in a
-- broadcast is worse than no broadcast: it is unrecoverable once delivered.
--
-- So the chosen media is stored on the campaign, and the sender uses exactly that.

ALTER TABLE public.whatsapp_broadcasts
  ADD COLUMN IF NOT EXISTS header_media_url TEXT;

COMMENT ON COLUMN public.whatsapp_broadcasts.header_media_url IS
  'The exact header media URL the owner chose for this campaign. NULL means none was chosen, which the sender treats as an error for a template that requires one.';
