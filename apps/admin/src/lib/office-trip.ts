import type { SupabaseClient } from '@supabase/supabase-js';
import { applyCompanyDiscount, companyBasePrice } from '@tem/pricing';
import type { Database } from './database.types';
import { athensLocalToInstant } from './time';

/**
 * Read-only trip helpers for the New booking form. They use the signed-in staff session (RLS),
 * never the service role. The price shown here is a hint: the web app recomputes it on create.
 */
type Db = SupabaseClient<Database>;

export type TripInput = {
  pickupLocal: string;
  type: 'transfer' | 'hourly';
  /** Required for the classic zone path; places-only trips use simulateQuote in the form. */
  fromZone?: string;
  toZone?: string;
  hours?: number;
  passengers: number;
  luggage: number;
  /** B9: show this company's fixed price or discount instead of the public list price. */
  companyId?: string;
};

export type ClassOffer = {
  key: string;
  name: string;
  free: number;
  /** Price list base for this trip, or null when no price is set. */
  priceCents: number | null;
  fits: boolean;
  maxPassengers: number;
  maxLuggage: number;
};

export type ExtraOffer = { code: string; name: string; priceCents: number };

export class TripError extends Error {}

/** Postgres range literal for [start, end). */
export function rangeLiteral(start: Date, end: Date): string {
  return `[${start.toISOString()},${end.toISOString()})`;
}

export function tripRange(pickup: Date, durationMinutes: number, bufferMinutes: number): string {
  const ms = 60_000;
  return rangeLiteral(
    new Date(pickup.getTime() - bufferMinutes * ms),
    new Date(pickup.getTime() + (durationMinutes + bufferMinutes) * ms),
  );
}

export async function tripDuration(
  supabase: Db,
  input: Pick<TripInput, 'type' | 'fromZone' | 'toZone' | 'hours'>,
): Promise<{ durationMinutes: number; fromId: string; toId: string | null }> {
  if (!input.fromZone) throw new TripError('Choose the pick-up zone');
  const { data: zones } = await supabase
    .from('zones')
    .select('id, code')
    .in('code', [input.fromZone, ...(input.toZone ? [input.toZone] : [])])
    .eq('active', true);
  const from = zones?.find((z) => z.code === input.fromZone);
  if (!from) throw new TripError('Unknown pick-up zone');
  if (input.type === 'hourly') {
    if (!input.hours || input.hours < 1) throw new TripError('Choose the number of hours');
    return { durationMinutes: input.hours * 60, fromId: from.id, toId: null };
  }
  const to = zones?.find((z) => z.code === input.toZone);
  if (!to || to.id === from.id) throw new TripError('Choose a different drop-off zone');
  const { data: route } = await supabase
    .from('zone_routes')
    .select('duration_minutes')
    .eq('from_zone_id', from.id)
    .eq('to_zone_id', to.id)
    .maybeSingle();
  if (!route) throw new TripError('No route between these zones');
  return { durationMinutes: route.duration_minutes, fromId: from.id, toId: to.id };
}

/** Free vehicles per active class for the trip window (buffers included) plus its list price. */
export async function classAvailabilityForTrip(
  supabase: Db,
  input: TripInput,
): Promise<{ durationMinutes: number; classes: ClassOffer[]; extras: ExtraOffer[] }> {
  let pickup: Date;
  try {
    pickup = athensLocalToInstant(input.pickupLocal);
  } catch {
    throw new TripError('Invalid Athens date/time');
  }
  const trip = await tripDuration(supabase, input);

  const [classesRes, pricesRes, ratesRes, extrasRes] = await Promise.all([
    supabase
      .from('vehicle_classes')
      .select('id, key, name, max_passengers, max_luggage, buffer_minutes')
      .eq('active', true)
      .order('sort_order')
      .order('name'),
    trip.toId
      ? supabase
          .from('zone_prices')
          .select('class_id, price_cents')
          .eq('from_zone_id', trip.fromId)
          .eq('to_zone_id', trip.toId)
      : Promise.resolve({ data: [] as { class_id: string; price_cents: number }[] }),
    supabase.from('hourly_rates').select('class_id, price_per_hour_cents, min_hours, max_hours'),
    supabase
      .from('extras')
      .select('code, name, price_cents')
      .eq('active', true)
      .order('price_cents', { ascending: false }),
  ]);

  // B9: same rule as the web app: a fixed company price beats the discount; extras are not discounted.
  let discountPct = 0;
  const fixedByKey: Record<string, number> = {};
  if (input.companyId) {
    const db = supabase as unknown as SupabaseClient;
    const [{ data: co }, { data: rows }] = await Promise.all([
      db.from('companies').select('discount_pct').eq('id', input.companyId).eq('active', true).maybeSingle(),
      (() => {
        let q = db
          .from('company_prices')
          .select('class_id, price_cents')
          .eq('company_id', input.companyId!)
          .eq('booking_type', input.type);
        if (input.type === 'transfer') q = q.eq('from_zone_id', trip.fromId).eq('to_zone_id', trip.toId!);
        return q;
      })(),
    ]);
    discountPct = Number(co?.discount_pct) || 0;
    for (const r of (rows ?? []) as { class_id: string; price_cents: number }[]) {
      const key = classesRes.data?.find((c) => c.id === r.class_id)?.key;
      if (key) fixedByKey[key] = r.price_cents;
    }
  }

  const classes: ClassOffer[] = await Promise.all(
    (classesRes.data ?? []).map(async (c) => {
      const range = tripRange(pickup, trip.durationMinutes, c.buffer_minutes);
      const { data: free } = await supabase.rpc('class_availability', {
        p_class_id: c.id,
        p_range: range,
      });
      let priceCents: number | null = null;
      if (input.type === 'transfer') {
        priceCents = pricesRes.data?.find((p) => p.class_id === c.id)?.price_cents ?? null;
      } else {
        const r = ratesRes.data?.find((x) => x.class_id === c.id);
        if (r && input.hours && input.hours >= r.min_hours && input.hours <= r.max_hours) {
          priceCents = r.price_per_hour_cents * input.hours;
        }
      }
      if (input.companyId && priceCents != null) {
        const fixed = companyBasePrice(fixedByKey, c.key);
        priceCents =
          fixed != null ? fixed * (input.type === 'hourly' ? (input.hours ?? 1) : 1) : applyCompanyDiscount(priceCents, discountPct).cents;
      }
      return {
        key: c.key,
        name: c.name,
        free: free ?? 0,
        priceCents,
        fits: c.max_passengers >= input.passengers && c.max_luggage >= input.luggage,
        maxPassengers: c.max_passengers,
        maxLuggage: c.max_luggage,
      };
    }),
  );

  return {
    durationMinutes: trip.durationMinutes,
    classes,
    extras: (extrasRes.data ?? []).map((e) => ({
      code: e.code,
      name: e.name,
      priceCents: e.price_cents,
    })),
  };
}

