import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { features } from '@tem/features';
import { parsePlace, placeColumns, PlacesError } from '@tem/places';
import { applyCompanyDiscount, companyBasePrice } from '@tem/pricing';
import { assertLeadTime, localToInstant, toIsoWithOffset } from '../booking/time';
import { BookingError } from '../booking/types';
import { rejectMoneyFields } from '../booking/validation';
import { assertOnAccountAllowed, loadCompanyPriceMap } from './corporate';
import { bookingDb } from './db';
import { mapPgBookingError } from './http';
import { getPaymentProvider } from './payments';
import { getSettings } from './settings';
import { quoteTrip, quoteTripFromPlaces, sumExtras } from './trip-quote';

const placePayload = z
  .object({ placeId: z.string().min(10), lat: z.number(), lng: z.number() })
  .strict()
  .optional();

/** Viva checkout/v2 paymentTimeout accepted examples go up to 65535 s (~18.2 h). Cap holds to that. */
export const VIVA_MAX_PAYMENT_TIMEOUT_SECONDS = 65535;

const pickupLocal = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
const OfflineMethod = z.enum(['cash', 'bank_transfer', 'on_account']);

const OfficeBookingBody = z
  .object({
    idempotencyKey: z.uuid(),
    staffUserId: z.uuid(),
    customer: z
      .object({
        name: z.string().min(1),
        /** Optional for walk-in / phone office bookings; required when emailing or payment link. */
        email: z.union([z.literal(''), z.email()]).default(''),
        phone: z.string().min(1),
      })
      .strict(),
    bookingType: z.enum(['transfer', 'hourly']),
    classKey: z.string().min(1),
    /** Optional when distance pricing + Places pins are set. */
    fromZone: z.string().min(1).optional(),
    toZone: z.string().min(1).optional(),
    hours: z.number().int().positive().optional(),
    pickupLocal,
    pickupAddress: z.string().min(1),
    dropoffAddress: z.string().min(1).optional(),
    pickupPlace: placePayload,
    dropoffPlace: placePayload,
    flightNumber: z.string().optional(),
    passengers: z.number().int().positive(),
    luggage: z.number().int().nonnegative(),
    extras: z.array(z.string().min(1)).default([]),
    vehicleId: z.uuid().optional(),
    invoice: z
      .object({
        company: z.string().min(1),
        vat: z.string().min(1),
        taxOffice: z.string().min(1),
        address: z.string().min(1),
      })
      .strict()
      .optional(),
    notes: z.string().optional(),
    /** Optional travel voucher code (office / partners); max 64 chars. */
    voucherCode: z
      .string()
      .trim()
      .max(64)
      .optional()
      .transform((v) => (v ? v : undefined)),
    priceOverrideCents: z.number().int().nonnegative().optional(),
    priceOverrideReason: z.string().optional(),
    payment: z.enum(['link', 'offline_paid', 'offline_collect']),
    offlineMethod: OfflineMethod.optional(),
    /** B9: company account; its fixed price or discount replaces the public list price. */
    companyId: z.uuid().optional(),
    emailCustomer: z.boolean().default(true),
    /**
     * Staff confirmed a tight schedule (buffer / estimated transfer padding clash).
     * Hold + booking use buffer 0 so only the real trip window is reserved.
     */
    acceptTightSchedule: z.boolean().optional(),
    /** Staff explicitly accepts a real time overlap on manual create. */
    allowTimeOverride: z.boolean().optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const zonesOk = Boolean(v.fromZone) && (v.bookingType === 'hourly' || Boolean(v.toZone));
    const placesOk =
      Boolean(v.pickupPlace) && (v.bookingType === 'hourly' || Boolean(v.dropoffPlace));
    if (!zonesOk && !placesOk) {
      ctx.addIssue({
        code: 'custom',
        message: 'zones_or_places_required',
        path: [v.fromZone ? 'toZone' : 'fromZone'],
      });
    }
    if (v.bookingType === 'transfer' && zonesOk && !v.toZone) {
      ctx.addIssue({ code: 'custom', message: 'toZone required', path: ['toZone'] });
    }
    if (v.bookingType === 'hourly' && v.hours == null) {
      ctx.addIssue({ code: 'custom', message: 'hours required', path: ['hours'] });
    }
    if (v.payment !== 'link' && !v.offlineMethod) {
      ctx.addIssue({ code: 'custom', message: 'offlineMethod required', path: ['offlineMethod'] });
    }
    if (v.bookingType === 'hourly' && v.dropoffPlace) {
      ctx.addIssue({
        code: 'custom',
        message: 'dropoff place not allowed on hourly',
        path: ['dropoffPlace'],
      });
    }
    if (!v.customer.email && (v.payment === 'link' || v.emailCustomer)) {
      ctx.addIssue({
        code: 'custom',
        message: 'email required for payment link or customer e-mail',
        path: ['customer', 'email'],
      });
    }
  });

