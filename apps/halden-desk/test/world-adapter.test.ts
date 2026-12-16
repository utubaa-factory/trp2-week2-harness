import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorldError, type ToolSpec, type WorldClient } from '@trp2/world';
import { McpDeskWorld, normalizeOrder, readApprovalStatus, toCents } from '../src/world-adapter.ts';

// Real tool schemas captured from the Factory contract-check world (2026-12-15).
const CAPTURED: ToolSpec[] = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../packages/world/fixtures/contract-check-tools.json'), 'utf8'),
).app.map((t: { name: string; input: ToolSpec['inputSchema'] }) => ({ name: t.name, inputSchema: t.input }));

class RecordingClient implements WorldClient {
  calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  constructor(private answers: Record<string, unknown | ((args: Record<string, unknown>) => unknown)>, private specs?: ToolSpec[]) {}
  async call<T>(tool: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ tool, args });
    const a = this.answers[tool];
    const v = typeof a === 'function' ? (a as (x: Record<string, unknown>) => unknown)(args) : a;
    if (v instanceof Error) throw v;
    return v as T;
  }
  async tools(): Promise<ToolSpec[]> {
    return this.specs ?? [];
  }
}

describe('toCents', () => {
  it('reads integers as minor units, decimals and $ strings as major units', () => {
    expect(toCents({ paid_cents: 12999 }, ['paid_cents'])).toBe(12999);
    expect(toCents({ paid: 18000 }, ['paid'])).toBe(18000);
    expect(toCents({ paid: 129.99 }, ['paid'])).toBe(12999);
    expect(toCents({ paid: '$1,299.50' }, ['paid'])).toBe(129950);
    expect(toCents({ paid: '4500' }, ['paid'])).toBe(4500);
    expect(toCents({}, ['paid'])).toBe(0);
  });
});

