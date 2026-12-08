import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { eurosToCents } from './money';

/** Mirror of action input schemas used to reject invalid admin forms. */
const refundInput = z.object({
  reference: z.string().min(1),
  amountEuros: z.string().min(1),
  reason: z.string().min(1),
  idempotencyKey: z.string().uuid(),
});

/** Same as actions/index.ts optionalFormUuid — create forms may send null. */
const optionalFormUuid = z.union([z.string().uuid(), z.literal(''), z.null()]).optional();

/** Same as actions/index.ts formCheckbox — unchecked arrives as null. */
const formCheckbox = z
  .union([z.literal('true'), z.literal('on'), z.literal('1'), z.literal(''), z.boolean(), z.null()])
  .optional()
  .transform((v) => v === true || v === 'true' || v === 'on' || v === '1');

const assignInput = z.object({
  reference: z.string().min(1),
  vehicleId: optionalFormUuid,
  driverId: optionalFormUuid,
  acceptTightSchedule: formCheckbox,
  allowTimeOverride: formCheckbox,
});

const saveCompanyInput = z.object({
  id: optionalFormUuid,
  name: z.string().trim().min(1).max(200),
  kind: z.enum(['hotel', 'agency', 'company']),
  paymentTermsDays: z.coerce.number().int().min(1).max(365),
});

describe('action input validation', () => {
  it('rejects refund without idempotency uuid', () => {
    const r = refundInput.safeParse({
      reference: 'TEM-1',
      amountEuros: '10',
      reason: 'x',
      idempotencyKey: 'not-a-uuid',
    });
    expect(r.success).toBe(false);
  });

  it('rejects empty reference on assign', () => {
    const r = assignInput.safeParse({ reference: '', vehicleId: '' });
    expect(r.success).toBe(false);
  });

  it('assignVehicle accepts null/empty driverId from an empty Select', () => {
    expect(
      assignInput.safeParse({
        reference: 'TEM-TEST1',
        vehicleId: '550e8400-e29b-41d4-a716-446655440000',
        driverId: null,
      }).success,
    ).toBe(true);
    expect(
      assignInput.safeParse({
        reference: 'TEM-TEST1',
        vehicleId: '',
        driverId: '',
      }).success,
    ).toBe(true);
  });

  it('acceptTightSchedule treats null/empty as false and true as true', () => {
    const base = {
      reference: 'TEM-TEST1',
      vehicleId: '550e8400-e29b-41d4-a716-446655440000',
      driverId: null as null,
    };
    expect(assignInput.parse({ ...base, acceptTightSchedule: null }).acceptTightSchedule).toBe(false);
    expect(assignInput.parse({ ...base, acceptTightSchedule: '' }).acceptTightSchedule).toBe(false);
    expect(assignInput.parse(base).acceptTightSchedule).toBe(false);
    expect(assignInput.parse({ ...base, acceptTightSchedule: 'true' }).acceptTightSchedule).toBe(true);
  });

  it('rejects invalid euro amount before calling internal API', () => {
    expect(() => eurosToCents('abc')).toThrow();
    expect(() => eurosToCents('10.999')).toThrow();
  });

  it('saveCompany accepts null/empty/missing id for create', () => {
    const base = { name: 'Acme', kind: 'company' as const, paymentTermsDays: 30 };
    expect(saveCompanyInput.safeParse({ ...base, id: null }).success).toBe(true);
    expect(saveCompanyInput.safeParse({ ...base, id: '' }).success).toBe(true);
    expect(saveCompanyInput.safeParse(base).success).toBe(true);
    expect(
      saveCompanyInput.safeParse({
        ...base,
        id: '550e8400-e29b-41d4-a716-446655440000',
      }).success,
    ).toBe(true);
  });
});
