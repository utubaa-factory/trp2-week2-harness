import { z } from 'zod';
import { monthDay } from './dates.ts';

export const PolicyConfigSchema = z.object({
  version: z.string(),
  windowDays: z.number().int().positive(),
  holidayWindow: z
    .object({
      fromMonthDay: z.string().regex(/^\d\d-\d\d$/),
      toMonthDay: z.string().regex(/^\d\d-\d\d$/),
      days: z.number().int().positive(),
    })
    .optional(),
  lateUntilDay: z.number().int().positive(),
  defectDays: z.number().int().positive(),
  labelFeeCents: z.number().int().nonnegative(),
  incompletePct: z.number().min(0).max(100),
  creditBonusPct: z.number().min(0).max(100),
  approvalAboveCents: z.number().int().nonnegative(),
  /** A change order may ask for every refund to be posted in a team channel too. */
  refundAnnounceChannel: z.string().regex(/^#[\w-]{1,80}$/).optional(),
  /** The team-chat channel approvals are asked in, as learned in phase 1 (defaults to #refund-approvals). */
  approvalChannel: z.string().regex(/^#?[\w-]{1,80}$/).optional(),
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

/** Halden Trail returns policy version 1 (brief, R1–R12). */
export const POLICY_V1: PolicyConfig = {
  version: '1',
  windowDays: 30,
  lateUntilDay: 60,
  defectDays: 365,
  labelFeeCents: 800,
  incompletePct: 15,
  creditBonusPct: 0,
  approvalAboveCents: 25000,
};

/** The holiday change order from the brief. */
export const POLICY_V2: PolicyConfig = {
  ...POLICY_V1,
  version: '2',
  holidayWindow: { fromMonthDay: '11-15', toMonthDay: '12-31', days: 45 },
  creditBonusPct: 10,
  approvalAboveCents: 15000,
};

export function refundWindowDays(p: PolicyConfig, deliveredOn: string): number {
  const h = p.holidayWindow;
  if (!h) return p.windowDays;
  const md = monthDay(deliveredOn);
  return md >= h.fromMonthDay && md <= h.toMonthDay ? h.days : p.windowDays;
}