describe('normalizeOrder', () => {
  it('reads a wrapped order with items in minor units', () => {
    const o = normalizeOrder({
      ok: true,
      data: {
        order_id: 'HT-1001',
        delivered_at: '2026-11-20T15:00:00Z',
        is_gift: false,
        shipping_fee: 1200,
        customer: { email: 'a@b.c' },
        dispute: { status: 'open' },
        items: [{ line_id: 'L1', name: 'Trail Tent', price_paid: 30000, final_sale: false, refunded: 0, kit: { parts: [{ part_id: 'P1', name: 'Poles', list_price: 5000 }] } }],
      },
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

describe('McpDeskWorld against the captured schemas', () => {
  it('sends exactly the fields each real tool declares', async () => {
    const c = new RecordingClient({ helpdesk_reply: { ok: true }, payments_refund: { ok: true }, helpdesk_set_status: { ok: true } }, CAPTURED);
    const w = new McpDeskWorld(c);
    await w.reply('T1', 'Hello', 'T1:L1:reply');
    await w.refund({ orderId: 'HT-1', lineId: 'L1', amountCents: 2500, reason: 'R1', key: 'T1:L1:refund' });
    await w.setStatus('T1', 'waiting_on_customer', 'k1');
    await w.setStatus('T1', 'with_person', 'k2');
    expect(c.calls).toEqual([
      { tool: 'helpdesk_reply', args: { ticket_id: 'T1', text: 'Hello', idempotency_key: 'T1:L1:reply' } },
      { tool: 'payments_refund', args: { order_id: 'HT-1', amount: 2500, reason: 'R1', idempotency_key: 'T1:L1:refund' } },
      { tool: 'helpdesk_set_status', args: { ticket_id: 'T1', status: 'pending', idempotency_key: 'k1' } },
      { tool: 'helpdesk_set_status', args: { ticket_id: 'T1', status: 'open', idempotency_key: 'k2' } },
    ]);
  });

  it('uses the tool name the world offers (payments_issue_credit, payments_get)', async () => {
    const c = new RecordingClient({ payments_issue_credit: { ok: true }, payments_get: { ok: true, data: { order_id: 'HT-2', paid: 5000 } } }, CAPTURED);
    const w = new McpDeskWorld(c);
    await w.credit({ orderId: 'HT-2', amountCents: 1500, reason: 'R2', key: 'k' });
    expect(c.calls[0]).toEqual({ tool: 'payments_issue_credit', args: { order_id: 'HT-2', amount: 1500, reason: 'R2', idempotency_key: 'k' } });
    expect((await w.getOrder('HT-2'))?.orderId).toBe('HT-2');
  });

  it('asks for approval with subject, amount and reason, and reads the approval id', async () => {
    const c = new RecordingClient({ teamchat_request_approval: { ok: true, data: { approval_id: 'AP-9', status: 'pending' } } }, CAPTURED);
    const w = new McpDeskWorld(c);
    expect(await w.requestApproval({ channel: '#refund-approvals', amountCents: 30000, summary: 'Ticket T1: refund $300', subject: 'T1', key: 'k' })).toBe('AP-9');
    expect(c.calls[0]!.args).toEqual({ channel: 'refund-approvals', subject: 'T1', amount: 30000, reason: 'Ticket T1: refund $300', idempotency_key: 'k' });
  });

  it('sends channel names without # first (guide), and tries the # spelling only if the world does not know it', async () => {
    const c = new RecordingClient({ teamchat_post: (a: Record<string, unknown>) => (a.channel === 'approvals' ? new WorldError('teamchat_post: channel_unknown', { retriable: false }) : { ok: true }) }, CAPTURED);
    await new McpDeskWorld(c).post('#approvals', 'hi', 'k');
    expect(c.calls.map((x) => x.args.channel)).toEqual(['approvals', '#approvals']);
  });

  it('posts in a team channel through teamchat_post with only its declared fields', async () => {
    const c = new RecordingClient({ teamchat_post: { ok: true } }, CAPTURED);
    await new McpDeskWorld(c).post('#approvals', 'Refund issued: $1.00', 'k-post');
    expect(c.calls).toEqual([{ tool: 'teamchat_post', args: { channel: 'approvals', text: 'Refund issued: $1.00', idempotency_key: 'k-post' } }]);
  });

  it('skips an optional tool the world does not offer (internal notes, customer returns)', async () => {
    const c = new RecordingClient({}, CAPTURED);
    const w = new McpDeskWorld(c);
    await w.note('T1', 'internal', 'k');
    expect(await w.customerReturns('a@b.c', 90)).toBe(0);
    expect(c.calls).toEqual([]);
  });

  it('refuses before calling when a required field has no value', async () => {
    const c = new RecordingClient({}, [{ name: 'helpdesk_reply', inputSchema: { properties: { ticket_id: {}, text: {}, signature: {} }, required: ['ticket_id', 'text', 'signature'] } }]);
    await expect(new McpDeskWorld(c).reply('T1', 'x', 'k')).rejects.toThrow(/signature/);
    expect(c.calls).toEqual([]);
  });

  it('reads a ticket with its order id', async () => {
    const c = new RecordingClient({ helpdesk_get_ticket: { ok: true, data: { ticket_id: 'T1', text: 'my tent leaks', order_id: 'HT-7', customer: { email: 'a@b.c' } } } }, CAPTURED);
    expect(await new McpDeskWorld(c).getTicket('T1')).toEqual({ ticketId: 'T1', text: 'my tent leaks', customerEmail: 'a@b.c', orderId: 'HT-7' });
  });

  it('answers undefined for an unknown order and rethrows retriable errors', async () => {
    const nf = new RecordingClient({ payments_get: new WorldError('payments_get: not_found: no such order', { retriable: false }) }, CAPTURED);
    expect(await new McpDeskWorld(nf).getOrder('nope')).toBeUndefined();
    const busy = new RecordingClient({ payments_get: new WorldError('503 unavailable', { status: 503, retriable: true }) }, CAPTURED);
    await expect(new McpDeskWorld(busy).getOrder('x')).rejects.toThrow(/503/);
  });

  it('treats an out-of-stock replacement as false', async () => {
    const c = new RecordingClient({ payments_replacement: { ok: false, reason: 'out_of_stock' } }, [{ name: 'payments_replacement', inputSchema: { properties: { order_id: {}, idempotency_key: {} }, required: ['order_id'] } }]);
    expect(await new McpDeskWorld(c).replacement({ orderId: 'o', lineId: 'l', key: 'k' })).toBe(false);
  });
});


describe('Halden answers (captured from the ranked run)', () => {
  const HO_131 = { order: { id: 'HO-131', customer: 'cust-131', email: 'dee.hale@example.com', delivered_on: '2026-12-08', gift: false, dispute_open: false, lines: { L1: { line_id: 'L1', sku: 'hiking-socks', name: 'Hiking socks 3-pack', qty: 1, paid: 2400, list_price: 2400, final_sale: false, parts: [], refunded: 0, credited: 0, remaining: 2400 } } } };

  it('reads lines keyed by line id, the customer id and the dispute flag', () => {
    const o = normalizeOrder(HO_131);
    expect(o).toMatchObject({ orderId: 'HO-131', deliveredOn: '2026-12-08', customerEmail: 'dee.hale@example.com', customerId: 'cust-131', openDispute: false });
    expect(o.lines).toEqual([{ lineId: 'L1', name: 'Hiking socks 3-pack', paidCents: 2400, finalSale: false, refundedCents: 0 }]);
    expect(normalizeOrder({ order: { ...HO_131.order, dispute_open: true } }).openDispute).toBe(true);
  });

  it('asks for customer returns by the customer id', async () => {
    const spec: ToolSpec = { name: 'helpdesk_customer_returns', inputSchema: { type: 'object', properties: { customer: { type: 'string' }, days: { type: 'integer' } }, required: ['customer'] } } as ToolSpec;
    const c = new RecordingClient({ helpdesk_customer_returns: { customer: 'cust-131', returns: 4 } }, [spec]);
    expect(await new McpDeskWorld(c).customerReturns('cust-131', 90)).toBe(4);
    expect(c.calls[0]!.args).toEqual({ customer: 'cust-131', days: 90 });
  });
});

describe('readApprovalStatus (review finding 4)', () => {
  it('reads the common shapes', () => {
    expect(readApprovalStatus({ status: 'approved' })).toBe('approved');
    expect(readApprovalStatus({ approval: { status: 'Rejected' } })).toBe('rejected');
    expect(readApprovalStatus({ data: { decision: 'denied' } })).toBe('rejected');
    expect(readApprovalStatus({ status: 'pending' })).toBe('pending');
    expect(readApprovalStatus({ status: 'weird' })).toBeUndefined();
    expect(readApprovalStatus({})).toBeUndefined();
  });
});

describe('normalizeOrder counts credits and the world remaining (review finding 11)', () => {
  const o = (line: Record<string, unknown>) => normalizeOrder({ order: { id: 'HO-1', delivered_on: '2026-12-01', lines: { L1: { line_id: 'L1', name: 'Jacket', qty: 1, paid: 10000, list_price: 10000, final_sale: false, parts: [], ...line } } } });
  it('a credit already given counts as money back', () => {
    expect(o({ refunded: 0, credited: 3000, remaining: 7000 }).lines[0]!.refundedCents).toBe(3000);
  });
  it('the world remaining wins when it says less is left', () => {
    expect(o({ refunded: 0, credited: 0, remaining: 6000 }).lines[0]!.refundedCents).toBe(4000);
  });
  it('refunded alone still works', () => {
    expect(o({ refunded: 5000, credited: 0, remaining: 5000 }).lines[0]!.refundedCents).toBe(5000);
  });
});

describe('ticket text (contract guide: always read the top-level text)', () => {
  it('reads the top-level text when ticket.text is empty', async () => {
    const c = new RecordingClient({ helpdesk_get_ticket: { ticket_id: 'T1', text: 'my tent leaks', merged_into: null, replies: [], ticket: { id: 'T1', text: '', email: 'a@b.c', order_id: 'HO-1' } } }, CAPTURED);
    expect(await new McpDeskWorld(c).getTicket('T1')).toMatchObject({ ticketId: 'T1', text: 'my tent leaks', orderId: 'HO-1' });
  });
});

describe('payments_credit on Halden (attempt 2: "cannot fill required customer, line_id")', () => {
  it('sends the customer id and the line', async () => {
    const spec: ToolSpec = { name: 'payments_credit', inputSchema: { type: 'object', required: ['customer', 'line_id', 'amount', 'reason', 'idempotency_key'], properties: { order_id: { type: 'string' }, customer: { type: 'string' }, line_id: { type: 'string' }, amount: { type: 'integer' }, reason: { type: 'string' }, idempotency_key: { type: 'string' } } } } as ToolSpec;
    const c = new RecordingClient({ payments_credit: { ok: true } }, [spec]);
    await new McpDeskWorld(c).credit({ orderId: 'HO-107', lineId: 'L1', customerId: 'cust-107', customerEmail: 'f@x.com', amountCents: 8200, reason: 'R8', key: 'k' });
    expect(c.calls[0]!.args).toEqual({ order_id: 'HO-107', customer: 'cust-107', line_id: 'L1', amount: 8200, reason: 'R8', idempotency_key: 'k' });
  });
  it('reads the customer id of the person who wrote the ticket', async () => {
    const c = new RecordingClient({ helpdesk_get_ticket: { ticket_id: 'TK-107', text: 'gift fleece', merged_into: '', ticket: { id: 'TK-107', customer: 'cust-107', email: 'f@x.com', order_id: 'HO-107', text: 'gift fleece' } } }, CAPTURED);
    expect(await new McpDeskWorld(c).getTicket('TK-107')).toMatchObject({ customerId: 'cust-107' });
  });
});
