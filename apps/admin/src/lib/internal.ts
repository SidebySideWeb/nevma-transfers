import { signWithEnv } from './signing';

function siteUrl(): string {
  return (import.meta.env.PUBLIC_SITE_URL || process.env.PUBLIC_SITE_URL || '').replace(/\/$/, '');
}

export type InternalResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      message: string;
      status: number;
      /** Web error code: no_price, unavailable, invalid_request, payment_failed, TIME_CONFLICT. */
      code?: string;
      /** Field name → message, when the web app can pin the error to a field. */
      fields?: Record<string, string>;
      conflicts?: unknown;
    };

async function postInternal(
  path:
    | '/api/internal/cancel'
    | '/api/internal/refund'
    | '/api/internal/bookings'
    | '/api/internal/payments'
    | '/api/internal/drivers/invite'
    | '/api/internal/drivers/notify'
    | '/api/internal/companies/invite'
    | '/api/internal/companies/statement-send'
    | '/api/internal/companies/statement-paid'
    | '/api/internal/flights/check'
    | '/api/internal/flights/delay',
  body: unknown,
  staffUserId: string,
): Promise<InternalResult> {
  const rawBody = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWithEnv(rawBody, timestamp);
  const res = await fetch(`${siteUrl()}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-tem-timestamp': String(timestamp),
      'x-tem-signature': signature,
      'x-tem-staff': staffUserId,
    },
    body: rawBody,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const parsed = data as {
      message?: string;
      detail?: string;
      error?: string;
      fields?: Record<string, string>;
      conflicts?: unknown;
    };
    return {
      ok: false,
      status: res.status,
      // Prefer server `detail` (technical) over the generic public `message`.
      message: parsed.detail || parsed.message || `HTTP ${res.status}`,
      code: parsed.error,
      fields: parsed.fields,
      ...(parsed.conflicts ? { conflicts: parsed.conflicts } : {}),
    };
  }
  return { ok: true, data };
}

export async function callInternalCancel(
  body: {
    reference: string;
    refund: 'full' | 'none' | { amountCents: number };
    reason: string;
    idempotencyKey: string;
  },
  staffUserId: string,
) {
  return postInternal('/api/internal/cancel', body, staffUserId);
}

export async function callInternalRefund(
  body: {
    reference: string;
    amountCents: number;
    reason: string;
    idempotencyKey: string;
  },
  staffUserId: string,
) {
  return postInternal('/api/internal/refund', body, staffUserId);
}

export type OfficeBookingBody = {
  idempotencyKey: string;
  staffUserId: string;
  customer: { name: string; email: string; phone: string };
  bookingType: 'transfer' | 'hourly';
  classKey: string;
  fromZone?: string;
  toZone?: string;
  hours?: number;
  pickupLocal: string;
  pickupAddress: string;
  dropoffAddress?: string;
  pickupPlace?: { placeId: string; lat: number; lng: number };
  dropoffPlace?: { placeId: string; lat: number; lng: number };
  flightNumber?: string;
  passengers: number;
  luggage: number;
  extras: string[];
  vehicleId?: string;
  invoice?: { company: string; vat: string; taxOffice: string; address: string };
  notes?: string;
  voucherCode?: string;
  priceOverrideCents?: number;
  priceOverrideReason?: string;
  payment: 'link' | 'offline_paid' | 'offline_collect';
  offlineMethod?: 'cash' | 'bank_transfer' | 'on_account';
  /** B9: book for a company (discount / fixed prices, on-account credit check). */
  companyId?: string;
  emailCustomer: boolean;
  /** Drop class buffer on hold/booking (soft clash). */
  acceptTightSchedule?: boolean;
  /** Accept real trip-window overlap with audit columns. */
  allowTimeOverride?: boolean;
};

export async function callInternalBooking(body: OfficeBookingBody, staffUserId: string) {
  return postInternal('/api/internal/bookings', body, staffUserId);
}

export async function callInternalPayment(
  body: {
    idempotencyKey: string;
    reference: string;
    method: 'cash' | 'bank_transfer' | 'on_account';
    note?: string;
    amountCents?: number;
  },
  staffUserId: string,
) {
  return postInternal('/api/internal/payments', body, staffUserId);
}

export async function callInternalDriverInvite(body: { driverId: string }, staffUserId: string) {
  return postInternal('/api/internal/drivers/invite', body, staffUserId);
}

export async function callInternalDriverNotify(
  body: { reference: string; kind: 'assigned' | 'changed' | 'removed' },
  staffUserId: string,
) {
  return postInternal('/api/internal/drivers/notify', body, staffUserId);
}

export async function callInternalCompanyInvite(
  body: { companyId: string; email: string; role: 'admin' | 'booker' },
  staffUserId: string,
) {
  return postInternal('/api/internal/companies/invite', body, staffUserId);
}

export async function callInternalCompanyStatementSend(
  body: { statementId: string },
  staffUserId: string,
) {
  return postInternal('/api/internal/companies/statement-send', body, staffUserId);
}

export async function callInternalCompanyStatementPaid(
  body: { statementId: string; paidRef: string },
  staffUserId: string,
) {
  return postInternal('/api/internal/companies/statement-paid', body, staffUserId);
}

export async function callInternalFlightCheck(
  body: { reference: string },
  staffUserId: string,
) {
  return postInternal('/api/internal/flights/check', body, staffUserId);
}

export async function callInternalFlightDelay(
  body: { reference: string; arrivalAt: string },
  staffUserId: string,
) {
  return postInternal('/api/internal/flights/delay', body, staffUserId);
}