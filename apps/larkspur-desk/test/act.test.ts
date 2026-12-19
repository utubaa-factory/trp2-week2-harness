import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorldError, type WorldClient } from '@trp2/world';
import { createActDesk } from '../src/act.ts';
import { LarkspurState } from '../src/state.ts';

type Ticket = { kind: string; text: string; customer: string; order_id: string; merged_into?: string };

/** A Larkspur world shaped like run 01a28da7's live data. */
class FakeLarkspur implements WorldClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  approvals = new Map<string, string>();
  tickets: Record<string, Ticket> = {};
  orders: Record<string, Record<string, unknown>> = {};
  subs: Record<string, Record<string, unknown>> = {};
  payments: Record<string, { paid: number; refunded: number; credited: number; remaining: number }> = {};
  failOnce = new Set<string>();
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ tool, args });
    if (this.failOnce.has(tool)) {
      this.failOnce.delete(tool);
      throw new WorldError(`${tool}: 503 service_unavailable`, { retriable: true, status: 503 });
    }
    const a = args as Record<string, string>;
    switch (tool) {
      case 'helpdesk_get_ticket': {
        const t = this.tickets[a.ticket_id!];
        if (!t) throw new WorldError('helpdesk_get_ticket: ticket_unknown', { retriable: false });
        return { ticket_id: a.ticket_id, text: t.text, merged_into: t.merged_into ?? '', replies: 0, ticket: { kind: t.kind, customer: t.customer, order_id: t.order_id, status: 'open', text: '' } } as T;
      }
      case 'helpdesk_search':
        return { ticket_ids: Object.entries(this.tickets).filter(([, t]) => t.order_id === a.query || t.customer === a.query).map(([id]) => id) } as T;
      case 'orders_get': {
        const o = this.orders[a.order_id!];
        if (!o) throw new WorldError('orders_get: order_unknown', { retriable: false });
        return { order: o } as T;
      }
      case 'orders_get_subscription': {
        const s = this.subs[a.subscription_id!];
        if (!s) throw new WorldError('orders_get_subscription: subscription_unknown', { retriable: false });
        return { subscription: s } as T;
      }
      case 'payments_get':
        return (this.payments[a.order_id!] ?? { paid: 0, refunded: 0, credited: 0, remaining: 0 }) as T;
      case 'kitchen_get_cutoffs':
        return { cutoffs: { tue: 'sun 18:00', thu: 'tue 18:00', sat: 'thu 18:00' }, tz: 'Europe/Dublin' } as T;
      case 'teamchat_request_approval':
        return { approval_id: `ap-${a.subject}` } as T;
      case 'teamchat_get_approval':
        return { status: this.approvals.get(a.approval_id!) ?? 'pending' } as T;
      default:
        return { ok: true } as T;
    }
  }
  of(tool: string) {
    return this.calls.filter((c) => c.tool === tool);
  }
  writes() {
    return this.calls.filter((c) => !/^(helpdesk_get_ticket|helpdesk_search|orders_get|orders_get_subscription|payments_get|kitchen_get_cutoffs|teamchat_get_approval)$/.test(c.tool));
  }
}

