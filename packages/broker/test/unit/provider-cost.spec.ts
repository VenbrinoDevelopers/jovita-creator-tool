import { describe, expect, it } from 'vitest';
import { reportedProviderCostMicros } from '../../src/operations/provider-cost.js';

describe('provider cost accounting', () => {
  it('records Monid USD cost from a completed run', () => {
    expect(reportedProviderCostMicros({ cost: { value: 0.0012, currency: 'USD' } })).toBe(1200);
  });

  it('prefers the existing reported billing cost and rejects malformed values', () => {
    expect(reportedProviderCostMicros({ billing: { reportedCost: { value: 1290, unit: 'MICRO_DOLLAR' } }, cost: { value: 0.5, currency: 'USD' } })).toBe(1290);
    expect(reportedProviderCostMicros({ cost: { value: 0.5, currency: 'EUR' } })).toBe(0);
    expect(reportedProviderCostMicros({ cost: { value: -1, currency: 'USD' } })).toBe(0);
  });
});
