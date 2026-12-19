-- Existing records have unknown tank levels. Never infer a full tank.
alter table public.fuel_logs add column if not exists full_tank boolean not null default false;
