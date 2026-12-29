export const ATTENDANCE_SCHEDULE_TOLERANCE_MINUTES = 10;

function getSecondsFromTime(value) {
  const [hours, minutes, seconds = '0'] = String(value || '').split(':');
  const parts = [hours, minutes, seconds].map(Number);
  return parts.every(Number.isInteger) && parts[0] < 24 && parts[1] < 60 && parts[2] < 60
    ? parts[0] * 3600 + parts[1] * 60 + parts[2]
    : null;
}

export function createScheduleNovelty(type, actualTime, expectedTimes) {
  const actualSeconds = getSecondsFromTime(actualTime);
  if (actualSeconds === null) return null;

  const plannedTimes = (Array.isArray(expectedTimes) ? expectedTimes : [expectedTimes])
    .map(time => ({ time, seconds: getSecondsFromTime(time) }))
    .filter(item => item.seconds !== null)
    .sort((left, right) => left.seconds - right.seconds);
  if (['lunch_out', 'lunch_in'].includes(type) && plannedTimes.length < 2) return null;
  const plannedIndex = type === 'check_out'
    ? plannedTimes.length - 1
    : type === 'lunch_in'
      ? 1
      : 0;
  const planned = plannedTimes[plannedIndex];
  if (!planned) return null;

  const differenceMinutes = Math.round(Math.abs(actualSeconds - planned.seconds) / 60);
  if (differenceMinutes <= ATTENDANCE_SCHEDULE_TOLERANCE_MINUTES) return null;

  const markNames = {
    check_in: 'Entrada',
    lunch_out: 'Salida a almuerzo',
    lunch_in: 'Regreso de almuerzo',
    check_out: 'Salida',
  };
  const markName = markNames[type] || 'Salida';
  const duration = differenceMinutes >= 60
    ? `${Math.floor(differenceMinutes / 60)}:${String(differenceMinutes % 60).padStart(2, '0')}`
    : `${differenceMinutes} min`;
  const direction = actualSeconds > planned.seconds ? 'de retraso' : 'de anticipación';
  return `Novedad: ${markName} con ${duration} ${direction} respecto al horario programado (${String(planned.time).slice(0, 5)}).`;
}
