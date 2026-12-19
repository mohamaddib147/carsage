-- Fuel accuracy: the gasoline grade the owner actually buys (95 or 98), so the Fuel Log, its price checks and
-- Trip Planner use the right weekly price instead of always assuming 95. Null means "not chosen" and keeps the
-- old default (95). Diesel and electric cars ignore it: their fuel_type already decides the price.
-- Additive only. The cars table has table-level grants and owner-scoped RLS, so no new grant or policy is needed.
alter table public.cars add column if not exists preferred_fuel_grade text;

alter table public.cars
  add constraint cars_preferred_fuel_grade_check
  check (preferred_fuel_grade is null or preferred_fuel_grade in ('95_octane', '98_octane'));
