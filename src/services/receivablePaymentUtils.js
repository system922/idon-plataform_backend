const PAYMENT_METHODS = new Set(['cash', 'card', 'transfer']);

export function validatePaymentEntries(entries, expectedTotal) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const normalizedEntries = [];
  let total = 0;
  for (const entry of entries) {
    const amount = Number(entry?.amount);
    if (
      !entry ||
      !PAYMENT_METHODS.has(entry.method) ||
      !Number.isFinite(amount) ||
      amount <= 0
    ) {
      return null;
    }

    total += amount;
    normalizedEntries.push({ ...entry, amount });
  }

  if (Math.abs(total - Number(expectedTotal)) > 0.01) return null;
  return normalizedEntries;
}
