-- 0049 Staff may shrink bookings.blocked_range for tight-schedule assignment overrides.

grant update (blocked_range) on public.bookings to authenticated;
