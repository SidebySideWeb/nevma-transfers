-- 0048 Office holds may drop class buffer when staff accept a tight schedule.

-- Replace the 5-arg form with a 6-arg form (last arg optional). Drop first to avoid overload clash.
drop function if exists public.create_office_hold(text, timestamptz, int, uuid, int);

create function public.create_office_hold(
  p_class_key text,
  p_pickup timestamptz,
  p_duration_minutes int,
  p_staff_user uuid,
  p_minutes int default null,
  p_buffer_minutes int default null
)
returns public.slot_holds
language plpgsql
as $$
declare
  c public.vehicle_classes;
  r tstzrange;
  h public.slot_holds;
  buf int;
begin
  if not exists (select 1 from public.staff where user_id = p_staff_user) then
    raise exception 'forbidden: not staff';
  end if;
  select * into c from public.vehicle_classes where key = p_class_key and active for update;
  if not found then
    raise exception 'invalid_request: unknown vehicle class %', p_class_key;
  end if;
  buf := coalesce(p_buffer_minutes, c.buffer_minutes);
  if buf < 0 then
    raise exception 'invalid_request: buffer minutes';
  end if;
  r := public.blocked_range_for(p_pickup, p_duration_minutes, buf);
  if public.class_availability(c.id, r) < 1 then
    raise exception 'unavailable';
  end if;
  insert into public.slot_holds (class_id, visitor_key, blocked_range, expires_at)
  values (
    c.id,
    'office:' || p_staff_user,
    r,
    now() + make_interval(mins => coalesce(p_minutes, public.setting_int('office_link_hold_minutes')))
  )
  returning * into h;
  return h;
end $$;

revoke all on function public.create_office_hold(text, timestamptz, int, uuid, int, int)
  from public, anon, authenticated;
