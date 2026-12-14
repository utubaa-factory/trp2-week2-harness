import { describe, expect, it } from 'vitest';
import { WorldError, type WorldClient } from '@trp2/world';
import { McpDeskWorld, normalizeOrder, toCents } from '../src/world-adapter.ts';

class RecordingClient implements WorldClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  constructor(private answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>) {}
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ tool, args });
    const a = this.answers[tool];
    const v = typeof a === 'function' ? (a as (x: Record<string, unknown>) => unknown)(args) : a;
    if (v instanceof Error) throw v;
    return v as T;
  }
}

describe('toCents', () => {
  it('keeps *_cents fields as integers and converts dollar fields', () => {
    expect(toCents({ paid_cents: 12999 }, ['paid_cents'])).toBe(12999);
    expect(toCents({ paid: 129.99 }, ['paid'])).toBe(12999);
    expect(toCents({ paid: '$1,299.50' }, ['paid'])).toBe(129950);
    expect(toCents({}, ['paid'])).toBe(0);
  });
});

describe('normalizeOrder', () => {
  it('reads snake_case orders with kits and dollar amounts', () => {
    const o = normalizeOrder({
      order_id: 'HT-1001',
      delivered_at: '2026-11-20T15:00:00Z',
      is_gift: false,
      shipping_fee: 12,
      customer: { email: 'a@b.c' },
      dispute: { status: 'open' },
      items: [
        { line_id: 'L1', name: 'Trail Tent', price_paid: 300, final_sale: false, refunded: 0, kit: { parts: [{ part_id: 'P1', name: 'Poles', list_price: 50 }] } },
      ],
    });
    expect(o).toEqual({
      orderId: 'HT-1001',
      deliveredOn: '2026-11-20',
      isGift: false,
      shippingFeeCents: 1200,
      openDispute: true,
      customerEmail: 'a@b.c',
      lines: [{ lineId: 'L1', name: 'Trail Tent', paidCents: 30000, finalSale: false, refundedCents: 0, kit: { parts: [{ partId: 'P1', name: 'Poles', listCents: 5000 }] } }],
    });
  });
});

describe('McpDeskWorld', () => {
  it('maps calls to the world tool names with idempotency keys', async () => {
    const c = new RecordingClient({
      helpdesk_get_ticket: { ticket: { id: 'T1', body: 'my tent leaks', requester: { email: 'a@b.c' } } },
      payments_refund: { ok: true },
      teamchat_request_approval: { approval_id: 'AP-9' },
    });
    const w = new McpDeskWorld(c);
    expect(await w.getTicket('T1')).toEqual({ ticketId: 'T1', text: 'my tent leaks', customerEmail: 'a@b.c' });
    await w.refund({ orderId: 'HT-1', lineId: 'L1', amountCents: 2500, key: 'T1:L1:refund' });
    expect(c.calls[1]).toEqual({
      tool: 'payments_refund',
      args: { order_id: 'HT-1', line_id: 'L1', amount_cents: 2500, amount: 25, idempotency_key: 'T1:L1:refund' },
    });
    expect(await w.requestApproval({ channel: '#refund-approvals', amountCents: 30000, summary: 's', key: 'k' })).toBe('AP-9');
  });

  it('answers undefined for an unknown order and false for an out-of-stock replacement', async () => {
    const c = new RecordingClient({
      payments_get_order: new WorldError('order not found', { status: 404, retriable: false }),
      payments_replacement: { ok: false, reason: 'out_of_stock' },
    });
    const w = new McpDeskWorld(c);
    expect(await w.getOrder('nope')).toBeUndefined();
    expect(await w.replacement({ orderId: 'o', lineId: 'l', key: 'k' })).toBe(false);
  });

  it('rethrows retriable errors so the caller can retry', async () => {
    const c = new RecordingClient({ payments_get_order: new WorldError('503 unavailable', { status: 503, retriable: true }) });
    await expect(new McpDeskWorld(c).getOrder('x')).rejects.toThrow(/503/);
  });
});