const OfficePaymentBody = z
  .object({
    idempotencyKey: z.uuid(),
    reference: z.string().min(1),
    method: OfflineMethod,
    note: z.string().optional(),
    amountCents: z.number().int().positive().optional(),
  })
  .strict();

export type OfficeBookingResult = {
  reference: string;
  status: string;
  paymentStatus: string;
  checkoutUrl?: string;
  vivaTimeoutCapped?: boolean;
};

export type TimeConflictItem = {
  kind: 'vehicle' | 'driver';
  bookingId: string;
  reference: string;
  route: string;
  pickupAt: string;
  endsAt: string;
  overlapMinutes: number;
  resourceLabel: string | null;
};

export class TimeConflictError extends Error {
  conflicts: TimeConflictItem[];

  constructor(conflicts: TimeConflictItem[]) {
    super('TIME_CONFLICT');
    this.name = 'TimeConflictError';
    this.conflicts = conflicts;
  }
}

const companyError = (message: string) =>
  new BookingError('invalid_request', {
    stringKey: 'error.invalid_request',
    message,
    field: 'companyId',
  });

function routeLabel(pickupAddress: string | null, dropoffAddress: string | null): string {
  const from = pickupAddress?.trim() || 'Pick-up';
  const to = dropoffAddress?.trim();
  return to ? `${from} -> ${to}` : `${from} (hourly)`;
}

async function vehicleTimeConflicts(input: {
  vehicleId: string;
  pickupAt: Date;
  durationMinutes: number;
  bufferMinutes: number;
}): Promise<TimeConflictItem[]> {
  const { rows } = await bookingDb().query<{
    id: string;
    reference: string;
    pickup_at: Date;
    duration_minutes: number;
    pickup_address: string | null;
    dropoff_address: string | null;
    vehicle_label: string | null;
  }>(
    `select b.id, b.reference, b.pickup_at, b.duration_minutes, b.pickup_address, b.dropoff_address,
            v.label as vehicle_label
       from public.bookings b
       left join public.vehicles v on v.id = b.vehicle_id
      where b.vehicle_id = $1::uuid
        and b.status in ('pending', 'confirmed', 'assigned')
        and b.blocked_range && public.blocked_range_for($2::timestamptz, $3::int, $4::int)
      order by b.pickup_at`,
    [input.vehicleId, input.pickupAt.toISOString(), input.durationMinutes, input.bufferMinutes],
  );
  const ownStart = input.pickupAt.getTime();
  const ownEnd = ownStart + input.durationMinutes * 60_000;
  return rows
    .map((row) => {
      const start = new Date(row.pickup_at).getTime();
      const end = start + Number(row.duration_minutes) * 60_000;
      return {
        kind: 'vehicle' as const,
        bookingId: row.id,
        reference: row.reference,
        route: routeLabel(row.pickup_address, row.dropoff_address),
        pickupAt: new Date(row.pickup_at).toISOString(),
        endsAt: new Date(end).toISOString(),
        overlapMinutes: Math.max(
          0,
          Math.round((Math.min(end, ownEnd) - Math.max(start, ownStart)) / 60_000),
        ),
        resourceLabel: row.vehicle_label,
      };
    })
    .filter((c) => c.overlapMinutes > 0);
}