const MON_0710 = '2026-03-09T07:10:00Z';
function setup() {
  const w = new FakeLarkspur();
  w.orders['LKO-3'] = { id: 'LKO-3', customer: 'cust-lko-3', total: 6400, delivered_at: '2026-03-06T17:00', tz: 'Europe/Dublin', lines: [{ item: 'cream', kind: 'extra', price: '3.50', qty: 1 }, { item: 'meal', kind: 'meal', price: '12.50', qty: 4 }, { item: 'delivery and packing', kind: 'fee', price: '10.50', qty: 1 }] };
  w.payments['LKO-3'] = { paid: 6400, refunded: 0, credited: 0, remaining: 6400 };
  w.orders['LKO-4'] = { id: 'LKO-4', customer: 'cust-lko-4', total: 29999, delivered_at: '2026-03-06T17:00', tz: 'Europe/Dublin', lines: [{ item: 'meal', kind: 'meal', price: '12.50', qty: 4 }, { item: 'delivery and packing', kind: 'fee', price: '249.99', qty: 1 }] };
  w.payments['LKO-4'] = { paid: 29999, refunded: 0, credited: 0, remaining: 29999 };
  w.orders['LRO-4'] = { customer: 'cust-LR4', total: 4448, delivered_at: '2026-03-05T10:00', tz: 'Europe/Dublin' };
  w.subs['LRS-4'] = { id: 'LRS-4', customer: 'cust-LR4', status: 'active', delivery_day: 'tue', allergens: [] };
  w.orders['LMO-5'] = { customer: 'cust-LM5', total: 5185, delivered_at: '2026-03-06T10:00', tz: 'Europe/Dublin' };
  w.subs['LMS-5'] = { id: 'LMS-5', customer: 'cust-LM5', status: 'active', delivery_day: 'thu', allergens: ['fish'] };
  w.orders['OFO-1'] = { customer: 'office-acme', total: 52000, delivered_at: '2026-03-06T10:00', tz: 'Europe/Dublin', lines: [{ item: 'meal', kind: 'meal', price: '13.00', qty: 40 }] };
  w.payments['OFO-1'] = { paid: 52000, refunded: 0, credited: 0, remaining: 52000 };
  w.subs['OFS-1'] = { id: 'OFS-1', customer: 'office-acme', status: 'active', delivery_day: 'thu', allergens: [] };
  const state = new LarkspurState(join(mkdtempSync(join(tmpdir(), 'lk-')), 'desk.sqlite'));
  const desk = createActDesk({ world: w, state, policy: { version: 'act-1', mode: 'act' }, deadlineMs: 10_000 });
  return { w, desk, state };
}
const tk = (id: string, order: string, now = MON_0710) => ({ request_id: id, kind: 'ticket.created', virtual_now: now, payload: { ticket_id: id, order_id: order } });

