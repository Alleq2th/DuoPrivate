create extension if not exists pgcrypto;

create table if not exists public.duo_profiles (
  email text primary key,
  display_name text not null check (length(display_name) between 1 and 60),
  avatar_path text not null default '',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);

create table if not exists public.duo_messages (
  id uuid primary key default gen_random_uuid(),
  sender_email text not null references public.duo_profiles(email) on delete cascade,
  message_type text not null check (message_type in ('text', 'image', 'video', 'audio')),
  body text not null default '',
  media_path text not null default '',
  media_name text not null default '',
  view_once boolean not null default false,
  viewed_by text[] not null default '{}',
  created_at timestamptz not null default now()
);

create index if not exists duo_messages_created_at_idx
  on public.duo_messages (created_at desc);

create table if not exists public.duo_notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_email text not null references public.duo_profiles(email) on delete cascade,
  sender_email text not null references public.duo_profiles(email) on delete cascade,
  kind text not null check (kind in ('message', 'voice_call', 'video_call')),
  body text not null default '',
  created_at timestamptz not null default now(),
  read_at timestamptz
);

create table if not exists public.duo_watch_state (
  id smallint primary key default 1 check (id = 1),
  media_url text not null default '',
  media_type text not null default 'youtube' check (media_type in ('youtube', 'video', 'screen')),
  position_seconds double precision not null default 0,
  is_playing boolean not null default false,
  updated_by text references public.duo_profiles(email) on delete set null,
  updated_at timestamptz not null default now()
);

insert into public.duo_watch_state (id)
values (1)
on conflict (id) do nothing;

create table if not exists public.duo_watch_comments (
  id uuid primary key default gen_random_uuid(),
  sender_email text not null references public.duo_profiles(email) on delete cascade,
  body text not null check (length(body) between 1 and 2000),
  video_seconds double precision not null default 0 check (video_seconds >= 0),
  created_at timestamptz not null default now()
);

create index if not exists duo_notifications_inbox_idx
  on public.duo_notifications (recipient_email, created_at desc);
create index if not exists duo_watch_comments_created_at_idx
  on public.duo_watch_comments (created_at asc);

create or replace function public.limit_duo_to_two_profiles()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtext('duo_profiles_limit'));
  if not exists (select 1 from public.duo_profiles where email = new.email)
     and (select count(*) from public.duo_profiles) >= 2 then
    raise exception 'This private space already has its two accounts.';
  end if;
  return new;
end;
$$;

drop trigger if exists duo_profiles_two_account_limit on public.duo_profiles;
create trigger duo_profiles_two_account_limit
  before insert on public.duo_profiles
  for each row execute function public.limit_duo_to_two_profiles();

create or replace function public.prevent_duplicate_duo_display_names()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform pg_advisory_xact_lock(hashtext('duo_profiles_display_names'));
  if exists (
    select 1
    from public.duo_profiles
    where email <> new.email
      and lower(display_name) = lower(new.display_name)
  ) then
    raise exception using
      errcode = '23505',
      message = 'That display name is already in use.';
  end if;
  return new;
end;
$$;

drop trigger if exists duo_profiles_unique_display_name on public.duo_profiles;
create trigger duo_profiles_unique_display_name
  before insert or update of display_name on public.duo_profiles
  for each row execute function public.prevent_duplicate_duo_display_names();

alter table public.duo_profiles enable row level security;
alter table public.duo_messages enable row level security;
alter table public.duo_notifications enable row level security;
alter table public.duo_watch_state enable row level security;
alter table public.duo_watch_comments enable row level security;

revoke all on public.duo_profiles, public.duo_messages, public.duo_notifications,
  public.duo_watch_state, public.duo_watch_comments
  from anon, authenticated;
grant all on public.duo_profiles, public.duo_messages, public.duo_notifications,
  public.duo_watch_state, public.duo_watch_comments
  to service_role;

insert into storage.buckets (id, name, public)
values ('duo-media', 'duo-media', false)
on conflict (id) do nothing;


-- Upgrade existing DuoPrivate installations safely.
alter table public.duo_messages add column if not exists view_once boolean not null default false;
alter table public.duo_messages add column if not exists viewed_by text[] not null default '{}';

create table if not exists public.duo_statuses (
  id uuid primary key default gen_random_uuid(),
  owner_email text not null references public.duo_profiles(email) on delete cascade,
  media_type text not null check (media_type in ('image','video')),
  media_path text not null,
  caption text not null default '',
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '24 hours')
);
create index if not exists duo_statuses_expiry_idx on public.duo_statuses (expires_at desc);
alter table public.duo_statuses enable row level security;
revoke all on public.duo_statuses from anon, authenticated;
grant all on public.duo_statuses to service_role;