export async function createOfficeBooking(
  raw: unknown,
  staffUserId: string,
): Promise<OfficeBookingResult> {
  rejectMoneyFields(raw, ['priceOverrideCents']);
  const parsed = OfficeBookingBody.safeParse(raw);
  if (!parsed.success) {
    throw new BookingError('invalid_request', {
      stringKey: 'error.invalid_request',
      message: parsed.error.message,
    });
  }
  const body = parsed.data;
  if (body.staffUserId !== staffUserId) {
    throw new BookingError('invalid_request', {
      stringKey: 'error.invalid_request',
      message: 'staff_mismatch',
    });
  }

  // Idempotency: return first result
  const existing = await bookingDb().query<{
    reference: string;
    status: string;
    payment_status: string;
    viva_order_code: string | null;
  }>(
    `select reference, status, payment_status, viva_order_code::text
       from public.bookings
      where visitor_key = $1`,
    [`office-idem:${body.idempotencyKey}`],
  );
  if (existing.rows[0]) {
    const row = existing.rows[0];
    return {
      reference: row.reference,
      status: row.status,
      paymentStatus: row.payment_status,
    };
  }

  const settings = await getSettings();
  const pickup = localToInstant(body.pickupLocal, settings.timezone);
  assertLeadTime(pickup, new Date(), settings.minLeadMinutes);

  const usePlaces =
    Boolean(body.pickupPlace) &&
    (body.bookingType === 'hourly' || Boolean(body.dropoffPlace)) &&
    !body.fromZone;
  const trip = usePlaces
    ? await quoteTripFromPlaces({
        type: body.bookingType,
        classKey: body.classKey,
        hours: body.hours,
        passengers: body.passengers,
        luggage: body.luggage,
        pickupPlace: body.pickupPlace!,
        dropoffPlace: body.dropoffPlace ?? null,
        pickupAt: pickup,
      })
    : await quoteTrip({
        type: body.bookingType,
        classKey: body.classKey,
        fromZone: body.fromZone!,
        toZone: body.toZone,
        hours: body.hours,
        passengers: body.passengers,
        luggage: body.luggage,
      });
  const extras = await sumExtras(body.extras);

  // B9: a company's fixed price (per hour when hourly) beats its discount; extras are not discounted.
  let baseCents = trip.baseCents;
  let companyId: string | null = null;
  let company: { companyId: string; payOnAccount: boolean; creditLimitCents: number | null } | null =
    null;
  if (body.companyId) {
    if (!features().corporate) throw companyError('corporate_off');
    const { rows } = await bookingDb().query<{
      pay_on_account: boolean;
      credit_limit_cents: number | null;
      discount_pct: string;
    }>(
      `select pay_on_account, credit_limit_cents, discount_pct::text
         from public.companies where id = $1::uuid and active`,
      [body.companyId],
    );
    const c = rows[0];
    if (!c) throw companyError('unknown_company');
    companyId = body.companyId;
    company = {
      companyId,
      payOnAccount: c.pay_on_account,
      creditLimitCents: c.credit_limit_cents,
    };
    const prices = await loadCompanyPriceMap({
      companyId,
      bookingType: body.bookingType,
      fromZoneId: trip.fromId,
      toZoneId: trip.toId,
    });
    const fixed = companyBasePrice(prices, body.classKey);
    baseCents =
      fixed != null
        ? body.bookingType === 'hourly'
          ? fixed * (trip.hours ?? 1)
          : fixed
        : applyCompanyDiscount(trip.baseCents, Number(c.discount_pct) || 0).cents;
  }

  const listPriceCents = baseCents + extras.totalCents;
  const priceCents = body.priceOverrideCents ?? listPriceCents;
  if (company && body.payment !== 'link' && body.offlineMethod === 'on_account') {
    await assertOnAccountAllowed(company, priceCents);
  }
  const overrideReason =
    body.priceOverrideCents != null && body.priceOverrideCents !== listPriceCents
      ? body.priceOverrideReason?.trim() || null
      : null;

  const wantedHoldMinutes =
    body.payment === 'link'
      ? Math.min(
          settings.officeLinkHoldMinutes,
          Math.floor(VIVA_MAX_PAYMENT_TIMEOUT_SECONDS / 60),
        )
      : 5;
  const vivaTimeoutCapped =
    body.payment === 'link' &&
    settings.officeLinkHoldMinutes * 60 > VIVA_MAX_PAYMENT_TIMEOUT_SECONDS;

  const effectiveBufferMinutes = body.acceptTightSchedule ? 0 : trip.classRow.buffer_minutes;

  if (body.vehicleId && !body.allowTimeOverride) {
    const conflicts = await vehicleTimeConflicts({
      vehicleId: body.vehicleId,
      pickupAt: pickup,
      durationMinutes: trip.durationMinutes,
      bufferMinutes: effectiveBufferMinutes,
    });
    if (conflicts.length) throw new TimeConflictError(conflicts);
  }

  let hold: { id: string; expires_at: Date; blocked_range: unknown };
  try {
    const { rows } = await bookingDb().query<{
      id: string;
      expires_at: Date;
      blocked_range: unknown;
    }>(
      `select id, expires_at, blocked_range
         from public.create_office_hold($1::text, $2::timestamptz, $3::int, $4::uuid, $5::int, $6::int)`,
      [
        body.classKey,
        pickup.toISOString(),
        trip.durationMinutes,
        staffUserId,
        wantedHoldMinutes,
        body.acceptTightSchedule ? 0 : null,
      ],
    );
    hold = rows[0]!;
  } catch (e) {
    throw mapPgBookingError(e);
  }

  const inv = body.invoice;
  const invoiceStatus = inv ? 'requested' : 'not_required';
  const paymentMethod =
    body.payment === 'link' ? 'viva' : (body.offlineMethod as 'cash' | 'bank_transfer' | 'on_account');
  const status = body.payment === 'link' ? 'pending' : 'confirmed';
  const paymentStatus = body.payment === 'offline_paid' ? 'paid' : 'unpaid';
  const holdExpiresAt = body.payment === 'link' ? hold.expires_at : null;
  const cancelToken = randomBytes(24).toString('hex');
  const cancelHash = createHash('sha256').update(cancelToken).digest('hex');

  let booking: {
    id: string;
    reference: string;
    status: string;
    payment_status: string;
  };

  let pickupPlace;
  let dropoffPlace;
  try {
    pickupPlace = parsePlace(body.pickupPlace ?? null);
    dropoffPlace =
      body.bookingType === 'transfer' ? parsePlace(body.dropoffPlace ?? null) : null;
  } catch (e) {
    if (e instanceof PlacesError) {
      throw new BookingError('invalid_request', {
        stringKey: 'error.invalid_request',
        message: e.message,
      });
    }
    throw e;
  }
  // bookings_type_fields needs lat (+ distance_km) on the same INSERT as distance-priced rows.
  const pickCols = placeColumns('pickup', pickupPlace);
  const dropCols = placeColumns('dropoff', dropoffPlace);
  const dropoffAddress =
    body.bookingType === 'transfer' ? body.dropoffAddress?.trim() || null : null;
  if (body.bookingType === 'transfer' && !dropoffAddress) {
    throw new BookingError('invalid_request', {
      stringKey: 'error.invalid_request',
      message: 'dropoff_address required',
      field: 'dropoffAddress',
    });
  }

  try {
    await bookingDb().query('begin');
    const { rows } = await bookingDb().query<{
      id: string;
      reference: string;
      status: string;
      payment_status: string;
    }>(
      `insert into public.bookings (
         booking_type, class_id, from_zone_id, to_zone_id,
         pickup_address, dropoff_address, pickup_at, hours, duration_minutes, blocked_range,
         passengers, luggage, flight_number, customer_name, customer_email, customer_phone, notes,
         voucher_code,
         base_price_cents, price_cents, list_price_cents, price_override_reason,
         status, hold_expires_at, payment_status, payment_method,
         invoice_status, invoice_company, invoice_vat, invoice_tax_office, invoice_address,
         visitor_key, cancel_token_hash, source, created_by, vip_security, vehicle_id, company_id,
         overridden_conflict, conflict_overridden_by, conflict_overridden_at,
         distance_km,
         pickup_place_id, pickup_lat, pickup_lng,
         dropoff_place_id, dropoff_lat, dropoff_lng
       ) values (
         $1::public.booking_type, $2::uuid, $3::uuid, $4::uuid,
         $5, $6, $7::timestamptz, $8::int, $9::int, $10::tstzrange,
         $11::int, $12::int, $13, $14, $15, $16, $17,
         $18,
         $19::int, $20::int, $21::int, $22,
         $23::public.booking_status, $24::timestamptz, $25::public.payment_status, $26,
         $27::public.invoice_status, $28, $29, $30, $31,
         $32, $33, 'office', $34::uuid, $35, $36::uuid, $37::uuid,
         $38, $39::uuid, $40::timestamptz,
         $41::numeric,
         $42, $43::float8, $44::float8,
         $45, $46::float8, $47::float8
       )
       returning id, reference, status, payment_status`,
      [
        body.bookingType,
        trip.classRow.id,
        trip.fromId,
        trip.toId,
        body.pickupAddress,
        dropoffAddress,
        pickup.toISOString(),
        trip.hours,
        trip.durationMinutes,
        hold.blocked_range,
        body.passengers,
        body.luggage,
        body.flightNumber ?? null,
        body.customer.name,
        body.customer.email,
        body.customer.phone,
        body.notes ?? null,
        body.voucherCode ?? null,
        baseCents,
        priceCents,
        listPriceCents,
        overrideReason,
        status,
        holdExpiresAt,
        paymentStatus,
        paymentMethod,
        invoiceStatus,
        inv?.company ?? null,
        inv?.vat ?? null,
        inv?.taxOffice ?? null,
        inv?.address ?? null,
        `office-idem:${body.idempotencyKey}`,
        body.payment === 'link' ? null : cancelHash,
        staffUserId,
        extras.vipSecurity,
        body.vehicleId ?? null,
        companyId,
        body.allowTimeOverride === true,
        body.allowTimeOverride === true ? staffUserId : null,
        body.allowTimeOverride === true ? new Date().toISOString() : null,
        trip.distanceKm ?? null,
        pickCols.pickup_place_id,
        pickCols.pickup_lat,
        pickCols.pickup_lng,
        dropCols.dropoff_place_id,
        dropCols.dropoff_lat,
        dropCols.dropoff_lng,
      ],
    );
    booking = rows[0]!;

    for (const line of extras.lines) {
      await bookingDb().query(
        `insert into public.booking_extras (booking_id, extra_id, quantity, price_cents)
         values ($1::uuid, $2::uuid, $3::int, $4::int)`,
        [booking.id, line.id, line.quantity, line.cents],
      );
    }

    if (body.vehicleId) {
      const { rows: veh } = await bookingDb().query<{ id: string; class_id: string; status: string }>(
        `select id, class_id, status from public.vehicles where id = $1::uuid`,
        [body.vehicleId],
      );
      if (!veh[0] || veh[0].class_id !== trip.classRow.id || veh[0].status !== 'active') {
        throw new BookingError('invalid_request', {
          stringKey: 'error.invalid_request',
          message: 'vehicle not free',
          field: 'vehicleId',
        });
      }
      const nextStatus = status === 'confirmed' ? 'assigned' : status;
      await bookingDb().query(
        `update public.bookings set vehicle_id = $1::uuid, status = $2::public.booking_status where id = $3::uuid`,
        [body.vehicleId, nextStatus, booking.id],
      );
      booking.status = nextStatus;
    }

    await bookingDb().query(
      `update public.slot_holds
          set status = 'converted', booking_id = $1::uuid
        where id = $2::uuid`,
      [booking.id, hold.id],
    );

    // Zero-fare office bookings (partner / monthly clearance): mark paid, no payments row
    // (payments_amount_cents_check requires amount_cents > 0).
    if (body.payment === 'offline_paid' && priceCents > 0) {
      await bookingDb().query(
        `insert into public.payments (
           booking_id, kind, status, amount_cents, method, note, created_by, idempotency_key
         ) values ($1::uuid, 'payment', 'succeeded', $2::int, $3, $4, $5::uuid, $6)`,
        [
          booking.id,
          priceCents,
          paymentMethod,
          'Paid offline at creation',
          staffUserId,
          body.idempotencyKey,
        ],
      );
    }

    await bookingDb().query('commit');
  } catch (e) {
    await bookingDb().query('rollback').catch(() => undefined);
    // Unique visitor_key / idempotency race
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('unique') || msg.includes('duplicate') || msg.includes('exclusion')) {
      const again = await bookingDb().query<{
        reference: string;
        status: string;
        payment_status: string;
      }>(`select reference, status, payment_status from public.bookings where visitor_key = $1`, [
        `office-idem:${body.idempotencyKey}`,
      ]);
      if (again.rows[0]) {
        return {
          reference: again.rows[0].reference,
          status: again.rows[0].status,
          paymentStatus: again.rows[0].payment_status,
        };
      }
      if (/exclusion|vehicle_overlap|driver_overlap/i.test(msg)) {
        if (body.vehicleId && !body.allowTimeOverride) {
          const conflicts = await vehicleTimeConflicts({
            vehicleId: body.vehicleId,
            pickupAt: pickup,
            durationMinutes: trip.durationMinutes,
            bufferMinutes: effectiveBufferMinutes,
          });
          if (conflicts.length) throw new TimeConflictError(conflicts);
        }
        throw new BookingError('unavailable', {
          stringKey: 'error.unavailable',
          message: /driver_overlap/i.test(msg) ? 'driver overlap' : 'vehicle overlap',
          field: 'vehicleId',
        });
      }
    }
    if (e instanceof BookingError || e instanceof TimeConflictError) throw e;
    throw mapPgBookingError(e);
  }

  let checkoutUrl: string | undefined;
  if (body.payment === 'link') {
    const timeoutSec = Math.max(
      1,
      Math.min(
        VIVA_MAX_PAYMENT_TIMEOUT_SECONDS,
        Math.floor((new Date(hold.expires_at).getTime() - Date.now()) / 1000),
      ),
    );
    try {
      const order = await getPaymentProvider().createOrder({
        amountCents: priceCents,
        reference: booking.reference,
        customerEmail: body.customer.email,
        customerName: body.customer.name,
        customerPhone: body.customer.phone,
        paymentTimeoutSeconds: timeoutSec,
      });
      await bookingDb().query(
        `update public.bookings set viva_order_code = $1::bigint where id = $2::uuid`,
        [order.orderCode, booking.id],
      );
      checkoutUrl = order.checkoutUrl;
    } catch {
      throw Object.assign(
        new BookingError('payment_failed', {
          stringKey: 'error.payment_failed',
          message: 'payment_failed',
        }),
        { reference: booking.reference },
      );
    }

    if (body.emailCustomer && checkoutUrl) {
      const { sendPaymentLinkEmail } = await import('./booking-emails');
      await sendPaymentLinkEmail(booking.reference, checkoutUrl, toIsoWithOffset(
        new Date(hold.expires_at),
        settings.timezone,
      ));
    }
  } else if (body.emailCustomer) {
    const { sendConfirmationEmails } = await import('./booking-emails');
    await sendConfirmationEmails(booking.reference, cancelToken, { notifyOffice: false });
  }

  return {
    reference: booking.reference,
    status: booking.status,
    paymentStatus: booking.payment_status,
    checkoutUrl,
    vivaTimeoutCapped: vivaTimeoutCapped || undefined,
  };
}

