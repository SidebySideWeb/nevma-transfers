import { describe, expect, it } from 'vitest';
import { classifyVehicleConflict } from './office-trip';

describe('classifyVehicleConflict', () => {
  it('marks core overlap as busy', () => {
    expect(classifyVehicleConflict(true, true)).toBe('busy');
    expect(classifyVehicleConflict(true, false)).toBe('busy');
  });

  it('marks buffer-only overlap as buffer', () => {
    expect(classifyVehicleConflict(false, true)).toBe('buffer');
  });

  it('marks no overlap as none', () => {
    expect(classifyVehicleConflict(false, false)).toBe('none');
  });
});
