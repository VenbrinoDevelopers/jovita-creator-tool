/** Convert an authenticated provider's reported USD cost to micro-dollars. */
export function reportedProviderCostMicros(row: Record<string, unknown>): number {
  const billing = row.billing && typeof row.billing === 'object' && !Array.isArray(row.billing)
    ? row.billing as Record<string, unknown> : undefined;
  const reported = billing?.reportedCost && typeof billing.reportedCost === 'object' && !Array.isArray(billing.reportedCost)
    ? billing.reportedCost as Record<string, unknown> : undefined;
  const direct = row.cost && typeof row.cost === 'object' && !Array.isArray(row.cost)
    ? row.cost as Record<string, unknown> : undefined;
  const value = reported?.value ?? (direct?.currency === 'USD' ? direct.value : undefined);
  const amount = Number(value);
  if (value === undefined || !Number.isFinite(amount) || amount < 0) return 0;
  const micros = reported?.unit === 'MICRO_DOLLAR' ? Math.ceil(amount) : Math.ceil(amount * 1_000_000);
  return Number.isSafeInteger(micros) ? micros : 0;
}