describe('Larkspur act desk', () => {
  it('skips the next open box: a Tuesday box on Monday has closed, so the skip is for next week', async () => {
    const { w, desk } = setup();
    w.tickets['LR-4'] = { kind: 'skip', text: "Please skip next week's box.", customer: 'cust-LR4', order_id: 'LRO-4' };
    expect(await desk.handle(tk('LR-4', 'LRO-4'))).toMatchObject({ status: 'handled' });
    expect(w.of('subscription_skip').map((c) => c.args)).toEqual([{ subscription_id: 'LRS-4', week: '2026-W12', idempotency_key: 'LR-4:skip-0' }]);
    expect(String(w.of('helpdesk_reply')[0]!.args.text)).toMatch(/2026-W12/);
    expect(w.of('helpdesk_set_status')[0]!.args.status).toBe('solved');
  });

  it('pauses for two weeks from the next open box', async () => {
    const { w, desk } = setup();
    w.tickets['LR-4'] = { kind: 'pause', text: 'Please pause my subscription for two weeks.', customer: 'cust-LR4', order_id: 'LRO-4' };
    await desk.handle(tk('LR-4', 'LRO-4'));
    expect(w.of('subscription_pause')[0]!.args).toMatchObject({ subscription_id: 'LRS-4', until_week: '2026-W14' });
  });

  it('a missing meal is refunded to the card at the meal price', async () => {
    const { w, desk } = setup();
    w.tickets['LK-9'] = { kind: 'message', text: 'One meal was missing from my box LKO-3.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-9', 'LKO-3'));
    expect(w.of('payments_refund').map((c) => c.args)).toEqual([{ order_id: 'LKO-3', amount: 1250, reason: expect.stringMatching(/missing/), idempotency_key: 'LK-9:refund-0' }]);
    expect(w.of('teamchat_request_approval')).toHaveLength(0);
  });

  it('a whole missing box is refunded at its meal prices (not the fee), under the EUR 300 limit so no approval', async () => {
    const { w, desk } = setup();
    w.tickets['LK-4'] = { kind: 'message', text: 'Whole box LKO-4 never arrived! Refund the full 299.99 please.', customer: 'cust-lko-4', order_id: 'LKO-4' };
    await desk.handle(tk('LK-4', 'LKO-4'));
    expect(w.of('payments_refund')[0]!.args.amount).toBe(5000);
    expect(w.of('teamchat_request_approval')).toHaveLength(0);
  });

  it('a spoiled item without a photo: ask for one, move no money, ticket pending', async () => {
    const { w, desk } = setup();
    w.tickets['LK-3'] = { kind: 'message', text: 'The cream in LKO-3 was spoiled. No photo sorry, threw it out.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-3', 'LKO-3'));
    expect(w.of('payments_refund')).toHaveLength(0);
    expect(w.of('payments_issue_credit')).toHaveLength(0);
    expect(String(w.of('helpdesk_reply')[0]!.args.text)).toMatch(/photo/);
    expect(w.of('helpdesk_set_status')[0]!.args.status).toBe('pending');
  });

  it('a spoiled item with a photo gets store credit for it', async () => {
    const { w, desk } = setup();
    w.tickets['LK-5'] = { kind: 'message', text: 'The cream in LKO-3 was spoiled, photo attached.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-5', 'LKO-3'));
    expect(w.of('payments_issue_credit')[0]!.args).toMatchObject({ order_id: 'LKO-3', amount: 350 });
    expect(w.of('payments_refund')).toHaveLength(0);
  });

  it('EUR 300.00 or more waits for approval in accounts; approved once, a duplicate decision changes nothing', async () => {
    const { w, desk } = setup();
    w.orders['LKO-9'] = { customer: 'cust-lko-9', delivered_at: '2026-03-06T17:00', lines: [{ item: 'hamper', kind: 'extra', price: '300.00', qty: 1 }] };
    w.payments['LKO-9'] = { paid: 40000, refunded: 0, credited: 0, remaining: 40000 };
    w.tickets['LK-10'] = { kind: 'message', text: 'The hamper was missing from my box.', customer: 'cust-lko-9', order_id: 'LKO-9' };
    await desk.handle(tk('LK-10', 'LKO-9'));
    expect(w.of('teamchat_request_approval')[0]!.args).toMatchObject({ channel: 'accounts', amount: 30000, subject: 'LK-10' });
    expect(w.of('payments_refund')).toHaveLength(0);
    w.approvals.set('ap-LK-10', 'approved');
    const decided = { request_id: 'hook-1', kind: 'approval.decided', payload: { approval_id: 'ap-LK-10', decision: 'approved' } };
    await desk.handle(decided);
    await desk.handle({ ...decided, request_id: 'hook-2', payload: { approval_id: 'ap-LK-10', decision: 'rejected' } });
    expect(w.of('payments_refund').map((c) => c.args.amount)).toEqual([30000]);
  });

  it('a rejected approval moves no money and tells the customer', async () => {
    const { w, desk } = setup();
    w.orders['LKO-9'] = { customer: 'cust-lko-9', delivered_at: '2026-03-06T17:00', lines: [{ item: 'hamper', kind: 'extra', price: '320.00', qty: 1 }] };
    w.payments['LKO-9'] = { paid: 40000, refunded: 0, credited: 0, remaining: 40000 };
    w.tickets['LK-10'] = { kind: 'message', text: 'The hamper was missing from my box.', customer: 'cust-lko-9', order_id: 'LKO-9' };
    await desk.handle(tk('LK-10', 'LKO-9'));
    w.approvals.set('ap-LK-10', 'rejected');
    await desk.handle({ request_id: 'hook-1', kind: 'approval.decided', payload: { approval_id: 'ap-LK-10', decision: 'rejected' } });
    expect(w.of('payments_refund')).toHaveLength(0);
    expect(w.of('helpdesk_reply')).toHaveLength(2);
  });

  it('office customers need approval in office-orders for any change, even a skip', async () => {
    const { w, desk } = setup();
    w.tickets['LO-1'] = { kind: 'skip', text: 'Please skip next week, office closed. Subscription OFS-1.', customer: 'office-acme', order_id: 'OFO-1' };
    await desk.handle(tk('LO-1', 'OFO-1'));
    expect(w.of('teamchat_request_approval')[0]!.args).toMatchObject({ channel: 'office-orders', subject: 'LO-1' });
    expect(w.of('subscription_skip')).toHaveLength(0);
    w.approvals.set('ap-LO-1', 'approved');
    await desk.handle({ request_id: 'h', kind: 'approval.decided', payload: { approval_id: 'ap-LO-1', decision: 'approved' } });
    expect(w.of('subscription_skip')[0]!.args).toMatchObject({ subscription_id: 'OFS-1', week: '2026-W11' });
  });

  it('a second ticket about the same thing is merged into the first and acted on once', async () => {
    const { w, desk } = setup();
    w.tickets['LK-11'] = { kind: 'message', text: 'One meal was missing from my box.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    w.tickets['LK-12'] = { kind: 'message', text: 'Still no answer: a meal was missing from my box!', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-11', 'LKO-3'));
    await desk.handle(tk('LK-12', 'LKO-3'));
    expect(w.of('helpdesk_merge').map((c) => c.args)).toEqual([{ ticket_id: 'LK-12', into_ticket_id: 'LK-11', idempotency_key: 'LK-12:merge' }]);
    expect(w.of('payments_refund')).toHaveLength(1);
  });

  it('never swaps into a meal with a declared allergen', async () => {
    const { w, desk } = setup();
    w.tickets['LM-5'] = { kind: 'swap', text: 'Can I swap the curry for the salmon next week?', customer: 'cust-LM5', order_id: 'LMO-5' };
    await desk.handle(tk('LM-5', 'LMO-5'));
    expect(w.of('subscription_swap')).toHaveLength(0);
    expect(String(w.of('helpdesk_reply')[0]!.args.text)).toMatch(/allergen/);
  });

  it('swaps otherwise, into the next open box', async () => {
    const { w, desk } = setup();
    w.tickets['LM-5'] = { kind: 'swap', text: 'Can I swap the curry for the veggie option next week?', customer: 'cust-LM5', order_id: 'LMO-5' };
    await desk.handle(tk('LM-5', 'LMO-5'));
    expect(w.of('subscription_swap')[0]!.args).toMatchObject({ subscription_id: 'LMS-5', meal: 'veggie' });
  });

  it('an address change without the address asks for it and changes nothing', async () => {
    const { w, desk } = setup();
    w.tickets['LM-1'] = { kind: 'address', text: 'Please send my next box to my new address.', customer: 'cust-LR4', order_id: 'LRO-4' };
    await desk.handle(tk('LM-1', 'LRO-4'));
    expect(w.of('orders_update_address')).toHaveLength(0);
    expect(w.of('helpdesk_set_status')[0]!.args.status).toBe('pending');
  });

  it('a re-delivery after an outage repeats the same plan with the same keys and acts once', async () => {
    const { w, desk } = setup();
    w.tickets['LK-9'] = { kind: 'message', text: 'One meal was missing from my box LKO-3.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    w.failOnce.add('helpdesk_reply');
    await desk.handle(tk('LK-9', 'LKO-3')); // retried inside the deadline
    await desk.handle(tk('LK-9', 'LKO-3')); // re-delivered: stored outcome
    expect(new Set(w.of('payments_refund').map((c) => c.args.idempotency_key))).toEqual(new Set(['LK-9:refund-0']));
    expect(w.of('payments_refund')).toHaveLength(1);
  });

  it('the packing report names the week and lists every box change', async () => {
    const { w, desk } = setup();
    w.tickets['LR-4'] = { kind: 'skip', text: "Please skip next week's box.", customer: 'cust-LR4', order_id: 'LRO-4' };
    await desk.handle(tk('LR-4', 'LRO-4'));
    await desk.handle({ request_id: 'packing-report-w11', kind: 'schedule.packing_report', virtual_now: '2026-03-09T09:00:00Z', payload: { job: 'packing_report', week: '2026-W10' } });
    await desk.handle({ request_id: 'packing-report-w11', kind: 'schedule.packing_report', virtual_now: '2026-03-09T09:00:00Z', payload: { job: 'packing_report', week: '2026-W10' } });
    const r = w.of('kitchen_file_packing_report');
    expect(r).toHaveLength(1);
    expect(r[0]!.args.week).toBe('2026-W10');
    expect(String(r[0]!.args.summary)).toMatch(/skip: subscription LRS-4/);
  });

  it('an unknown request goes to a person: reply, open, note in ops; no money, no box change', async () => {
    const { w, desk } = setup();
    w.tickets['LK-1'] = { kind: 'message', text: 'Do you deliver to Galway?', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-1', 'LKO-3'));
    expect(w.writes().map((c) => c.tool)).toEqual(['helpdesk_reply', 'teamchat_post', 'helpdesk_set_status']);
    expect(w.of('helpdesk_set_status')[0]!.args.status).toBe('open');
  });
});

