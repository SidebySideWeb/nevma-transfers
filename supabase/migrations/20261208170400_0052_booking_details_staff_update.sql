-- 0052 Staff may edit booking details on the booking page (no price recalculation).
-- Does not drop or rewrite rows; only grants UPDATE on existing columns.

grant update (
  pickup_at,
  class_id,
  flight_number,
  customer_name,
  customer_phone,
  vehicle_auto_assigned
) on public.bookings to authenticated;
