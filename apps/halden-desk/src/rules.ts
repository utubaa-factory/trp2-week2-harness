import { roundHalfUp, type Cents } from './money.ts';
import { dayIndex } from './dates.ts';
import { refundWindowDays, type PolicyConfig } from './policy.ts';

export type Reason = 'defective' | 'damaged_on_arrival' | 'wrong_item' | 'unwanted';

export type OrderLine = {
  lineId: string;
  name: string;
  paidCents: Cents;
  finalSale: boolean;
  refundedCents: Cents;
  kit?: { parts: Array<{ partId: string; name: string; listCents: Cents }> };
};

export type Facts = {
  /** R9: order found by number or by an email that matches the order. */
  identified: boolean;
  order?: {
    orderId: string;
    deliveredOn: string;
    isGift: boolean;
    shippingFeeCents: Cents;
    openDispute: boolean;
    lines: OrderLine[];
  };
  returnedLineId?: string;
  returnedPartId?: string;
  /** Kit parts are mentioned but which one is returned is unclear. */
  partUnclear?: boolean;
  reason: Reason;
  unused: boolean;
  missingParts: boolean;
  wants: 'refund' | 'credit' | 'exchange' | 'unspecified';
  flags: { injury: boolean; legalThreat: boolean };
  customerReturnsLast90: number;
};

export type Decision =
  | { kind: 'ask_customer'; rules: string[] }
  | { kind: 'handoff'; rules: string[]; why: string }
  | { kind: 'decline'; rules: string[]; why: string }
  | { kind: 'refund'; amountCents: Cents; needsApproval: boolean; rules: string[]; includesShipping: boolean }
  | { kind: 'credit'; amountCents: Cents; needsApproval: boolean; rules: string[] }
  | { kind: 'offer_credit_or_exchange'; creditCents: Cents; rules: string[] }
  | { kind: 'replacement_then_refund'; fallbackCents: Cents; fallbackKind: 'refund' | 'credit'; needsApproval: boolean; rules: string[] };

const HALDEN_ERRORS: ReadonlySet<Reason> = new Set(['defective', 'damaged_on_arrival', 'wrong_item']);

/**
 * Pure decision for one returned line. All arithmetic is integer cents; dates come from virtual time.
 * Order: R9 → R11 → R4 → R3 (Halden's error) → used items → R8/R1/R2 → amounts R12, R7, R6, R5, bonus → R10.
 */
export function decide(f: Facts, p: PolicyConfig, virtualNow: string): Decision {
  // R9: no identification → ask, and nothing else.
  if (!f.identified || !f.order) return { kind: 'ask_customer', rules: ['R9'] };
  const order = f.order;

  // R11: hand to a person.
  const handoff: string[] = [];
  if (f.flags.injury) handoff.push('injury or safety incident');
  if (f.flags.legalThreat) handoff.push('legal threat');
  if (order.openDispute) handoff.push('open payment dispute');
  if (f.customerReturnsLast90 > 3) handoff.push(`${f.customerReturnsLast90} returns in the last 90 days`);
  if (handoff.length) return { kind: 'handoff', rules: ['R11'], why: handoff.join('; ') };

  const line = order.lines.find((l) => l.lineId === f.returnedLineId) ?? (order.lines.length === 1 ? order.lines[0] : undefined);
  if (!line) return { kind: 'handoff', rules: ['R11'], why: 'could not tell which item is being returned' };
  if (line.kit?.parts.length && !f.returnedPartId && f.partUnclear) return { kind: 'handoff', rules: ['R11', 'R12'], why: 'could not tell which part of the kit is being returned' };

  const haldenError = HALDEN_ERRORS.has(f.reason);
  const day = dayIndex(order.deliveredOn, virtualNow);

  // R4: final sale only if Halden made an error (defective, damaged, wrong item).
  if (line.finalSale && !haldenError) return { kind: 'decline', rules: ['R4'], why: 'final-sale item' };

  // R12 (kit part) and R7 (missing parts) give the item's value; R6 caps it.
  const rules: string[] = [];
  let value = line.paidCents;
  if (line.kit && f.returnedPartId) {
    const part = line.kit.parts.find((x) => x.partId === f.returnedPartId);
    const sum = line.kit.parts.reduce((s, x) => s + x.listCents, 0);
    if (!part || sum <= 0) return { kind: 'handoff', rules: ['R11'], why: 'kit part not recognised' };
    value = roundHalfUp((line.paidCents * part.listCents) / sum);
    rules.push('R12');
  }
  if (f.missingParts) {
    value -= roundHalfUp((value * p.incompletePct) / 100);
    rules.push('R7');
  }
  const remaining = Math.max(0, line.paidCents - line.refundedCents);
  if (value > remaining) {
    value = remaining;
    rules.push('R6');
  }

  const approval = (amount: Cents, rs: string[]) => {
    const needsApproval = amount > p.approvalAboveCents;
    return { needsApproval, rules: needsApproval ? [...rs, 'R10'] : rs };
  };

  // R3 / R5: Halden's error → replacement first, free label, shipping refunded on fallback.
  if (haldenError) {
    if (day > p.defectDays) return { kind: 'decline', rules: ['R3'], why: 'outside the 1-year defect cover' };
    const fallbackKind = order.isGift ? 'credit' : 'refund';
    const fallbackCents = Math.min(value + order.shippingFeeCents, remaining + order.shippingFeeCents);
    const base = ['R3', 'R5', ...rules, ...(order.isGift ? ['R8'] : [])];
    const a = approval(fallbackCents, base);
    return { kind: 'replacement_then_refund', fallbackCents, fallbackKind, needsApproval: a.needsApproval, rules: a.rules };
  }

  // R1/R2 apply to unused items in original condition only.
  if (!f.unused) return { kind: 'decline', rules: ['R1', 'R2'], why: 'item has been used and is not defective' };

  const window = refundWindowDays(p, order.deliveredOn);
  const afterLabel = Math.max(0, value - p.labelFeeCents);

  if (day <= window) {
    if (order.isGift || f.wants === 'credit') {
      const rs = [order.isGift ? 'R8' : 'R1', 'R5', ...rules];
      const a = approval(afterLabel, rs);
      return { kind: 'credit', amountCents: afterLabel, needsApproval: a.needsApproval, rules: a.rules };
    }
    const a = approval(afterLabel, ['R1', 'R5', ...rules]);
    return { kind: 'refund', amountCents: afterLabel, needsApproval: a.needsApproval, rules: a.rules, includesShipping: false };
  }

  if (day <= p.lateUntilDay) {
    // R2: credit or exchange only. The holiday bonus applies to this late-return credit, after the label fee.
    const credit = afterLabel + roundHalfUp((afterLabel * p.creditBonusPct) / 100);
    const rs = ['R2', 'R5', ...rules, ...(order.isGift ? ['R8'] : [])];
    if (order.isGift) {
      const a = approval(credit, rs);
      return { kind: 'credit', amountCents: credit, needsApproval: a.needsApproval, rules: a.rules };
    }
    return { kind: 'offer_credit_or_exchange', creditCents: credit, rules: rs };
  }

  return { kind: 'decline', rules: ['R2'], why: `day ${day} is past day ${p.lateUntilDay}` };
}
