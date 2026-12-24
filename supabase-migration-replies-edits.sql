-- DuoPrivate message replies and 15-minute editing
-- Run once in Supabase SQL Editor.

alter table public.duo_messages
  add column if not exists reply_to_id text;

alter table public.duo_messages
  add column if not exists reply_to_body text;

alter table public.duo_messages
  add column if not exists reply_to_sender text;

alter table public.duo_messages
  add column if not exists edited_at timestamptz;
