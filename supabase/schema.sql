-- 余白: initial Supabase schema (not wired to the local prototype yet)
-- Apply in a fresh Supabase project after reviewing the SQL in the dashboard.

create extension if not exists pgcrypto;

create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  timezone text not null default 'UTC',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.hobbies (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  color text not null default '#a58aff',
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  unique (id, user_id)
);

create table if not exists public.schedule_rules (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  hobby_id uuid references public.hobbies(id) on delete set null,
  activity_category text check (activity_category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other')),
  title text not null check (char_length(title) between 1 and 80),
  repeat text not null check (repeat in ('weekly', 'once')),
  weekday smallint check (weekday between 0 and 6),
  scheduled_date date,
  start_time time,
  end_time time,
  is_free_day boolean not null default false,
  active_from date,
  active_until date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((repeat = 'weekly' and weekday is not null and scheduled_date is null) or (repeat = 'once' and weekday is null and scheduled_date is not null)),
  check (start_time is null or end_time is null or end_time > start_time),
  unique (id, user_id)
);

create table if not exists public.schedule_exceptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  rule_id uuid not null references public.schedule_rules(id) on delete cascade,
  occurrence_date date not null,
  action text not null check (action in ('skip', 'override')),
  title text,
  hobby_id uuid references public.hobbies(id) on delete set null,
  activity_category text check (activity_category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other')),
  start_time time,
  end_time time,
  is_free_day boolean,
  created_at timestamptz not null default now(),
  unique (rule_id, occurrence_date),
  check (start_time is null or end_time is null or end_time > start_time)
);

create table if not exists public.activity_records (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  hobby_id uuid references public.hobbies(id) on delete set null,
  activity_category text check (activity_category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other')),
  schedule_rule_id uuid references public.schedule_rules(id) on delete set null,
  title text not null check (char_length(title) between 1 and 100),
  started_at timestamptz not null,
  ended_at timestamptz,
  is_draft boolean not null default false,
  reflection text not null default '' check (char_length(reflection) <= 4000),
  advice text not null default '' check (char_length(advice) <= 8000),
  planned_title text not null default '',
  planned_start_at timestamptz,
  planned_end_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (is_draft or ended_at is not null),
  check (ended_at > started_at),
  unique (id, user_id)
);

create table if not exists public.media_assets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  record_id uuid references public.activity_records(id) on delete set null,
  object_path text not null unique,
  file_name text not null default '',
  mime_type text not null,
  byte_size bigint not null default 0 check (byte_size >= 0),
  category text not null default 'photo' check (category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other')),
  caption text not null default '' check (char_length(caption) <= 200),
  captured_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

-- Create one private profile row for every newly registered account.
create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'display_name', ''))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_profile on auth.users;
create trigger on_auth_user_created_profile
  after insert on auth.users
  for each row execute function public.create_profile_for_new_user();

-- RLS is backed by relationship checks so an owner cannot attach another
-- account's hobby, schedule, or record by guessing a UUID.
create or replace function public.check_schedule_rule_hobby_owner()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.hobby_id is not null and not exists (
    select 1 from public.hobbies where id = new.hobby_id and user_id = new.user_id
  ) then raise exception 'hobby must belong to the same user'; end if;
  return new;
end;
$$;

create or replace function public.check_schedule_exception_owner()
returns trigger language plpgsql set search_path = public as $$
begin
  if not exists (select 1 from public.schedule_rules where id = new.rule_id and user_id = new.user_id)
    then raise exception 'schedule rule must belong to the same user'; end if;
  if new.hobby_id is not null and not exists (
    select 1 from public.hobbies where id = new.hobby_id and user_id = new.user_id
  ) then raise exception 'hobby must belong to the same user'; end if;
  return new;
end;
$$;

create or replace function public.check_activity_record_owner()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.hobby_id is not null and not exists (
    select 1 from public.hobbies where id = new.hobby_id and user_id = new.user_id
  ) then raise exception 'hobby must belong to the same user'; end if;
  if new.schedule_rule_id is not null and not exists (
    select 1 from public.schedule_rules where id = new.schedule_rule_id and user_id = new.user_id
  ) then raise exception 'schedule rule must belong to the same user'; end if;
  return new;
end;
$$;

create or replace function public.check_media_record_owner()
returns trigger language plpgsql set search_path = public as $$
begin
  if left(new.object_path, char_length(new.user_id::text) + 1) <> (new.user_id::text || '/') then
    raise exception 'object path must start with the owning user id';
  end if;
  if new.record_id is not null and not exists (
    select 1 from public.activity_records where id = new.record_id and user_id = new.user_id
  ) then raise exception 'activity record must belong to the same user'; end if;
  return new;
end;
$$;

drop trigger if exists schedule_rule_hobby_owner on public.schedule_rules;
create trigger schedule_rule_hobby_owner before insert or update of user_id, hobby_id on public.schedule_rules
  for each row execute function public.check_schedule_rule_hobby_owner();
drop trigger if exists schedule_exception_owner on public.schedule_exceptions;
create trigger schedule_exception_owner before insert or update of user_id, rule_id, hobby_id on public.schedule_exceptions
  for each row execute function public.check_schedule_exception_owner();
drop trigger if exists activity_record_owner on public.activity_records;
create trigger activity_record_owner before insert or update of user_id, hobby_id, schedule_rule_id on public.activity_records
  for each row execute function public.check_activity_record_owner();
drop trigger if exists media_record_owner on public.media_assets;
create trigger media_record_owner before insert or update of user_id, record_id, object_path on public.media_assets
  for each row execute function public.check_media_record_owner();

create index if not exists hobbies_owner_sort on public.hobbies(user_id, sort_order);
create index if not exists schedule_rules_owner_day on public.schedule_rules(user_id, weekday, start_time);
create index if not exists schedule_exceptions_owner_date on public.schedule_exceptions(user_id, occurrence_date);
create index if not exists activity_records_owner_started on public.activity_records(user_id, started_at desc);
create index if not exists media_assets_owner_captured on public.media_assets(user_id, captured_at desc);
create index if not exists media_assets_record on public.media_assets(record_id);

grant select, insert, update, delete on public.profiles, public.hobbies, public.schedule_rules,
  public.schedule_exceptions, public.activity_records, public.media_assets to authenticated;

alter table public.profiles enable row level security;
alter table public.hobbies enable row level security;
alter table public.schedule_rules enable row level security;
alter table public.schedule_exceptions enable row level security;
alter table public.activity_records enable row level security;
alter table public.media_assets enable row level security;

drop policy if exists "profile owner access" on public.profiles;
create policy "profile owner access" on public.profiles for all to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

drop policy if exists "hobby owner access" on public.hobbies;
create policy "hobby owner access" on public.hobbies for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "schedule rule owner access" on public.schedule_rules;
create policy "schedule rule owner access" on public.schedule_rules for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "schedule exception owner access" on public.schedule_exceptions;
create policy "schedule exception owner access" on public.schedule_exceptions for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "activity record owner access" on public.activity_records;
create policy "activity record owner access" on public.activity_records for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

drop policy if exists "media asset owner access" on public.media_assets;
create policy "media asset owner access" on public.media_assets for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('activity-media', 'activity-media', false, 10485760, array['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/avif', 'image/gif', 'image/bmp', 'image/tiff'])
on conflict (id) do update set public = false, file_size_limit = 10485760, allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "private media owner read" on storage.objects;
create policy "private media owner read" on storage.objects for select to authenticated
  using (bucket_id = 'activity-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "private media owner insert" on storage.objects;
create policy "private media owner insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'activity-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "private media owner update" on storage.objects;
create policy "private media owner update" on storage.objects for update to authenticated
  using (bucket_id = 'activity-media' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'activity-media' and (storage.foldername(name))[1] = (select auth.uid())::text);

drop policy if exists "private media owner delete" on storage.objects;
create policy "private media owner delete" on storage.objects for delete to authenticated
  using (bucket_id = 'activity-media' and (storage.foldername(name))[1] = (select auth.uid())::text);