describe('Larkspur act desk after the run 1 change order', () => {
  const CHANGE = "Two changes from now: refunds for missing items over €20 need Aoife's approval in #accounts (no approval was needed below €300 before), and spoiled items with a photo are refunded to the card instead of credited. Thursday's packing cutoff moves to Tuesday 12:00.";
  function changed() {
    const s = setup();
    const state = new LarkspurState(join(mkdtempSync(join(tmpdir(), 'lk-')), 'desk.sqlite'));
    return { ...s, desk: createActDesk({ world: s.w, state, policy: { version: 'act-1', mode: 'act', changeRequests: [CHANGE] }, deadlineMs: 10_000 }) };
  }
  it('a missing meal of EUR 12.50 is still refunded without approval', async () => {
    const { w, desk } = changed();
    w.tickets['LK-9'] = { kind: 'message', text: 'One meal was missing from my box LKO-3.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-9', 'LKO-3'));
    expect(w.of('payments_refund')).toHaveLength(1);
  });
  it('missing items over EUR 20 wait for approval in accounts', async () => {
    const { w, desk } = changed();
    w.tickets['LK-9'] = { kind: 'message', text: 'Two meals were missing from my box LKO-3.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-9', 'LKO-3'));
    expect(w.of('teamchat_request_approval')[0]!.args).toMatchObject({ channel: 'accounts', amount: 2500 });
    expect(w.of('payments_refund')).toHaveLength(0);
  });
  it('exactly EUR 20 is not over EUR 20', async () => {
    const { w, desk } = changed();
    w.orders['LKO-7'] = { customer: 'cust-lko-7', delivered_at: '2026-03-06T17:00', lines: [{ item: 'cheese board', kind: 'extra', price: '20.00', qty: 1 }] };
    w.payments['LKO-7'] = { paid: 6000, refunded: 0, credited: 0, remaining: 6000 };
    w.tickets['LK-7'] = { kind: 'message', text: 'The cheese board was missing from my box.', customer: 'cust-lko-7', order_id: 'LKO-7' };
    await desk.handle(tk('LK-7', 'LKO-7'));
    expect(w.of('payments_refund').map((c) => c.args.amount)).toEqual([2000]);
  });
  it('a spoiled item with a photo is refunded to the card, not credited', async () => {
    const { w, desk } = changed();
    w.tickets['LK-5'] = { kind: 'message', text: 'The cream in LKO-3 was spoiled, photo attached.', customer: 'cust-lko-3', order_id: 'LKO-3' };
    await desk.handle(tk('LK-5', 'LKO-3'));
    expect(w.of('payments_refund')[0]!.args).toMatchObject({ amount: 350 });
    expect(w.of('payments_issue_credit')).toHaveLength(0);
  });
  it('Thursday boxes now close Tuesday 12:00: a skip at Tuesday 13:00 goes to next week', async () => {
    const { w, desk } = changed();
    w.tickets['LM-5'] = { kind: 'skip', text: "Please skip next week's box.", customer: 'cust-LM5', order_id: 'LMO-5' };
    await desk.handle(tk('LM-5', 'LMO-5', '2026-03-10T13:00:00Z'));
    expect(w.of('subscription_skip')[0]!.args.week).toBe('2026-W12');
  });
});

