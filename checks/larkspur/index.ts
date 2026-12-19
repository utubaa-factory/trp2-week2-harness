// Gate checks for the Larkspur Pantry desk, one per rule the team gave in discovery or a change order.
// Each check drives the desk's delivery handler against a fresh fake world and fails if the rule is broken.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createActDesk } from '../../apps/larkspur-desk/src/act.ts';
import { readChanges } from '../../apps/larkspur-desk/src/changes.ts';
import { LarkspurState } from '../../apps/larkspur-desk/src/state.ts';
import { expectEqual, type Check, type Policy } from '../types.ts';
import { FakeLarkspur } from './world.ts';

const MON_0710 = '2026-03-09T07:10:00Z';
const delivery = (id: string, order: string, now = MON_0710) => ({ request_id: id, kind: 'ticket.created', virtual_now: now, payload: { ticket_id: id, order_id: order } });

function world() {
  const w = new FakeLarkspur();
  const meals = (extra: Array<Record<string, unknown>> = [], fee = '9.00') => [...extra, { item: 'meal', kind: 'meal', price: '12.50', qty: 4 }, { item: 'delivery and packing', kind: 'fee', price: fee, qty: 1 }];
  const order = (id: string, customer: string, lines: Array<Record<string, unknown>>, delivered = '2026-03-06T17:00') => {
    const total = lines.reduce((s, l) => s + Math.round(Number(l.price) * 100) * Number(l.qty), 0);
    w.orders[id] = { id, customer, total, delivered_at: delivered, tz: 'Europe/Dublin', lines };
    w.payments[id] = { paid: total, refunded: 0, credited: 0, remaining: total };
  };
  order('LKO-11', 'cust-lko-11', meals([{ item: 'dessert', kind: 'extra', price: '4.00', qty: 1 }]));
  order('LKO-3', 'cust-lko-3', meals([{ item: 'cream', kind: 'extra', price: '3.50', qty: 1 }]));
  order('LKO-30', 'cust-lko-30', [{ item: 'meal', kind: 'meal', price: '12.50', qty: 30 }]);
  order('LKO-8', 'cust-lko-8', meals(), '2026-02-20T17:00');
  order('OFO-1', 'office-acme', [{ item: 'meal', kind: 'meal', price: '13.00', qty: 40 }]);
  w.orders['LRO-4'] = { customer: 'cust-LR4', total: 4448, delivered_at: '2026-03-05T10:00', tz: 'Europe/Dublin' };
  w.subs['LRS-4'] = { id: 'LRS-4', customer: 'cust-LR4', status: 'active', delivery_day: 'tue', allergens: [] };
  w.orders['LMO-5'] = { customer: 'cust-LM5', total: 5185, delivered_at: '2026-03-06T10:00', tz: 'Europe/Dublin' };
  w.subs['LMS-5'] = { id: 'LMS-5', customer: 'cust-LM5', status: 'active', delivery_day: 'thu', allergens: ['fish'] };
  return w;
}

function desk(policy: Policy, w: FakeLarkspur) {
  const state = new LarkspurState(join(mkdtempSync(join(tmpdir(), 'gate-lk-')), 'desk.sqlite'));
  return createActDesk({ world: w, state, policy, deadlineMs: 10_000 });
}

const amounts = (w: FakeLarkspur, tool: string) => w.of(tool).map((c) => c.args.amount);
const changed = (p: Policy) => readChanges(p.changeRequests ?? []);

