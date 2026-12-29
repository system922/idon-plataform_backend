import assert from 'node:assert/strict';
import test from 'node:test';
import { createScheduleNovelty } from '../src/utils/attendanceSchedule.js';

test('attendance difference within the 10-minute tolerance is not a novelty', () => {
  assert.equal(createScheduleNovelty('check_in', '08:10:00', ['08:00']), null);
});

test('late arrival beyond the tolerance creates a novelty note', () => {
  assert.equal(
    createScheduleNovelty('check_in', '08:11:00', ['08:00']),
    'Novedad: Entrada con 11 min de retraso respecto al horario programado (08:00).'
  );
});

test('differences of an hour or more use hours and minutes', () => {
  assert.equal(
    createScheduleNovelty('check_in', '09:30:00', ['08:00']),
    'Novedad: Entrada con 1:30 de retraso respecto al horario programado (08:00).'
  );
});

test('first check-in uses the earliest shift even when the later shift is closer', () => {
  assert.equal(
    createScheduleNovelty('check_in', '11:06:40', ['14:00', '08:00']),
    'Novedad: Entrada con 3:07 de retraso respecto al horario programado (08:00).'
  );
});

test('check-out uses the latest shift end instead of the closest time', () => {
  assert.equal(
    createScheduleNovelty('check_out', '12:05:00', ['12:00', '17:00']),
    'Novedad: Salida con 4:55 de anticipación respecto al horario programado (17:00).'
  );
});

test('lunch-out compares with the first shift end and reports late marking', () => {
  assert.equal(
    createScheduleNovelty('lunch_out', '13:56:38', ['12:00', '17:00']),
    'Novedad: Salida a almuerzo con 1:57 de retraso respecto al horario programado (12:00).'
  );
});

test('lunch-in compares with the second shift start', () => {
  assert.equal(
    createScheduleNovelty('lunch_in', '14:15:00', ['08:00', '14:00']),
    'Novedad: Regreso de almuerzo con 15 min de retraso respecto al horario programado (14:00).'
  );
});

test('late check-out compares with the final scheduled shift end', () => {
  assert.equal(
    createScheduleNovelty('check_out', '17:16:00', ['12:00', '17:00']),
    'Novedad: Salida con 16 min de retraso respecto al horario programado (17:00).'
  );
});

test('invalid or missing time values do not create a novelty', () => {
  assert.equal(createScheduleNovelty('check_in', 'invalid', ['08:00']), null);
  assert.equal(createScheduleNovelty('check_in', '08:11', []), null);
});
