-- Keep ownership, car identity and creation time immutable for ordinary clients.
grant update (filled_at, liters, cost_amount, cost_currency, odometer_km, full_tank)
  on public.fuel_logs to authenticated;

drop policy if exists "Owners can correct fill-ups" on public.fuel_logs;
create policy "Owners can correct fill-ups" on public.fuel_logs
  for update to authenticated
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and exists (select 1 from public.cars c where c.id = car_id and c.user_id = auth.uid())
    and (not full_tank or odometer_km is not null)
  );

-- Apply the same rule on inserts without rewriting legacy records.
alter table public.fuel_logs
  add constraint full_tank_needs_odometer
  check (not full_tank or odometer_km is not null) not valid;
