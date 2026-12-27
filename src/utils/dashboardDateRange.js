const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 366;
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

export function parseDashboardDateRange(from, to) {
  if (!isValidDate(from) || !isValidDate(to) || from > to) return null;

  const start = new Date(`${from}T00:00:00.000Z`).getTime();
  const end = new Date(`${to}T00:00:00.000Z`).getTime();
  const rangeDays = Math.floor((end - start) / MILLISECONDS_PER_DAY) + 1;
  if (rangeDays > MAX_RANGE_DAYS) return null;

  return { from, to };
}
