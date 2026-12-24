-- DuoPrivate interface refresh migration
-- Run this once in Supabase SQL Editor.

alter table public.duo_messages
  add column if not exists view_once boolean not null default false;

alter table public.duo_messages
  add column if not exists viewed_by text[] not null default '{}';

create table if not exists public.duo_statuses (
  id uuid primary key default gen_random_uuid(),
  owner_email text not null references public.duo_profiles(email) on delete cascade,
  media_type text not null check (media_type in ('image', 'video')),
  media_path text not null,
  caption text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);

create index if not exists duo_statuses_expiry_idx
  on public.duo_statuses (expires_at desc);

alter table public.duo_statuses enable row level security;
revoke all on public.duo_statuses from anon, authenticated;
grant all on public.duo_statuses to service_role;
