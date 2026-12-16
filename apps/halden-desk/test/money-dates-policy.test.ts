import { test, expect } from 'vitest';
import { roundHalfUp, fmt } from '../src/money.ts';
import { dayIndex } from '../src/dates.ts';
import { POLICY_V1, POLICY_V2, refundWindowDays, PolicyConfigSchema } from '../src/policy.ts';

test('delivery day is day 0, counted in UTC calendar days', () => {
  expect(dayIndex('2026-12-01', '2026-12-14T09:00:00Z')).toBe(13);
  expect(dayIndex('2026-11-28', '2026-12-14T00:00:00Z')).toBe(16);
  expect(dayIndex('2026-12-14', '2026-12-14T23:59:59Z')).toBe(0);
});

test('dayIndex accepts a full ISO timestamp as the delivery date', () => {
  expect(dayIndex('2026-12-01T18:30:00Z', '2026-12-14T09:00:00Z')).toBe(13);
});

test('kit part value rounds half-up to the cent', () => {
  expect(roundHalfUp((12000 * 60) / 140)).toBe(5143);
  expect(roundHalfUp(100.5)).toBe(101);
});

test('cents format as dollars', () => {
  expect(fmt(4343)).toBe('$43.43');
  expect(fmt(17200)).toBe('$172.00');
  expect(fmt(5)).toBe('$0.05');
});

test('v1 window is 30 days for every order', () => {
  expect(refundWindowDays(POLICY_V1, '2026-11-20')).toBe(30);
});

test('v2 holiday window covers deliveries from Nov 15 to Dec 31 inclusive', () => {
  expect(refundWindowDays(POLICY_V2, '2026-11-14')).toBe(30);
  expect(refundWindowDays(POLICY_V2, '2026-11-15')).toBe(45);
  expect(refundWindowDays(POLICY_V2, '2026-12-31')).toBe(45);
  expect(refundWindowDays(POLICY_V2, '2027-01-01')).toBe(30);
});

test('policy values match the brief', () => {
  expect(POLICY_V1).toMatchObject({ windowDays: 30, lateUntilDay: 60, defectDays: 365, labelFeeCents: 800, incompletePct: 15, creditBonusPct: 0, approvalAboveCents: 25000 });
  expect(POLICY_V2).toMatchObject({ windowDays: 30, creditBonusPct: 10, approvalAboveCents: 15000, holidayWindow: { fromMonthDay: '11-15', toMonthDay: '12-31', days: 45 } });
});

test('the policy schema rejects a non-numeric limit', () => {
  expect(PolicyConfigSchema.safeParse({ ...POLICY_V1, approvalAboveCents: 'abc' }).success).toBe(false);
  expect(PolicyConfigSchema.safeParse(POLICY_V2).success).toBe(true);
});
