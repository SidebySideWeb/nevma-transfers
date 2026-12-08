import { describe, expect, it } from 'vitest';
import { classifyDriverOffer, type DriverBookingSlice } from './free-drivers';

const base = {
  driverId: 'd1',
  fullName: 'Alex',
  onShift: true,
  licenceExpiresOn: null as string | null,
  tripStartMs: Date.parse('2027-06-15T09:30:00+03:00'),
  tripEndMs: Date.parse('2027-06-15T11:15:00+03:00'),
  coreStartMs: Date.parse('2027-06-15T10:00:00+03:00'),
  coreEndMs: Date.parse('2027-06-15T10:45:00+03:00'),
};

describe('classifyDriverOffer', () => {
  it('keeps buffer-only clashes selectable as tight schedule', () => {
    const bookings: DriverBookingSlice[] = [
      {
        driverId: 'd1',
        reference: 'EP-1',
        status: 'assigned',
        // Overlaps our buffer window but not the core trip.
        startMs: Date.parse('2027-06-15T08:00:00+03:00'),
        endMs: Date.parse('2027-06-15T09:45:00+03:00'),
        coreStartMs: Date.parse('2027-06-15T08:30:00+03:00'),
        coreEndMs: Date.parse('2027-06-15T09:15:00+03:00'),
      },
    ];
    const offer = classifyDriverOffer({ ...base, bookings });
    expect(offer.disabled).toBe(false);
    expect(offer.hard).toBeUndefined();
    expect(offer.tight).toBe(true);
    expect(offer.meta).toMatch(/^tight schedule /);
  });

  it('flags hard core overlap without disabling the option', () => {
    const bookings: DriverBookingSlice[] = [
      {
        driverId: 'd1',
        reference: 'EP-2',
        status: 'assigned',
        startMs: Date.parse('2027-06-15T09:30:00+03:00'),
        endMs: Date.parse('2027-06-15T11:00:00+03:00'),
        coreStartMs: Date.parse('2027-06-15T10:00:00+03:00'),
        coreEndMs: Date.parse('2027-06-15T10:30:00+03:00'),
      },
    ];
    const offer = classifyDriverOffer({ ...base, bookings });
    expect(offer.disabled).toBe(false);
    expect(offer.hard).toBe(true);
    expect(offer.meta).toMatch(/^busy /);
  });
});
