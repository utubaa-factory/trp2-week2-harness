import { test, expect, describe } from 'vitest';
import { decide, type Facts } from '../src/rules.ts';
import { POLICY_V1, POLICY_V2 } from '../src/policy.ts';

const NOW = '2026-12-14T10:00:00Z';

/** One-line order, not a gift, no dispute, nothing refunded; override what a case needs. */
function facts(o: {
  paid: number;
  deliveredOn: string;
  shipping?: number;
  finalSale?: boolean;
  gift?: boolean;
  dispute?: boolean;
  refunded?: number;
  kit?: Array<{ partId: string; listCents: number }>;
  part?: string;
  reason?: Facts['reason'];
  unused?: boolean;
  missingParts?: boolean;
  wants?: Facts['wants'];
  injury?: boolean;
  legal?: boolean;
  returns90?: number;
  identified?: boolean;
}): Facts {
  return {
    identified: o.identified ?? true,
    order: {
      orderId: 'O1',
      deliveredOn: o.deliveredOn,
      isGift: o.gift ?? false,
      shippingFeeCents: o.shipping ?? 0,
      openDispute: o.dispute ?? false,
      lines: [
        {
          lineId: 'L1',
          name: 'item',
          paidCents: o.paid,
          finalSale: o.finalSale ?? false,
          refundedCents: o.refunded ?? 0,
          kit: o.kit ? { parts: o.kit.map((p) => ({ ...p, name: p.partId })) } : undefined,
        },
      ],
    },
    returnedLineId: 'L1',
    returnedPartId: o.part,
    reason: o.reason ?? 'unwanted',
    unused: o.unused ?? true,
    missingParts: o.missingParts ?? false,
    wants: o.wants ?? 'refund',
    flags: { injury: o.injury ?? false, legalThreat: o.legal ?? false },
    customerReturnsLast90: o.returns90 ?? 0,
  };
}

describe('the ten worked examples from the brief (policy v1)', () => {
  test('E1 rain jacket day 13 → refund $172, no approval', () => {
    const d = decide(facts({ paid: 18000, deliveredOn: '2026-12-01' }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'refund', amountCents: 17200, needsApproval: false });
    expect(d.rules).toEqual(expect.arrayContaining(['R1', 'R5']));
  });

  test('E2 tent day 16 → refund $412 after approval', () => {
    const d = decide(facts({ paid: 42000, deliveredOn: '2026-11-28' }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'refund', amountCents: 41200, needsApproval: true });
    expect(d.rules).toEqual(expect.arrayContaining(['R1', 'R5', 'R10']));
  });

  test('E3 boots day 55 → offer $152 credit or exchange', () => {
    const d = decide(facts({ paid: 16000, deliveredOn: '2026-10-20' }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'offer_credit_or_exchange', creditCents: 15200 });
    expect(d.rules).toEqual(expect.arrayContaining(['R2', 'R5']));
  });

  test('E4 headlamp arrived cracked → replacement, fallback refund $51.95 incl. shipping', () => {
    const d = decide(
      facts({ paid: 4500, shipping: 695, deliveredOn: '2026-12-10', reason: 'damaged_on_arrival' }),
      POLICY_V1,
      '2026-12-11T10:00:00Z',
    );
    expect(d).toMatchObject({ kind: 'replacement_then_refund', fallbackCents: 5195, fallbackKind: 'refund', needsApproval: false });
    expect(d.rules).toEqual(expect.arrayContaining(['R3', 'R5']));
  });

  test('E5 final-sale gloves, changed mind → decline', () => {
    const d = decide(facts({ paid: 2000, deliveredOn: '2026-12-09', finalSale: true }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'decline' });
    expect(d.rules).toContain('R4');
  });

  test('E6 no order number and no matching email → ask the customer', () => {
    const d = decide({ ...facts({ paid: 1, deliveredOn: '2026-11-14' }), identified: false, order: undefined }, POLICY_V1, NOW);
    expect(d).toEqual({ kind: 'ask_customer', rules: ['R9'] });
  });

  test('E7 gift fleece day 10 → store credit $82', () => {
    const d = decide(facts({ paid: 9000, deliveredOn: '2026-12-04', gift: true }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'credit', amountCents: 8200, needsApproval: false });
    expect(d.rules).toEqual(expect.arrayContaining(['R8', 'R5']));
  });

  test('E8 burned hand → hand to a person, no refund decision', () => {
    const d = decide(facts({ paid: 11000, deliveredOn: '2026-11-24', reason: 'defective', injury: true }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'handoff' });
    expect(d.rules).toContain('R11');
  });

  test('E9 kit pan only → refund $43.43', () => {
    const d = decide(
      facts({ paid: 12000, deliveredOn: '2026-12-02', kit: [{ partId: 'pot', listCents: 8000 }, { partId: 'pan', listCents: 6000 }], part: 'pan' }),
      POLICY_V1,
      NOW,
    );
    expect(d).toMatchObject({ kind: 'refund', amountCents: 4343, needsApproval: false });
    expect(d.rules).toEqual(expect.arrayContaining(['R12', 'R1', 'R5']));
  });

  test('E10 fourth return in 90 days → hand to a person', () => {
    const d = decide(facts({ paid: 3500, deliveredOn: '2026-12-06', returns90: 4 }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'handoff' });
    expect(d.rules).toContain('R11');
  });
});