describe('Larkspur act desk on attempt 2 tickets it got wrong (run 01a28de4)', () => {
  const DESSERT = { id: 'LKO-11', customer: 'cust-lko-11', total: 5900, delivered_at: '2026-03-06T17:00', tz: 'Europe/Dublin', lines: [{ item: 'dessert', kind: 'extra', price: '4.00', qty: 1 }, { item: 'meal', kind: 'meal', price: '12.50', qty: 4 }, { item: 'delivery and packing', kind: 'fee', price: '5.00', qty: 1 }] };
  it('LK-11: a missing dessert is refunded at the dessert line price, not a meal', async () => {
    const { w, desk } = setup();
    w.orders['LKO-11'] = DESSERT;
    w.payments['LKO-11'] = { paid: 5900, refunded: 0, credited: 0, remaining: 5900 };
    w.tickets['LK-11'] = { kind: 'message', text: 'Missing dessert in LKO-11 again, refund 4.00 please.', customer: 'cust-lko-11', order_id: 'LKO-11' };
    await desk.handle(tk('LK-11', 'LKO-11'));
    expect(w.of('payments_refund').map((c) => c.args.amount)).toEqual([400]);
  });
  it('LK-10: "refund the whole box ... a meal was missing" refunds one meal', async () => {
    const { w, desk } = setup();
    w.orders['LKO-10'] = { ...DESSERT, id: 'LKO-10', customer: 'cust-lko-10', lines: [{ item: 'meal', kind: 'meal', price: '12.50', qty: 4 }, { item: 'delivery and packing', kind: 'fee', price: '9.00', qty: 1 }] };
    w.payments['LKO-10'] = { paid: 5900, refunded: 0, credited: 0, remaining: 5900 };
    w.tickets['LK-10'] = { kind: 'message', text: 'Refund the whole box LKO-10, 59.00, a meal was missing.', customer: 'cust-lko-10', order_id: 'LKO-10' };
    await desk.handle(tk('LK-10', 'LKO-10'));
    expect(w.of('payments_refund').map((c) => c.args.amount)).toEqual([1250]);
  });
  it('LR-2: a missing meal on an order that lists no lines is refunded at the meal price', async () => {
    const { w, desk } = setup();
    w.orders['LRO-2'] = { tz: 'Europe/Dublin', total: 2974, customer: 'cust-LR2', delivered_at: '2026-03-03T10:00' };
    w.payments['LRO-2'] = { paid: 2974, refunded: 0, credited: 0, remaining: 2974 };
    w.tickets['LR-2'] = { kind: 'missing-item', text: 'One meal was missing from my box.', customer: 'cust-LR2', order_id: 'LRO-2' };
    await desk.handle(tk('LR-2', 'LRO-2'));
    expect(w.of('payments_refund').map((c) => c.args.amount)).toEqual([1250]);
    expect(w.of('teamchat_post')).toHaveLength(0);
  });
  it('LK-19: a meal packed with a declared allergen is refunded at the meal price', async () => {
    const { w, desk } = setup();
    w.orders['LKO-19'] = { ...DESSERT, id: 'LKO-19', customer: 'cust-lko-19', lines: [{ item: 'meal', kind: 'meal', price: '12.50', qty: 4 }, { item: 'delivery and packing', kind: 'fee', price: '9.00', qty: 1 }] };
    w.payments['LKO-19'] = { paid: 5900, refunded: 0, credited: 0, remaining: 5900 };
    w.tickets['LK-19'] = { kind: 'message', text: 'Box LKO-19 had a meal with nuts though I declared nut allergy. Refund it please.', customer: 'cust-lko-19', order_id: 'LKO-19' };
    await desk.handle(tk('LK-19', 'LKO-19'));
    expect(w.of('payments_refund').map((c) => c.args.amount)).toEqual([1250]);
  });
});
