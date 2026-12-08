-- 0050 Admin-only manual booking time-conflict override with audit trail.
-- Rerunnable: IF NOT EXISTS / drop-if-exists.

alter table public.bookings
  add column if not exists overridden_conflict boolean not null default false,
  add column if not exists conflict_overridden_by uuid references auth.users(id),
  add column if not exists conflict_overridden_at timestamptz;

do $$
begin
  if not exists (
    select 1
      from pg_constraint
     where conname = 'bookings_conflict_override_audit'
       and conrelid = 'public.bookings'::regclass
  ) then
    alter table public.bookings
      add constraint bookings_conflict_override_audit check (
        (not overridden_conflict and conflict_overridden_by is null and conflict_overridden_at is null)
        or
        (overridden_conflict and conflict_overridden_by is not null and conflict_overridden_at is not null)
      );
  end if;
end
$$;

alter table public.bookings drop constraint if exists bookings_no_vehicle_overlap;
alter table public.bookings drop constraint if exists bookings_no_driver_overlap;

create or replace function public.bookings_block_time_conflicts()
returns trigger
language plpgsql
as $$
begin
  if new.status in ('pending', 'confirmed', 'assigned') then
    if new.vehicle_id is not null
       and coalesce(new.overridden_conflict, false) is not true
       and exists (
         select 1
           from public.bookings b
          where b.id <> new.id
            and b.vehicle_id = new.vehicle_id
            and b.status in ('pending', 'confirmed', 'assigned')
            and b.blocked_range && new.blocked_range
       ) then
      raise exception using errcode = '23P01', message = 'vehicle_overlap';
    end if;

    if new.driver_id is not null
       and coalesce(new.overridden_conflict, false) is not true
       and exists (
         select 1
           from public.bookings b
          where b.id <> new.id
            and b.driver_id = new.driver_id
            and b.status in ('pending', 'confirmed', 'assigned')
            and b.blocked_range && new.blocked_range
       ) then
      raise exception using errcode = '23P01', message = 'driver_overlap';
    end if;
  end if;

  return new;
end
$$;

drop trigger if exists bookings_block_time_conflicts on public.bookings;
drop trigger if exists bookings_z_time_conflicts on public.bookings;
create trigger bookings_z_time_conflicts
before insert or update of vehicle_id, driver_id, blocked_range, status, overridden_conflict
on public.bookings
for each row
execute function public.bookings_block_time_conflicts();
