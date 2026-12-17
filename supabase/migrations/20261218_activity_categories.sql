-- Run this once in Supabase SQL Editor for an existing project.
-- Adds schedule activity categories and allows book and ChatGPT media categories.

alter table public.schedule_rules
  add column if not exists activity_category text;

alter table public.schedule_rules
  drop constraint if exists schedule_rules_activity_category_check;
alter table public.schedule_rules
  add constraint schedule_rules_activity_category_check
  check (activity_category is null or activity_category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other'));

alter table public.schedule_exceptions
  add column if not exists activity_category text;

alter table public.schedule_exceptions
  drop constraint if exists schedule_exceptions_activity_category_check;
alter table public.schedule_exceptions
  add constraint schedule_exceptions_activity_category_check
  check (activity_category is null or activity_category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other'));

alter table public.media_assets
  drop constraint if exists media_assets_category_check;
alter table public.media_assets
  add constraint media_assets_category_check
  check (category in ('blender', 'icono', 'game', 'chatgpt', 'book', 'photo', 'other'));