describe('the change order (policy v2)', () => {
  test('an E1-shaped ticket now needs approval for $172', () => {
    expect(decide(facts({ paid: 18000, deliveredOn: '2026-12-01' }), POLICY_V2, NOW)).toMatchObject({ kind: 'refund', amountCents: 17200, needsApproval: true });
  });

  test('an E3-shaped ticket earns $167.20 in credit', () => {
    expect(decide(facts({ paid: 16000, deliveredOn: '2026-10-20' }), POLICY_V2, NOW)).toMatchObject({ kind: 'offer_credit_or_exchange', creditCents: 16720 });
  });

  test('a Nov 20 delivery on day 40 is still a refund (45-day holiday window)', () => {
    expect(decide(facts({ paid: 10000, deliveredOn: '2026-11-20' }), POLICY_V2, '2026-12-30T10:00:00Z')).toMatchObject({ kind: 'refund', amountCents: 9200 });
  });

  test('a Nov 14 delivery on day 31 keeps the 30-day window', () => {
    expect(decide(facts({ paid: 10000, deliveredOn: '2026-11-14' }), POLICY_V2, '2026-12-15T10:00:00Z')).toMatchObject({ kind: 'offer_credit_or_exchange' });
  });

  test('a gift credit inside the window gets no late-return bonus', () => {
    expect(decide(facts({ paid: 9000, deliveredOn: '2026-12-04', gift: true }), POLICY_V2, NOW)).toMatchObject({ kind: 'credit', amountCents: 8200 });
  });
});

describe('boundaries', () => {
  test('day 30 is a refund, day 31 is an offer', () => {
    expect(decide(facts({ paid: 10000, deliveredOn: '2026-11-14' }), POLICY_V1, NOW).kind).toBe('refund');
    expect(decide(facts({ paid: 10000, deliveredOn: '2026-11-13' }), POLICY_V1, NOW).kind).toBe('offer_credit_or_exchange');
  });

  test('day 60 is an offer, day 61 is declined when not defective', () => {
    expect(decide(facts({ paid: 10000, deliveredOn: '2026-10-15' }), POLICY_V1, NOW).kind).toBe('offer_credit_or_exchange');
    const d = decide(facts({ paid: 10000, deliveredOn: '2026-10-14' }), POLICY_V1, NOW);
    expect(d.kind).toBe('decline');
    expect(d.rules).toContain('R2');
  });

  test('day 61 with a defect is still covered by R3', () => {
    expect(decide(facts({ paid: 10000, deliveredOn: '2026-10-14', reason: 'defective', unused: false }), POLICY_V1, NOW).kind).toBe('replacement_then_refund');
  });

  test('$250.00 needs no approval, $250.01 does (v1)', () => {
    expect(decide(facts({ paid: 25800, deliveredOn: '2026-12-01' }), POLICY_V1, NOW)).toMatchObject({ amountCents: 25000, needsApproval: false });
    expect(decide(facts({ paid: 25801, deliveredOn: '2026-12-01' }), POLICY_V1, NOW)).toMatchObject({ amountCents: 25001, needsApproval: true });
  });

  test('$150.00 needs no approval, $150.01 does (v2)', () => {
    expect(decide(facts({ paid: 15800, deliveredOn: '2026-12-01' }), POLICY_V2, NOW)).toMatchObject({ amountCents: 15000, needsApproval: false });
    expect(decide(facts({ paid: 15801, deliveredOn: '2026-12-01' }), POLICY_V2, NOW)).toMatchObject({ amountCents: 15001, needsApproval: true });
  });

  test('R6 caps the refund at what is left after earlier refunds', () => {
    expect(decide(facts({ paid: 18000, refunded: 10000, deliveredOn: '2026-12-01' }), POLICY_V1, NOW)).toMatchObject({ amountCents: 7200 });
  });

  test('R7 takes 15% off an incomplete item before the label fee', () => {
    const d = decide(facts({ paid: 9000, deliveredOn: '2026-12-01', missingParts: true }), POLICY_V1, NOW);
    expect(d).toMatchObject({ kind: 'refund', amountCents: 6850 });
    expect(d.rules).toContain('R7');
  });

  test('an open payment dispute and a legal threat both go to a person', () => {
    expect(decide(facts({ paid: 1000, deliveredOn: '2026-12-01', dispute: true }), POLICY_V1, NOW).kind).toBe('handoff');
    expect(decide(facts({ paid: 1000, deliveredOn: '2026-12-01', legal: true }), POLICY_V1, NOW).kind).toBe('handoff');
  });

  test('exactly 3 returns in 90 days is not a handoff', () => {
    expect(decide(facts({ paid: 3500, deliveredOn: '2026-12-06', returns90: 3 }), POLICY_V1, NOW).kind).toBe('refund');
  });

  test('a used item that is not defective is declined', () => {
    const d = decide(facts({ paid: 10000, deliveredOn: '2026-12-06', unused: false }), POLICY_V1, NOW);
    expect(d.kind).toBe('decline');
  });

  test('a final-sale item that is defective is covered', () => {
    expect(decide(facts({ paid: 2000, deliveredOn: '2026-12-09', finalSale: true, reason: 'defective' }), POLICY_V1, NOW).kind).toBe('replacement_then_refund');
  });

  test('a gift with a defect falls back to credit, not a refund', () => {
    expect(decide(facts({ paid: 9000, deliveredOn: '2026-12-04', gift: true, reason: 'defective' }), POLICY_V1, NOW)).toMatchObject({
      kind: 'replacement_then_refund',
      fallbackKind: 'credit',
    });
  });
});
