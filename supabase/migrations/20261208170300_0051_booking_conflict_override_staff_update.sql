-- 0051 Staff may set the admin time-conflict override audit columns on assignment.

grant update (overridden_conflict, conflict_overridden_by, conflict_overridden_at)
  on public.bookings to authenticated;
