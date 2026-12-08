/** Pure helpers for the booking Driver select (buffers already in blocked_range). */

export type TimeRange = { startMs: number; endMs: number };

export type DriverBookingSlice = TimeRange & {
  driverId: string;
  reference: string;
  status: string;
  /** Booking id — used to ignore the booking being edited. */
  id?: string;
  /** Real trip window without class buffer (pickup → pickup+duration). */
  coreStartMs?: number;
  coreEndMs?: number;
};

const LIVE = new Set(['pending', 'confirmed', 'assigned']);

export function rangesOverlap(a: TimeRange, b: TimeRange): boolean {
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

export function busyOverlap(
  target: TimeRange,
  bookings: DriverBookingSlice[],
  driverId: string,
  excludeBookingId?: string,
  mode: 'buffer' | 'core' = 'buffer',
): DriverBookingSlice | null {
  for (const b of bookings) {
    if (b.driverId !== driverId) continue;
    if (!LIVE.has(b.status)) continue;
    if (excludeBookingId && b.id === excludeBookingId) continue;
    const other: TimeRange =
      mode === 'core' && b.coreStartMs != null && b.coreEndMs != null
        ? { startMs: b.coreStartMs, endMs: b.coreEndMs }
        : { startMs: b.startMs, endMs: b.endMs };
    if (rangesOverlap(target, other)) return b;
  }
  return null;
}

function athensHm(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Athens',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(ms));
}

function athensDayMonth(isoDate: string): string {
  const d = new Date(`${isoDate}T12:00:00+02:00`);
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Athens',
    day: 'numeric',
    month: 'short',
  }).format(d);
}

export type DriverOfferInput = {
  driverId: string;
  fullName: string;
  onShift: boolean;
  licenceExpiresOn: string | null;
  /** Buffer-padded window (usually this booking's blocked_range). */
  tripStartMs: number;
  tripEndMs: number;
  /**
   * Real trip window without class buffer. When set, buffer-only clashes stay selectable
   * ("tight schedule") so staff can override without changing pick-up time.
   */
  coreStartMs?: number;
  coreEndMs?: number;
  bookings: DriverBookingSlice[];
  nowMs?: number;
  /** Exclude this booking's own assignment when re-rendering. */
  excludeBookingId?: string;
};

export type DriverOffer = {
  id: string;
  label: string;
  meta: string;
  disabled: boolean;
  /** hard real-trip clash — selectable only so staff can confirm an override */
  hard?: boolean;
  /** soft buffer clash — assign with acceptTightSchedule. */
  tight?: boolean;
  warning?: string;
};

/** Build one Select option for an active driver. */
export function classifyDriverOffer(input: DriverOfferInput): DriverOffer {
  const bufferWindow = { startMs: input.tripStartMs, endMs: input.tripEndMs };
  const coreWindow =
    input.coreStartMs != null && input.coreEndMs != null
      ? { startMs: input.coreStartMs, endMs: input.coreEndMs }
      : null;

  // Hard = real trip windows overlap (ignore class buffers on both sides when known).
  const hard = busyOverlap(
    coreWindow ?? bufferWindow,
    input.bookings,
    input.driverId,
    input.excludeBookingId,
    coreWindow ? 'core' : 'buffer',
  );
  const soft =
    !hard && coreWindow
      ? busyOverlap(bufferWindow, input.bookings, input.driverId, input.excludeBookingId, 'buffer')
      : null;
  const now = input.nowMs ?? Date.now();
  const tripDay = new Date(input.tripStartMs).toLocaleDateString('en-CA', {
    timeZone: 'Europe/Athens',
  });

  let warning: string | undefined;
  if (input.licenceExpiresOn) {
    const expires = input.licenceExpiresOn;
    const in30 = new Date(now + 30 * 86400_000).toLocaleDateString('en-CA', {
      timeZone: 'Europe/Athens',
    });
    if (expires < tripDay || expires <= in30) {
      warning = `licence expires ${athensDayMonth(expires)}`;
    }
  }

  if (hard) {
    return {
      id: input.driverId,
      label: input.fullName,
      meta: `busy ${athensHm(hard.coreStartMs ?? hard.startMs)}–${athensHm(hard.coreEndMs ?? hard.endMs)}`,
      disabled: false,
      hard: true,
      warning,
    };
  }

  if (soft) {
    return {
      id: input.driverId,
      label: input.fullName,
      meta: `tight schedule ${athensHm(soft.startMs)}–${athensHm(soft.endMs)}`,
      disabled: false,
      tight: true,
      warning,
    };
  }

  const base = input.onShift ? 'on shift · free' : 'free';
  return {
    id: input.driverId,
    label: input.fullName,
    meta: warning ? `${base} · ${warning}` : base,
    disabled: false,
    warning,
  };
}

export function expiresWithinDays(
  isoDate: string | null | undefined,
  days: number,
  nowMs = Date.now(),
): boolean {
  if (!isoDate) return false;
  const limit = new Date(nowMs + days * 86400_000).toLocaleDateString('en-CA', {
    timeZone: 'Europe/Athens',
  });
  return isoDate <= limit;
}
