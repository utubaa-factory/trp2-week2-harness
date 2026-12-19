import { test, expect } from 'vitest';
import { dublinParts, isoWeek, nextOpenBox, parseCutoffs, addWeeks } from '../src/calendar.ts';

// Declan: Tuesday boxes close Sunday 18:00, Thursday boxes Tuesday 18:00, Saturday boxes Thursday 18:00 (Irish time).
const CUTOFFS = parseCutoffs({ cutoffs: { tue: 'sun 18:00', thu: 'tue 18:00', sat: 'thu 18:00' }, tz: 'Europe/Dublin' });

test('Irish local time from UTC, including summer time', () => {
  expect(dublinParts('2026-03-09T07:10:00Z')).toMatchObject({ date: '2026-03-09', hour: 7, minute: 10, weekday: 'mon' });
  expect(dublinParts('2026-06-01T17:30:00Z')).toMatchObject({ date: '2026-06-01', hour: 18, minute: 30 }); // IST = UTC+1
});

test('ISO week names, Monday first', () => {
  expect(isoWeek('2026-03-09')).toBe('2026-W11');
  expect(isoWeek('2026-03-08')).toBe('2026-W10'); // a Sunday belongs to the week before
  expect(isoWeek('2026-03-17')).toBe('2026-W12');
  expect(isoWeek('2027-01-01')).toBe('2026-W53');
  expect(addWeeks('2026-W11', 2)).toBe('2026-W13');
  expect(addWeeks('2026-W52', 2)).toBe('2027-W01');
});

test('a Tuesday box on Monday morning: Sunday 18:00 has passed, so the next open box is next week', () => {
  expect(nextOpenBox('tue', '2026-03-09T07:10:00Z', CUTOFFS)).toEqual({ week: '2026-W12', deliveryDate: '2026-03-17', cutoffPassedThisWeek: true });
});

test('a Thursday box on Monday morning is still open this week (closes Tuesday 18:00)', () => {
  expect(nextOpenBox('thu', '2026-03-09T07:10:00Z', CUTOFFS)).toEqual({ week: '2026-W11', deliveryDate: '2026-03-12', cutoffPassedThisWeek: false });
});

test('exactly at the cutoff the box is closed; one minute before it is open', () => {
  expect(nextOpenBox('thu', '2026-03-10T18:00:00Z', CUTOFFS).week).toBe('2026-W12');
  expect(nextOpenBox('thu', '2026-03-10T17:59:00Z', CUTOFFS).week).toBe('2026-W11');
});

test('a Saturday box on Wednesday is open; on Thursday evening it moves to next week', () => {
  expect(nextOpenBox('sat', '2026-03-11T12:00:00Z', CUTOFFS).week).toBe('2026-W11');
  expect(nextOpenBox('sat', '2026-03-12T19:00:00Z', CUTOFFS).week).toBe('2026-W12');
});
