-- Run once in Supabase SQL Editor for an existing project.
alter table public.activity_records add column if not exists is_draft boolean not null default false;
alter table public.activity_records alter column ended_at drop not null;
alter table public.activity_records drop constraint if exists activity_records_complete_end_check;
alter table public.activity_records add constraint activity_records_complete_end_check check (is_draft or ended_at is not null);
