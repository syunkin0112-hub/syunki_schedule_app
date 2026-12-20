-- Run in Supabase SQL Editor after the owner has created an Auth account.
-- If there are multiple Auth users, set owner_email below to the owner's email.
begin;
create schema if not exists yohaku_private;
revoke all on schema yohaku_private from public, anon, authenticated;
create table if not exists yohaku_private.app_owner (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null unique references auth.users(id) on delete cascade
);
alter table yohaku_private.app_owner enable row level security;
revoke all on yohaku_private.app_owner from public, anon, authenticated;
do $$
declare
  owner_email text := '';
  match_count integer;
  selected_id uuid;
begin
  if not exists (select 1 from yohaku_private.app_owner) then
    select count(*), min(id::text)::uuid into match_count, selected_id
      from auth.users where owner_email = '' or lower(email) = lower(owner_email);
    if match_count <> 1 then
      raise exception 'Exactly one owner must match. Set owner_email to the owner email and run again.';
    end if;
    insert into yohaku_private.app_owner (user_id) values (selected_id);
  end if;
end $$;
create or replace function public.yohaku_access_allowed()
returns boolean language sql stable security definer set search_path = ''
as $$ select exists (select 1 from yohaku_private.app_owner where user_id = (select auth.uid())) $$;
revoke all on function public.yohaku_access_allowed() from public;
grant execute on function public.yohaku_access_allowed() to anon, authenticated;
do $$
declare table_name text;
begin
  foreach table_name in array array['profiles','hobbies','schedule_rules','schedule_exceptions','activity_records','media_assets'] loop
    execute format('drop policy if exists yohaku_owner_gate on public.%I', table_name);
    execute format('create policy yohaku_owner_gate on public.%I as restrictive for all to public using ((select public.yohaku_access_allowed())) with check ((select public.yohaku_access_allowed()))', table_name);
  end loop;
end $$;
drop policy if exists yohaku_storage_gate on storage.objects;
create policy yohaku_storage_gate on storage.objects as restrictive for all to public
  using (bucket_id <> 'activity-media' or (select public.yohaku_access_allowed()))
  with check (bucket_id <> 'activity-media' or (select public.yohaku_access_allowed()));
notify pgrst, 'reload schema';
commit;
