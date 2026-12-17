-- Run this once in Supabase SQL Editor for an existing project.
-- Stores the selected shared activity category on each activity record.

alter table public.activity_records
  add column if not exists activity_category text;

alter table public.activity_records
  drop constraint if exists activity_records_activity_category_check;
alter table public.activity_records
  add constraint activity_records_activity_category_check
  check (activity_category is null or activity_category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other'));