export async function recordOfflinePayment(raw: unknown, staffUserId: string) {
  rejectMoneyFields(raw, ['amountCents']);
  const parsed = OfficePaymentBody.safeParse(raw);
  if (!parsed.success) {
    throw new BookingError('invalid_request', {
      stringKey: 'error.invalid_request',
      message: parsed.error.message,
    });
  }
  const body = parsed.data;

  const existing = await bookingDb().query<{
    id: string;
    amount_cents: number;
    status: string;
  }>(`select id, amount_cents, status from public.payments where idempotency_key = $1`, [
    body.idempotencyKey,
  ]);
  if (existing.rows[0]) {
    const { rows: b } = await bookingDb().query<{ payment_status: string }>(
      `select payment_status from public.bookings where reference = $1`,
      [body.reference],
    );
    return {
      paymentStatus: b[0]?.payment_status ?? 'paid',
      amountCents: existing.rows[0].amount_cents,
    };
  }

  const { rows } = await bookingDb().query<{
    id: string;
    price_cents: number;
    payment_status: string;
    payment_method: string | null;
    source: string;
  }>(
    `select id, price_cents, payment_status, payment_method, source
       from public.bookings where reference = $1`,
    [body.reference],
  );
  const booking = rows[0];
  if (!booking) {
    throw new BookingError('invalid_request', {
      stringKey: 'error.invalid_request',
      message: 'unknown_booking',
    });
  }
  if (booking.payment_status === 'paid') {
    throw new BookingError('invalid_request', {
      stringKey: 'error.invalid_request',
      message: 'already_paid',
    });
  }

  const amount = body.amountCents ?? booking.price_cents;
  if (amount > 0) {
    try {
      await bookingDb().query(
        `insert into public.payments (
           booking_id, kind, status, amount_cents, method, note, created_by, idempotency_key
         ) values ($1::uuid, 'payment', 'succeeded', $2::int, $3, $4, $5::uuid, $6)`,
        [booking.id, amount, body.method, body.note ?? null, staffUserId, body.idempotencyKey],
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (msg.includes('unique') || msg.includes('duplicate')) {
        return { paymentStatus: 'paid', amountCents: amount };
      }
      throw e;
    }
  }

  await bookingDb().query(
    `update public.bookings
        set payment_status = 'paid',
            payment_method = coalesce(payment_method, $1)
      where id = $2::uuid`,
    [body.method, booking.id],
  );

  return { paymentStatus: 'paid' as const, amountCents: amount };
}