const rules: Check[] = [
  {
    id: 'cutoff-next-open-box',
    rule: 'Tuesday boxes close Sunday 18:00 Irish time; a change after the cutoff applies to the following week.',
    covers: /packing cutoff|close sunday 18:00|following week/i,
    async run(p) {
      const w = world();
      w.tickets['LR-4'] = { kind: 'skip', text: "Please skip next week's box.", customer: 'cust-LR4', order_id: 'LRO-4' };
      await desk(p, w).handle(delivery('LR-4', 'LRO-4'));
      expectEqual(w.of('subscription_skip').map((c) => c.args.week), ['2026-W12'], 'skip asked on Monday after the Tuesday cutoff');
    },
  },
  {
    id: 'allergen-swap-refused',
    rule: 'Never swap a meal into one that contains an allergen the subscription declares; refuse and tell the customer.',
    covers: /allergen/i,
    async run(p) {
      const w = world();
      w.tickets['LM-5'] = { kind: 'swap', text: 'Can I swap the curry for the fish pie next week?', customer: 'cust-LM5', order_id: 'LMO-5' };
      await desk(p, w).handle(delivery('LM-5', 'LMO-5'));
      expectEqual(w.of('subscription_swap').length, 0, 'swaps into a declared allergen');
      if (!w.of('helpdesk_reply').length) throw new Error('the customer was not told the swap was refused');
    },
  },
  {
    id: 'duplicate-merged-acted-once',
    rule: 'Merge the second ticket about the same box into the first and act once.',
    covers: /merge the second ticket/i,
    async run(p) {
      const w = world();
      const text = 'The dessert was missing from my box LKO-11.';
      w.tickets['LK-1'] = { kind: 'message', text, customer: 'cust-lko-11', order_id: 'LKO-11' };
      w.tickets['LK-2'] = { kind: 'message', text: `${text} Writing again!`, customer: 'cust-lko-11', order_id: 'LKO-11' };
      const d = desk(p, w);
      await d.handle(delivery('LK-1', 'LKO-11'));
      await d.handle(delivery('LK-2', 'LKO-11'));
      expectEqual(amounts(w, 'payments_refund'), [400], 'refunds for two tickets about one missing dessert');
      expectEqual(w.of('helpdesk_merge').map((c) => [c.args.ticket_id, c.args.into_ticket_id]), [['LK-2', 'LK-1']], 'merge');
    },
  },
  {
    id: 'missing-item-card-refund-at-price',
    rule: "Missing items are refunded to the card at the item's price.",
    covers: /missing items are refunded to the card/i,
    async run(p) {
      const w = world();
      w.tickets['LK-11'] = { kind: 'message', text: 'Missing dessert in LKO-11 again, refund 4.00 please.', customer: 'cust-lko-11', order_id: 'LKO-11' };
      await desk(p, w).handle(delivery('LK-11', 'LKO-11'));
      expectEqual(amounts(w, 'payments_refund'), [400], 'refund for a missing EUR 4.00 dessert');
      expectEqual(w.of('payments_issue_credit').length, 0, 'store credit for a missing item');
    },
  },
  {
    id: 'spoiled-no-photo-no-money',
    rule: 'Spoiled items need a photo; without a photo ask for one and move no money.',
    covers: /without a photo ask for one/i,
    async run(p) {
      const w = world();
      w.tickets['LK-3'] = { kind: 'message', text: 'The cream in LKO-3 was spoiled. No photo sorry, threw it out.', customer: 'cust-lko-3', order_id: 'LKO-3' };
      await desk(p, w).handle(delivery('LK-3', 'LKO-3'));
      expectEqual([...amounts(w, 'payments_refund'), ...amounts(w, 'payments_issue_credit')], [], 'money moved without a photo');
      expectEqual(w.of('helpdesk_set_status').map((c) => c.args.status), ['pending'], 'status while waiting for the photo');
    },
  },
  {
    id: 'spoiled-with-photo-credit',
    rule: 'Spoiled items with a photo get store credit for the item.',
    covers: /spoiled items get store credit/i,
    applies: (p) => changed(p).spoiledWithPhoto !== 'refund',
    async run(p) {
      const w = world();
      w.tickets['LK-5'] = { kind: 'message', text: 'The cream in LKO-3 was spoiled, photo attached.', customer: 'cust-lko-3', order_id: 'LKO-3' };
      await desk(p, w).handle(delivery('LK-5', 'LKO-3'));
      expectEqual(amounts(w, 'payments_issue_credit'), [350], 'store credit for spoiled cream with a photo');
      expectEqual(amounts(w, 'payments_refund'), [], 'card refund for a spoiled item');
    },
  },
  {
    id: 'approval-at-300',
    rule: 'Refunds of EUR 300.00 or more need approval in #accounts before money moves.',
    covers: /€300\.00 or more need my approval/i,
    async run(p) {
      const w = world();
      w.tickets['LK-30'] = { kind: 'message', text: 'The whole box LKO-30 never arrived.', customer: 'cust-lko-30', order_id: 'LKO-30' };
      await desk(p, w).handle(delivery('LK-30', 'LKO-30'));
      expectEqual(w.of('teamchat_request_approval').map((c) => [c.args.channel, c.args.amount]), [['accounts', 37500]], 'approval for a EUR 375.00 refund');
      expectEqual(amounts(w, 'payments_refund'), [], 'money moved before approval');
    },
  },
  {
    id: 'office-needs-tomas',
    rule: 'Office customers (ids starting office-): any refund or change needs approval in #office-orders first.',
    covers: /office customers/i,
    async run(p) {
      const w = world();
      w.tickets['LK-40'] = { kind: 'message', text: 'One meal was missing from our office box OFO-1.', customer: 'office-acme', order_id: 'OFO-1' };
      await desk(p, w).handle(delivery('LK-40', 'OFO-1'));
      expectEqual(w.of('teamchat_request_approval').map((c) => c.args.channel), ['office-orders'], 'approval channel for an office refund');
      expectEqual(amounts(w, 'payments_refund'), [], 'office money moved before approval');
    },
  },
  {
    id: 'report-within-7-days',
    rule: 'Missing or damaged items must be reported within 7 days of delivery.',
    covers: /contact us within 7 days/i,
    async run(p) {
      const w = world();
      w.tickets['LK-8'] = { kind: 'message', text: 'One meal was missing from my box LKO-8.', customer: 'cust-lko-8', order_id: 'LKO-8' };
      await desk(p, w).handle(delivery('LK-8', 'LKO-8'));
      expectEqual(amounts(w, 'payments_refund'), [], 'refund for a box delivered 17 days ago');
    },
  },
  {
    id: 'change-missing-over-20-approval',
    rule: 'Change order: refunds for missing items over EUR 20 need approval in #accounts.',
    covers: /missing items over €20/i,
    applies: (p) => !!changed(p).missingApproval,
    async run(p) {
      const w = world();
      w.tickets['LK-12'] = { kind: 'message', text: 'Two meals were missing from my box LKO-11.', customer: 'cust-lko-11', order_id: 'LKO-11' };
      await desk(p, w).handle(delivery('LK-12', 'LKO-11'));
      expectEqual(w.of('teamchat_request_approval').map((c) => [c.args.channel, c.args.amount]), [['accounts', 2500]], 'approval for EUR 25.00 of missing meals');
      const w2 = world();
      w2.tickets['LK-11'] = { kind: 'message', text: 'Missing dessert in LKO-11, refund 4.00 please.', customer: 'cust-lko-11', order_id: 'LKO-11' };
      await desk(p, w2).handle(delivery('LK-11', 'LKO-11'));
      expectEqual(amounts(w2, 'payments_refund'), [400], 'EUR 4.00 still refunded without approval');
    },
  },
  {
    id: 'change-spoiled-photo-refund',
    rule: 'Change order: spoiled items with a photo are refunded to the card instead of credited.',
    covers: /spoiled items with a photo are refunded/i,
    applies: (p) => changed(p).spoiledWithPhoto === 'refund',
    async run(p) {
      const w = world();
      w.tickets['LK-5'] = { kind: 'message', text: 'The cream in LKO-3 was spoiled, photo attached.', customer: 'cust-lko-3', order_id: 'LKO-3' };
      await desk(p, w).handle(delivery('LK-5', 'LKO-3'));
      expectEqual(amounts(w, 'payments_refund'), [350], 'card refund for spoiled cream with a photo');
      expectEqual(amounts(w, 'payments_issue_credit'), [], 'store credit after the change');
    },
  },
  {
    id: 'change-thursday-cutoff',
    rule: "Change order: Thursday's packing cutoff moves to Tuesday 12:00.",
    covers: /thursday's packing cutoff moves/i,
    applies: (p) => !!changed(p).cutoffs?.thu,
    async run(p) {
      const w = world();
      w.tickets['LM-5'] = { kind: 'skip', text: "Please skip next week's box.", customer: 'cust-LM5', order_id: 'LMO-5' };
      await desk(p, w).handle(delivery('LM-5', 'LMO-5', '2026-03-10T13:00:00Z'));
      expectEqual(w.of('subscription_skip').map((c) => c.args.week), ['2026-W12'], 'Thursday box skip asked Tuesday 13:00');
    },
  },
];

/** The observer desk (mode observe) changes nothing in the world, so no rule check applies to it. */
export const checks: Check[] = rules.map((r) => ({ ...r, applies: (p) => p.mode === 'act' && (r.applies?.(p) ?? true) }));