/** Hard trip window vs soft buffer padding (office confirm-before-proceed). */
export type VehicleConflict = 'none' | 'buffer' | 'busy';

export type VehicleOffer = {
  id: string;
  label: string;
  /** Selectable unless conflict === 'busy'. */
  free: boolean;
  conflict: VehicleConflict;
};

export function classifyVehicleConflict(
  coreOverlaps: boolean,
  bufferOverlaps: boolean,
): VehicleConflict {
  if (coreOverlaps) return 'busy';
  if (bufferOverlaps) return 'buffer';
  return 'none';
}

/**
 * Active vehicles of a class for the trip window.
 * `busy` = core trip overlap (or a blocked slot); `buffer` = only class buffer / padding clash.
 * ponytail: reads bookings and blocks in code; fine for a small fleet.
 */
export async function freeVehiclesForClass(
  supabase: Db,
  input: { classKey: string; pickupLocal: string; durationMinutes: number },
): Promise<VehicleOffer[]> {
  let pickup: Date;
  try {
    pickup = athensLocalToInstant(input.pickupLocal);
  } catch {
    throw new TripError('Invalid Athens date/time');
  }
  const { data: cls } = await supabase
    .from('vehicle_classes')
    .select('id, buffer_minutes')
    .eq('key', input.classKey)
    .eq('active', true)
    .maybeSingle();
  if (!cls) throw new TripError('Unknown vehicle class');
  const coreRange = tripRange(pickup, input.durationMinutes, 0);
  const bufferRange = tripRange(pickup, input.durationMinutes, cls.buffer_minutes);
  const { data: vehicles } = await supabase
    .from('vehicles')
    .select('id, label')
    .eq('class_id', cls.id)
    .eq('status', 'active')
    .order('label');
  const ids = (vehicles ?? []).map((v) => v.id);
  if (!ids.length) return [];

  // Load candidates by buffer overlap, then classify hard vs soft using each booking's real trip.
  const [{ data: overlapRows }, { data: blocks }] = await Promise.all([
    supabase
      .from('bookings')
      .select('vehicle_id, status, hold_expires_at, pickup_at, duration_minutes')
      .in('vehicle_id', ids)
      .in('status', ['pending', 'confirmed', 'assigned'])
      .filter('blocked_range', 'ov', bufferRange),
    supabase
      .from('blocked_slots')
      .select('vehicle_id')
      .in('vehicle_id', ids)
      .filter('range', 'ov', coreRange),
  ]);
  const now = Date.now();
  const coreBusy = new Set<string>();
  const bufferBusy = new Set<string>();
  const coreStart = pickup.getTime();
  const coreEnd = coreStart + input.durationMinutes * 60_000;
  for (const b of overlapRows ?? []) {
    const live =
      b.status !== 'pending' || (b.hold_expires_at && new Date(b.hold_expires_at).getTime() > now);
    if (!live || !b.vehicle_id) continue;
    bufferBusy.add(b.vehicle_id);
    const theirStart = new Date(b.pickup_at).getTime();
    const theirEnd = theirStart + Number(b.duration_minutes) * 60_000;
    if (coreStart < theirEnd && theirStart < coreEnd) coreBusy.add(b.vehicle_id);
  }
  for (const s of blocks ?? []) coreBusy.add(s.vehicle_id);

  return (vehicles ?? []).map((v) => {
    const conflict = classifyVehicleConflict(coreBusy.has(v.id), bufferBusy.has(v.id));
    return { id: v.id, label: v.label, free: conflict !== 'busy', conflict };
  });
}
