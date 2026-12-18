import { describe, expect, it } from 'vitest';
import { WorldError, type WorldClient } from '@trp2/world';
import { createObserverDesk, READ_TOOLS } from '../src/observer.ts';

class FakeWorld implements WorldClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  constructor(private fail: Set<string> = new Set()) {}
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ tool, args });
    if (this.fail.has(tool)) throw new WorldError(`${tool}: not_found`, { retriable: false });
    const data: Record<string, unknown> = {
      helpdesk_get_ticket: { ticket: { id: args.ticket_id, customer: 'cust-7', order_id: 'LP-1', text: 'Please skip next week' } },
      orders_get: { order: { id: args.order_id, customer: 'cust-7', subscription_id: 'sub-7', tz: 'Europe/Dublin' } },
      orders_get_subscription: { subscription: { id: args.subscription_id, status: 'active' } },
      payments_get: { paid: 6400, refunded: 0, credited: 0, remaining: 6400 },
      kitchen_get_cutoffs: { tz: 'Europe/Dublin', cutoffs: [] },
      helpdesk_search: { ticket_ids: ['TK-1'] },
      orders_search: { order_ids: ['LP-1'] },
    };
    return (data[tool] ?? { ok: true }) as T;
  }
  of(t: string) {
    return this.calls.filter((c) => c.tool === t);
  }
}

const ticket = (id = 'TK-1', payload: Record<string, unknown> = { ticket_id: id, order_id: 'LP-1' }) => ({ request_id: id, kind: 'ticket.created', payload });

describe('Larkspur observer desk', () => {
  it('reads the ticket, its order, subscription, payments, related tickets and cutoffs, and changes nothing', async () => {
    const world = new FakeWorld();
    const out = await createObserverDesk({ world, deadlineMs: 10_000 }).handle(ticket());
    expect(out.status).toBe('handled');
    for (const t of ['helpdesk_get_ticket', 'orders_get', 'orders_get_subscription', 'payments_get', 'kitchen_get_cutoffs', 'helpdesk_search', 'orders_search'])
      expect(world.of(t).length, t).toBeGreaterThan(0);
    expect(world.of('orders_get_subscription')[0]!.args).toEqual({ subscription_id: 'sub-7' });
    expect(world.calls.every((c) => READ_TOOLS.has(c.tool))).toBe(true);
  });

  it('finds the order from the ticket when the delivery leaves it out', async () => {
    const world = new FakeWorld();
    await createObserverDesk({ world, deadlineMs: 10_000 }).handle(ticket('TK-2', { ticket_id: 'TK-2' }));
    expect(world.of('orders_get')[0]!.args).toEqual({ order_id: 'LP-1' });
  });

  it('reads the cutoffs once per process, not per ticket', async () => {
    const world = new FakeWorld();
    const desk = createObserverDesk({ world, deadlineMs: 10_000 });
    await desk.handle(ticket('TK-1'));
    await desk.handle(ticket('TK-2'));
    expect(world.of('kitchen_get_cutoffs')).toHaveLength(1);
  });

  it('a failed read is noted and the delivery is still answered', async () => {
    const world = new FakeWorld(new Set(['payments_get', 'orders_get_subscription']));
    const out = await createObserverDesk({ world, deadlineMs: 10_000 }).handle(ticket());
    expect(out.status).toBe('handled');
    expect(out.summary).toMatch(/payments_get failed/);
  });

  it('acknowledges approvals, settlements and scheduled jobs without acting', async () => {
    const world = new FakeWorld();
    const desk = createObserverDesk({ world, deadlineMs: 10_000 });
    for (const kind of ['approval.decided', 'refund.settled', 'schedule.packing_report', 'something.new']) {
      const out = await desk.handle({ request_id: `r-${kind}`, kind, payload: { week: '2026-W52' } });
      expect(out.status, kind).toBe('handled');
    }
    expect(world.calls.every((c) => READ_TOOLS.has(c.tool))).toBe(true);
  });

  it('never lists a write tool as a read', () => {
    for (const w of ['helpdesk_reply', 'helpdesk_set_status', 'helpdesk_merge', 'orders_update_address', 'orders_subscription_skip', 'orders_subscription_swap', 'orders_subscription_pause', 'orders_subscription_cancel', 'payments_refund', 'payments_issue_credit', 'teamchat_post', 'teamchat_request_approval', 'kitchen_file_packing_report'])
      expect(READ_TOOLS.has(w), w).toBe(false);
  });
});
