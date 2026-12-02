-- Adds daily caps for the Trip Planner estimate and the Car Onboarding spec lookup.
-- To be run by the developer in the Supabase SQL editor, so it is NOT in the
-- project's migration history (there is no version number).
-- Apply the files in this folder in filename order — see README.md, "Database setup".
-- ----------------------------------------------------------------------------------
-- Data only, no schema change. Two new api_limits rows, same columns as the existing
-- 'advisor' and 'camera' rows: 40 per user per day each, and global_daily NULL (no
-- feature-wide cap; the global trigger still counts them, never blocks).
--
-- These rows must exist BEFORE the backend that calls enforce_usage for
-- 'trip_estimate' / 'spec_lookup' is deployed: the usage triggers refuse every
-- attempt at a feature with no row (see 2026-10-20_ai_camera_usage_limits.sql), which
-- would block every trip estimate and silently empty every spec lookup.
--
-- Safe to run twice: an existing row is left untouched (on conflict do nothing).
--
-- Undo — ONLY after the backend that calls these features has been reverted, or the
-- delete blocks every trip estimate (api_usage / api_usage_global counter rows for
-- these features may be left behind; they are harmless):
--   delete from public.api_limits where feature in ('trip_estimate', 'spec_lookup');

insert into public.api_limits (feature, per_user_daily, global_daily) values
  ('trip_estimate', 40, null),
  ('spec_lookup', 40, null)
on conflict (feature) do nothing;
